import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Geocoder } from '../src/index.js';
import { columnPostal } from '../src/address.js';
import { loadFullIndex } from '../src/index-loader.js';
import { setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

// The optional `postal_code` COLUMN (gazetteer extension v1.1.0), which is
// the alternative the spec itself recommends to the collection-level
// `gazetteer:postal_pattern` regex:
//
//   | `postal_code` | Optional | **v1.1.0.** The row's postal code as a
//   | column, when the publisher has it. A client that finds this column
//   | has no need of `gazetteer:postal_pattern`, which exists for the far
//   | more common case of a postal code embedded in a formatted `name`.
//
// geocoder-core consumed the pattern and never read the column, so a
// publisher following that advice got `postal: null` on every row --
// silently, which is the exact failure mode the extension exists to
// prevent (issue #39).
//
// **Precedence: the column wins.** The spec's own wording ("has no need of
// `gazetteer:postal_pattern`") says so, and it is the right call anyway:
// the column is the publisher's data, the pattern is a regex run over a
// formatted display string. Where a catalog declares both, the regex is
// the fallback for rows whose column is empty.
//
// Same `__deps` seam as address-ladder.test.js: hyparquet loads from a
// pinned `https:` CDN URL that Node's ESM loader refuses to import, so the
// index loaders are faked and everything else is real code.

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

// --- 1. the column is read -------------------------------------------

test('postal_code column: a row that carries one populates result.postal', async () => {
  const g = makeGeocoder([{ name: '4100 Delmar Blvd', extra: { postal_code: '63108' } }]);
  const [hit] = await g.search('4100 Delmar');
  assert.ok(hit, 'nothing resolved');
  assert.equal(hit.postal, '63108');
});

test('postal_code column: a catalog that declares NO pattern still reports the column -- the spec recommended shape', async () => {
  // No `gazetteer:postal_pattern` anywhere in the manifest: this is the
  // publisher who followed the spec's advice and, before this fix, got
  // `postal: null` on every row.
  const g = makeGeocoder([{ name: '4100 Delmar Blvd', extra: { postal_code: '63108' } }]);
  const [hit] = await g.search('4100 Delmar');
  assert.equal(hit.postal, '63108');
});

// --- 2. precedence: the column beats the regex ------------------------

test('postal_code column: the column WINS over gazetteer:postal_pattern when both exist', async () => {
  // The name carries a different (stale, or differently formatted) code
  // than the column does. Row data beats a regex over a display string.
  const g = makeGeocoder([{ name: '4100 Delmar Blvd, St. Louis, MO 63108', extra: { postal_code: '63112' } }], {
    manifestExtra: { postal_pattern: '\\b(\\d{5})\\b' },
  });
  const [hit] = await g.search('4100 Delmar');
  assert.equal(hit.postal, '63112', 'the column must win over the pattern');
});

test('postal_code column: the pattern still answers a row whose column is absent or blank', async () => {
  const g = makeGeocoder(
    [
      { name: '1 Absent Ave, St. Louis, MO 63108' },
      { name: '2 Blank Ave, St. Louis, MO 63109', extra: { postal_code: '   ' } },
      { name: '3 Null Ave, St. Louis, MO 63110', extra: { postal_code: null } },
    ],
    { manifestExtra: { postal_pattern: '\\b(\\d{5})\\b' } },
  );
  assert.equal((await g.search('1 Absent'))[0].postal, '63108');
  assert.equal((await g.search('2 Blank'))[0].postal, '63109');
  assert.equal((await g.search('3 Null'))[0].postal, '63110');
});

// --- 3. neither: still null, never a guess ----------------------------

test('postal_code column: a catalog with neither the column nor a pattern still reports postal: null', async () => {
  const g = makeGeocoder(['4100 Delmar Blvd, St. Louis, MO 63108']);
  const [hit] = await g.search('4100 Delmar');
  assert.equal(hit.postal, null, 'five digits in the name must NOT be guessed at');
});

// --- 4. absent column costs nothing -----------------------------------

test('postal_code column: it is OPTIONAL -- an index without it loads with no schema error', async () => {
  const rows = [
    { name: 'Kenya', name_norm: 'kenya', level: 0, country: 'KEN', feature_id: 'ADM0-KEN', source: 'test', bbox: { xmin: 0, ymin: 0, xmax: 1, ymax: 1 } },
  ];
  setHyparquetModules({ hyparquet: { parquetReadObjects: async () => rows }, compressors: {} });
  const result = await loadFullIndex('https://example.test/index.parquet', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }));
  assert.equal(result.rows.length, 1);
  assert.equal('postal_code' in result.rows[0], false, 'nothing may be synthesized for a column the index does not have');
});

