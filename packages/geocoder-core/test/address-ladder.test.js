import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geocoder } from '../src/index.js';

// `Geocoder`'s address retry ladder, end to end, with the same `__deps`
// seam select.test.js documents: hyparquet comes from a pinned `https:`
// CDN URL that Node's ESM loader refuses to import, so the real load path
// is untestable under `node --test` by construction. Everything else --
// which rung fires, in what order, what it does to the result, and what a
// gazetteer that declares nothing gets -- is real code here.

const BBOX = { xmin: -90.2, ymin: 38.6, xmax: -90.19, ymax: 38.6002 };

/** A tiny in-memory index, full-load shaped, sorted by name_norm. */
function makeIndex(names) {
  const rows = names
    .map((entry) => (typeof entry === 'string' ? { name: entry } : entry))
    .map((entry) => ({
      name: entry.name,
      name_norm: entry.name_norm ?? normalize(entry.name),
      level: entry.level ?? 3,
      country: 'US',
      feature_id: entry.feature_id ?? entry.name,
      source: 'test',
      bbox: entry.bbox ?? BBOX,
      class: entry.class ?? 'address',
      parent_name: entry.parent_name,
      ...entry.extra,
    }))
    .sort((a, b) => (a.name_norm < b.name_norm ? -1 : a.name_norm > b.name_norm ? 1 : 0));
  return { rows, nameNorms: rows.map((r) => r.name_norm) };
}

// The same normalization `@cngeo/spec` applies, inlined so the fixtures
// are readable as the strings a real index would hold.
function normalize(s) {
  return s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} '-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeGeocoder(names, { manifestExtra = {}, options = {} } = {}) {
  const index = makeIndex(names);
  return new Geocoder({
    indexUrl: 'https://example.org/collection.json',
    limit: 5,
    loadStrategy: 'full',
    // Off by default in these fixtures: the fuzzy fallback (fuzzy.js,
    // unrelated and pre-existing) also answers a query the prefix search
    // missed, so leaving it on would make "the ladder did not fire" and
    // "nothing resolved" indistinguishable. Tests that want it say so.
    fuzzy: false,
    ...options,
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: index.rows.length,
        levels: [0, 1, 2, 3],
        index: { url: './index.parquet', size: 100 },
        attribution: [{ text: 'Test', license: 'CC0-1.0', share_alike: false }],
        ...manifestExtra,
      }),
      loadFullIndex: async () => index,
      openRangeIndex: async () => ({ groups: [], rows: 0 }),
    },
  });
}