test('postal_code column: a declared column survives the loader row projection untouched', async () => {
  // There is no column whitelist on this path -- `projectRow` aliases the
  // feature-id column and defaults `source`, and passes every other column
  // through. This pins the FULL-LOAD loader (`loadFullIndex`) only; the
  // range path reads its row groups through `searchRangeIndex`, which the
  // range-mode test at the bottom of this file drives end to end against
  // real parquet bytes.
  const rows = [
    { name: '4100 Delmar Blvd', name_norm: '4100 delmar blvd', level: 3, country: 'US', shape_id: 'a1', bbox: { xmin: 0, ymin: 0, xmax: 1, ymax: 1 }, postal_code: '63108' },
  ];
  setHyparquetModules({ hyparquet: { parquetReadObjects: async () => rows }, compressors: {} });
  const result = await loadFullIndex('https://example.test/index.parquet', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }), {
    featureIdColumn: 'shape_id',
    defaultSource: 'test-gazetteer',
  });
  assert.equal(result.rows[0].postal_code, '63108');
});

afterEach(() => clearHyparquetModules());

// --- the decoded cell's type ------------------------------------------

test('columnPostal: a string is read verbatim, leading zeros and all', () => {
  assert.equal(columnPostal('63108'), '63108');
  assert.equal(columnPostal('01234'), '01234');
  assert.equal(columnPostal('SW1A 1AA'), 'SW1A 1AA');
  assert.equal(columnPostal(' 63108 '), '63108');
});

test('columnPostal: a numeric cell is coerced, per the repo BigInt pitfall', () => {
  // A publisher who types the column as parquet INT32/INT64 gets a number
  // or a BigInt out of hyparquet. One BigInt anywhere in a SearchResult
  // makes `JSON.stringify` throw (pitfall 5), so it is coerced here rather
  // than carried. Note what such a column CANNOT carry: '01234' is not an
  // integer, so a publisher with leading zeros must type the column as a
  // string -- which is what the spec's "the row's postal code" implies.
  assert.equal(columnPostal(63108), '63108');
  assert.equal(columnPostal(63108n), '63108');
  assert.equal(columnPostal(Number.NaN), null);
  assert.equal(columnPostal(Infinity), null);
});

test('columnPostal: only a POSITIVE INTEGER is coerced -- 0, negatives and fractions are no postal code', () => {
  // `columnPostal(0) -> '0'` would not just invent a postal code: it would
  // also suppress the `gazetteer:postal_pattern` fallback for that row,
  // because the `??` chain stops at the first non-null.
  assert.equal(columnPostal(0), null);
  assert.equal(columnPostal(-63108), null);
  assert.equal(columnPostal(631.08), null);
  assert.equal(columnPostal(0n), null);
  assert.equal(columnPostal(-63108n), null);
});

test('postal_code column: a zero cell does NOT suppress the declared pattern fallback', async () => {
  const g = makeGeocoder([{ name: '4100 Delmar Blvd, St. Louis, MO 63108', extra: { postal_code: 0 } }], {
    manifestExtra: { postal_pattern: '\\b(\\d{5})\\b' },
  });
  const [hit] = await g.search('4100 Delmar');
  assert.equal(hit.postal, '63108', 'a zero cell is no postal code, so the pattern must still answer');
});

test('columnPostal: an absent, blank or non-scalar cell is no postal code at all', () => {
  assert.equal(columnPostal(undefined), null);
  assert.equal(columnPostal(null), null);
  assert.equal(columnPostal(''), null);
  assert.equal(columnPostal('   '), null);
  assert.equal(columnPostal({ code: '63108' }), null);
  assert.equal(columnPostal(['63108']), null);
  assert.equal(columnPostal(true), null);
});

test('postal_code column: a BigInt cell does not make the result unserializable', async () => {
  const g = makeGeocoder([{ name: '4100 Delmar Blvd', extra: { postal_code: 63108n } }]);
  const [hit] = await g.search('4100 Delmar');
  assert.equal(hit.postal, '63108');
  assert.doesNotThrow(() => JSON.stringify(hit));
});

// --- interpolation inherits the run's code ----------------------------

test('postal_code column: an interpolated address inherits its parcel run postal code', async () => {
  const g = makeGeocoder([{ name: '2106-2110 Blair Ave', extra: { postal_code: '63106' } }], { options: { addresses: true } });
  const [hit] = await g.search('2108 Blair Ave');
  assert.equal(hit.rank.matchStage, 'interpolated');
  assert.equal(hit.postal, '63106', 'a synthesized row carries the source run own column');
});