test('range interpolation: a house number inside a published range resolves, with the arithmetic attached', async () => {
  const g = makeGeocoder(['2106-2110 Blair Ave, St. Louis, MO 63106'], { options: { addresses: true } });
  const [hit] = await g.search('2108 Blair Ave');
  assert.ok(hit, 'nothing resolved for a mid-range address');
  assert.equal(hit.name, '2108 Blair Ave, St. Louis, MO 63106');
  assert.equal(hit.rank.matchStage, 'interpolated');

  // The honest part: a client showing this point must be able to say why.
  assert.equal(hit.interpolated.number, 2108);
  assert.equal(hit.interpolated.low, 2106);
  assert.equal(hit.interpolated.high, 2110);
  assert.equal(hit.interpolated.fraction, 0.5);
  assert.equal(hit.interpolated.sourceFeatureId, '2106-2110 Blair Ave, St. Louis, MO 63106');
  assert.equal(hit.interpolated.structured, false);

  // The point really is half way along the run's long axis.
  assert.ok(Math.abs(hit.interpolated.lon - -90.195) < 1e-9);
  // And the id is traceable but distinct from a real row's.
  assert.match(hit.featureId, /#2108$/);
});

test('range interpolation: the ends of a range interpolate to the ends of its bbox', async () => {
  const g = makeGeocoder(['2100-2120 Market St'], { options: { addresses: true } });
  const [low] = await g.search('2100 Market St');
  const [high] = await g.search('2120 Market St');
  assert.equal(low.interpolated.fraction, 0);
  assert.equal(high.interpolated.fraction, 1);
  assert.ok(low.interpolated.lon < high.interpolated.lon);
});

test('range interpolation: a wrong-parity number inside the span does NOT resolve', async () => {
  const g = makeGeocoder(['2106-2110 Blair Ave'], { options: { addresses: true } });
  assert.deepEqual(await g.search('2107 Blair Ave'), []);
});

test('range interpolation: an exact row always beats an interpolated one', async () => {
  const g = makeGeocoder(['2106-2110 Blair Ave', '2108 Blair Ave'], { options: { addresses: true } });
  const [hit] = await g.search('2108 Blair Ave');
  assert.equal(hit.name, '2108 Blair Ave');
  assert.equal(hit.interpolated, undefined);
  assert.equal(hit.rank.matchStage, undefined); // answered by the plain prefix search
});

test('range interpolation: structured addr_low/addr_high columns are preferred, and say so', async () => {
  const g = makeGeocoder(
    // The row still carries the range in its name: that is what makes it
    // FINDABLE (a client probes `"2106-"` as a prefix). The structured
    // columns are what make it parseable without a regex, and they are
    // what a catalog with an unusual name format would rely on.
    [{ name: '2106-2110 Blair Ave', extra: { addr_low: 2106n, addr_high: 2110n } }],
    {
      manifestExtra: { range_encoding: { columns: { low: 'addr_low', high: 'addr_high' }, max_span: 12 } },
      options: { addresses: true },
    },
  );
  const [hit] = await g.search('2108 Blair Ave');
  assert.ok(hit);
  assert.equal(hit.interpolated.structured, true);
  assert.equal(hit.interpolated.low, 2106);
});

test('range interpolation: an even row under a mixed declaration steps by 2', async () => {
  // The row's own addr_parity overrules the Collection-level `parity` for
  // the interpolation `step`, not just for coverage: an 'even' row is one
  // side of the street even where the catalog declared 'mixed'.
  const g = makeGeocoder(
    [{ name: '2106-2110 Blair Ave', extra: { addr_low: 2106n, addr_high: 2110n, addr_parity: 'even' } }],
    {
      manifestExtra: {
        range_encoding: { columns: { low: 'addr_low', high: 'addr_high', parity: 'addr_parity' }, max_span: 12, parity: 'mixed' },
      },
      options: { addresses: true },
    },
  );
  const [hit] = await g.search('2108 Blair Ave');
  assert.ok(hit, 'nothing resolved');
  assert.equal(hit.interpolated.step, 2);
  assert.equal(hit.interpolated.fraction, 0.5);
});

test('range interpolation: an even row rejects an odd number under a mixed declaration', async () => {
  const g = makeGeocoder(
    [{ name: '2106-2110 Blair Ave', extra: { addr_low: 2106n, addr_high: 2110n, addr_parity: 'even' } }],
    {
      manifestExtra: {
        range_encoding: { columns: { low: 'addr_low', high: 'addr_high', parity: 'addr_parity' }, max_span: 12, parity: 'mixed' },
      },
      options: { addresses: true },
    },
  );
  const hits = await g.search('2107 Blair Ave');
  assert.equal(hits.length, 0, 'an odd number matched an even-only row');
});

test('range interpolation: a misaligned bound is snapped to the admitted run', async () => {
  // Publisher data error: an 'even' row whose low/high are odd. The
  // admitted addresses are 2106 and 2108, so 2106 interpolates at
  // fraction 0 over a count of 2 -- not at 0.25 over an overcounted 3 --
  // and the reported low/high are the admitted run, so that
  // low + fraction * (high - low) lands on the number asked for.
  const g = makeGeocoder(
    [{ name: '2105-2109 Blair Ave', extra: { addr_low: 2105n, addr_high: 2109n, addr_parity: 'even' } }],
    {
      manifestExtra: {
        range_encoding: { columns: { low: 'addr_low', high: 'addr_high', parity: 'addr_parity' }, max_span: 12, parity: 'mixed' },
      },
      options: { addresses: true },
    },
  );
  const [low] = await g.search('2106 Blair Ave');
  assert.ok(low, 'nothing resolved for the first admitted number');
  assert.equal(low.interpolated.step, 2);
  assert.equal(low.interpolated.low, 2106);
  assert.equal(low.interpolated.high, 2108);
  assert.equal(low.interpolated.fraction, 0);
  const [high] = await g.search('2108 Blair Ave');
  assert.ok(high, 'nothing resolved for the last admitted number');
  assert.equal(high.interpolated.fraction, 1);
});

test('alias rung: an honorific spelled out resolves against an index that abbreviates it', async () => {
  const g = makeGeocoder(['4608 St Louis Ave, St. Louis, MO 63115'], { options: { addresses: true } });
  const [hit] = await g.search('4608 Saint Louis Ave');
  assert.ok(hit, 'the saint/st fold did not fire');
  assert.equal(hit.name, '4608 St Louis Ave, St. Louis, MO 63115');
  assert.equal(hit.rank.matchStage, 'alias');
  assert.equal(hit.rank.matchedPrefix, '4608 st louis ave');
});

test('alias rung: a spelled-out street suffix resolves against the abbreviation', async () => {
  const g = makeGeocoder(['1040 Mexico Blvd'], { options: { addresses: true } });
  const [hit] = await g.search('1040 Mexico Boulevard');
  assert.equal(hit.name, '1040 Mexico Blvd');
  assert.equal(hit.rank.matchStage, 'alias');
});

test('alias rung: a catalog-declared equivalence resolves a local nickname', async () => {
  // Exactly the fact no built-in table can know: "MLK" is Martin Luther
  // King in St. Louis. Declaring it in the catalog is what makes it work.
  const g = makeGeocoder(['Martin Luther King Dr'], {
    manifestExtra: {
      aliases: {
        locale: 'en-US',
        folding: { street_suffix: { drive: 'dr' } },
        equivalences: [['mlk', 'martin luther king']],
      },
    },
    options: { addresses: true },
  });
  const [hit] = await g.search('MLK Drive');
  assert.ok(hit, 'the declared equivalence did not fire');
  assert.equal(hit.name, 'Martin Luther King Dr');
  assert.equal(hit.rank.matchStage, 'alias');
});

test('directional rung: a directional the query omits is retried, and one it adds is dropped', async () => {
  const g = makeGeocoder(['N Skinker Blvd', '100 N Broadway'], { options: { addresses: true } });
  const [added] = await g.search('Skinker Blvd');
  assert.equal(added.name, 'N Skinker Blvd');
  assert.equal(added.rank.matchStage, 'directional');

  const [removed] = await g.search('100 Broadway');
  assert.equal(removed.name, '100 N Broadway');
  assert.equal(removed.rank.matchStage, 'directional');
});

test('suffix rung: the same street under another suffix -- WITHOUT returning the municipality', async () => {
  // The regression this rung exists for: relaxing "olive blvd" to the
  // prefix "olive" matches Olivette, a municipality, which is a wrong
  // answer delivered confidently.
  const g = makeGeocoder(
    [
      { name: 'Olive St', level: 2, class: 'street' },
      { name: 'Olivette', level: 0, class: 'municipality' },
    ],
    { options: { addresses: true } },
  );
  const [hit] = await g.search('Olive Blvd');
  assert.equal(hit.name, 'Olive St');
  assert.equal(hit.rank.matchStage, 'suffix');
  assert.ok(!(await g.search('Olive Blvd')).some((r) => r.name === 'Olivette'));
});

test('relaxation rung: trailing tokens are dropped, and the answer is flagged as a SUGGESTION', async () => {
  const g = makeGeocoder([{ name: 'Fox Theatre', level: 2, class: 'landmark' }], { options: { addresses: true } });
  const [hit] = await g.search('fox theatre st louis');
  assert.equal(hit.name, 'Fox Theatre');
  assert.equal(hit.rank.matchStage, 'relaxed');
  // A UI must be able to tell a did-you-mean from an answer.
  assert.equal(hit.rank.suggestion, true);
});

test('relaxation rung: rungs that answer confidently are NOT flagged as suggestions', async () => {
  const g = makeGeocoder(['N Skinker Blvd', '2106-2110 Blair Ave'], { options: { addresses: true } });
  assert.equal((await g.search('Skinker Blvd'))[0].rank.suggestion, undefined);
  assert.equal((await g.search('2108 Blair Ave'))[0].rank.suggestion, undefined);
});

test('the ladder never reorders or augments an answer the plain prefix search already got', async () => {
  // Same rule as the fuzzy fallback: a non-empty result list is returned
  // untouched, so no rung can demote a correct answer.
  const g = makeGeocoder(['2108 Blair Avenue Apartments', '2106-2110 Blair Ave'], { options: { addresses: true } });
  const hits = await g.search('2108 Blair Ave');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, '2108 Blair Avenue Apartments');
  assert.equal(hits[0].rank.matchStage, undefined);
  assert.equal(hits[0].interpolated, undefined);
});

test('addresses: "auto" is OFF for a catalog that declares no range encoding', async () => {
  // A gazetteer of countries and provinces pays nothing for this feature.
  const g = makeGeocoder(['2106-2110 Blair Ave'], {});
  assert.deepEqual(await g.search('2108 Blair Ave'), []);
  assert.equal(g._addressesEnabled, false);
});

test('addresses: "auto" is ON as soon as the catalog declares gazetteer:range_encoding', async () => {
  const g = makeGeocoder(['2106-2110 Blair Ave'], { manifestExtra: { range_encoding: { max_span: 12 } } });
  assert.equal(g.state, 'idle');
  const [hit] = await g.search('2108 Blair Ave');
  assert.ok(hit, 'a declared range encoding did not switch addresses on');
  assert.equal(g._addressesEnabled, true);
});

test('addresses: false is honoured even when the catalog declares the encoding', async () => {
  const g = makeGeocoder(['2106-2110 Blair Ave'], {
    manifestExtra: { range_encoding: { max_span: 12 } },
    options: { addresses: false },
  });
  assert.deepEqual(await g.search('2108 Blair Ave'), []);
});

test('classLabel and postal come from the catalog, or are absent -- never invented', async () => {
  const undeclared = makeGeocoder([{ name: '2108 Blair Ave, St. Louis, MO 63106', class: 'address' }], {
    options: { addresses: true },
  });
  const [bare] = await undeclared.search('2108 Blair Ave');
  assert.equal(bare.classLabel, 'address'); // the raw class, not a label invented here
  assert.equal(bare.postal, null); // no declared pattern == no postal code

  const declared = makeGeocoder([{ name: '2108 Blair Ave, St. Louis, MO 63106', class: 'address' }], {
    manifestExtra: {
      postal_pattern: '\\b(\\d{5})(?:-\\d{4})?\\b',
      labels: { default_language: 'en', classes: { address: { en: 'Address', es: 'Dirección' } } },
    },
    options: { addresses: true },
  });
  const [rich] = await declared.search('2108 Blair Ave');
  assert.equal(rich.classLabel, 'Address');
  assert.equal(rich.postal, '63106');
  const [es] = await declared.search('2108 Blair Ave', { language: 'es' });
  assert.equal(es.classLabel, 'Dirección');
});