// --- 5. the RANGE path serves the column too ----------------------------
//
// Everything above reaches rows through the full-load path or through the
// `__deps` fakes. This one is the guard for column projection on range
// reads: `searchRangeIndex` reads whole row groups today, and a future
// change that projects columns there and leaves `postal_code` out must
// fail HERE, not silently in production. So: real hyparquet and real
// parquet bytes (hyparquet-writer, two row groups), served through a
// Range-aware fetch stub, with the real `openRangeIndex`/`searchRangeIndex`
// doing the reads. A `gazetteer:postal_pattern` is ALSO declared, and the
// formatted name carries a DIFFERENT five-digit code than the column --
// a range read that loses the column cannot pass by leaking into the
// pattern fallback.

/** A `fetch` that serves `bytes` with real HTTP Range semantics (the shape
 *  extract-core's test helper uses; hyparquet's `asyncBufferFromUrl` issues
 *  a HEAD for the length, then ranged GETs). */
function rangeHost(bytes) {
  return async function fakeFetch(url, init = {}) {
    const range = init.headers?.get?.('Range') ?? null;
    if (init.method === 'HEAD' || !range) {
      return new Response(init.method === 'HEAD' ? null : bytes, {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength), 'accept-ranges': 'bytes' },
      });
    }
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = Number(m[1]);
    const end = m[2] === '' ? bytes.byteLength : Number(m[2]) + 1;
    const slice = bytes.slice(start, end);
    return new Response(slice, {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end - 1}/${bytes.byteLength}`, 'content-length': String(slice.byteLength) },
    });
  };
}

test('postal_code column: RANGE mode delivers the column from real parquet row groups, ahead of the declared pattern', async () => {
  const hyparquet = await import('hyparquet');
  const { compressors } = await import('hyparquet-compressors');
  const { parquetWriteBuffer } = await import('hyparquet-writer');
  setHyparquetModules({ hyparquet, compressors });

  // Four rows, ascending by name_norm (the builder guarantee), split into
  // two row groups so the read really is a per-group range fetch.
  const rows = [
    { name: '1 Absent Ave, St. Louis, MO 63101', postal_code: null },
    { name: '2 Filler St, St. Louis, MO 63102', postal_code: '63102' },
    { name: '4100 Delmar Blvd, St. Louis, MO 63108', postal_code: '63112' },
    { name: '9 Zed Way, St. Louis, MO 63109', postal_code: '63109' },
  ].map((r) => ({
    ...r,
    name_norm: normalize(r.name),
    level: 3,
    country: 'US',
    feature_id: r.name,
    source: 'test-gazetteer',
    bbox: { xmin: BBOX.xmin, ymin: BBOX.ymin, xmax: BBOX.xmax, ymax: BBOX.ymax },
  }));
  const str = (name) => ({ name, type: 'BYTE_ARRAY', converted_type: 'UTF8', repetition_type: 'OPTIONAL' });
  const dbl = (name) => ({ name, type: 'DOUBLE', repetition_type: 'OPTIONAL' });
  const columns = [
    str('name'),
    str('name_norm'),
    { name: 'level', type: 'INT32', repetition_type: 'OPTIONAL' },
    str('country'),
    str('feature_id'),
    str('source'),
    [{ name: 'bbox', repetition_type: 'OPTIONAL', num_children: 4 }, dbl('xmin'), dbl('ymin'), dbl('xmax'), dbl('ymax')],
    str('postal_code'),
  ];
  const columnNames = ['name', 'name_norm', 'level', 'country', 'feature_id', 'source', 'bbox', 'postal_code'];
  const bytes = new Uint8Array(parquetWriteBuffer({
    columnData: columnNames.map((name) => ({ name, data: rows.map((r) => r[name]) })),
    schema: [{ name: 'schema', num_children: columns.length }, ...columns.flat()],
    rowGroupSize: 2,
  }));

  const g = new Geocoder({
    indexUrl: 'https://example.test/index.json',
    loadStrategy: 'range',
    fuzzy: false,
    limit: 5,
    fetch: rangeHost(bytes),
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: rows.length,
        levels: [3],
        index: { url: './index.parquet', size: bytes.byteLength },
        postal_pattern: '\\b(\\d{5})\\b',
        attribution: [{ text: 'Test', license: 'CC0-1.0', share_alike: false }],
      }),
    },
  });
  await g.load();
  assert.equal(g.info.strategy, 'range');

  const [delmar] = await g.search('4100 Delmar');
  assert.ok(delmar, 'nothing resolved on the range path');
  assert.equal(
    delmar.postal,
    '63112',
    "the range read must deliver the row's postal_code column; '63108' here means the column was dropped and the pattern leaked through",
  );

  // And the pattern still answers a range-read row whose column is null.
  const [absent] = await g.search('1 Absent');
  assert.equal(absent.postal, '63101');
  g.close();
});