test('select(): a gazetteer with no boundary assets yields a bbox-only Area, not GEOMETRY_NOT_FOUND', async () => {
  // Both gazetteers published against the extension today declare zero
  // boundary assets -- the extension exists so they can. Throwing here
  // made the whole class of gazetteer unusable past search().
  const g = makeGeocoder([{ name: '2108 Blair Ave, St. Louis, MO 63106', class: 'address' }], {
    options: { addresses: true },
  });
  const [hit] = await g.search('2108 Blair Ave');
  const area = await g.select(hit);
  assert.equal(area.type, 'Area');
  assert.equal(area.name, '2108 Blair Ave, St. Louis, MO 63106');
  assert.equal(area.provenance.bboxOnly, true);
  assert.equal(area.provenance.geometryVariant, 'unknown');
  assert.equal(area.provenance.source, 'geocoder');
  assert.equal(area.geometry.type, 'Polygon');
  assert.ok(area.filterGeometry, 'a bbox rectangle is small enough to be a real filter geometry');
});

test('select(): an interpolated result carries its arithmetic onto the Area provenance', async () => {
  const g = makeGeocoder(['2106-2110 Blair Ave, St. Louis, MO 63106'], { options: { addresses: true } });
  const [hit] = await g.search('2108 Blair Ave');
  const area = await g.select(hit);
  assert.equal(area.provenance.interpolated.number, 2108);
  assert.equal(area.provenance.interpolated.low, 2106);
});

test('select(): a degenerate point bbox becomes a nominal square rather than an invalid ring', async () => {
  const g = makeGeocoder([{ name: 'Union Station', level: 2, class: 'landmark', bbox: { xmin: -90.2, ymin: 38.6, xmax: -90.2, ymax: 38.6 } }], {
    options: { addresses: true },
  });
  const [hit] = await g.search('Union Station');
  const area = await g.select(hit);
  assert.equal(area.geometry.type, 'Polygon');
  assert.ok(area.bbox[2] > area.bbox[0], 'a zero-width bbox would be an invalid Polygon');
  assert.ok(area.bbox[3] > area.bbox[1]);
});

test('select(): a result with no usable bbox still throws GEOMETRY_NOT_FOUND', async () => {
  const g = makeGeocoder([{ name: 'Nowhere', bbox: { xmin: NaN, ymin: NaN, xmax: NaN, ymax: NaN } }], {
    options: { addresses: true },
  });
  const [hit] = await g.search('Nowhere');
  await assert.rejects(() => g.select(hit), (err) => err.code === 'GEOMETRY_NOT_FOUND');
});

test('a place-name gazetteer is bit-for-bit unaffected: no ladder, no extra fields changed', async () => {
  const g = makeGeocoder([{ name: 'Liechtenstein', level: 0, class: undefined }], { options: { fuzzy: undefined } });
  const [hit] = await g.search('liechten');
  assert.equal(hit.name, 'Liechtenstein');
  assert.equal(hit.rank.matchClass, 'prefix');
  assert.equal(hit.rank.matchStage, undefined);
  assert.equal(hit.rank.suggestion, undefined);
  assert.equal(hit.interpolated, undefined);
  assert.equal(hit.postal, null);
});
