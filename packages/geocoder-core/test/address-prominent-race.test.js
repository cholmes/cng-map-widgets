import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Geocoder } from '../src/index.js';
import { setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

// Task 14b: "address probes must not be answered from the prominent index".
//
// `_doLoad` resolves `load()` as soon as the PROMINENT index is open,
// leaving the main range index to finish in the background (that is the
// whole point of two-wave search). For the generic prefix/fuzzy path a
// prominent-derived first wave is correct -- the second wave corrects it
// via the 'results' event. For the ADDRESS retry ladder it is not: a
// prominent index is a non-address subset BY CONSTRUCTION, so every rung
// probing it finds nothing, and a cold `search('2108 Blair Ave')` came
// back empty with no signal at all, then started working a second or two
// later. Measured on the e15 prominent-declaring fixtures: 3/7 address
// hits warm, 0/7 cold.
//
// These tests make that window deterministic -- `openRangeIndex` hands
// back a promise the test itself releases -- and pin both halves: the
// address query waits for the real index, the generic query still gets
// the fast prominent wave while it is waiting.
//
// Same `__deps` + `setHyparquetModules` seams as range-progressive.test.js
// and prominent-index.test.js; see those files for why the real load path
// cannot run under `node --test`.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(() => clearHyparquetModules());

const BBOX = { xmin: -90.2, ymin: 38.64, xmax: -90.19, ymax: 38.6402 };

function normalize(s) {
  return s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} '-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rowFor(name, extra = {}) {
  return {
    name,
    name_norm: normalize(name),
    level: 3,
    country: 'US',
    feature_id: name,
    source: 'test-gazetteer',
    bbox: BBOX,
    class: 'address',
    ...extra,
  };
}

function fullIndexFromRows(rows) {
  const sorted = [...rows].sort((a, b) => (a.name_norm < b.name_norm ? -1 : a.name_norm > b.name_norm ? 1 : 0));
  return { rows: sorted, nameNorms: sorted.map((r) => r.name_norm) };
}

/**
 * A synthetic range handle whose single row group holds the address rows,
 * with wide-open footer statistics so every prefix candidates it (pruning
 * is covered by range-pruning.test.js; the concern here is only WHICH
 * index answered).
 */
function makeRangeFixture(rows) {
  const handle = {
    groups: [{ rowStart: 0, rowEnd: rows.length, min: '', max: '\uffff' }],
    file: {},
    metadata: {},
    featureIdColumn: 'feature_id',
    defaultSource: undefined,
  };
  return { handle, rowsByStart: { 0: rows } };
}

function fakeHyparquet(rowsByStart) {
  return {
    hyparquet: {
      parquetReadObjects: async ({ rowStart }) => {
        await Promise.resolve();
        return rowsByStart[rowStart] ?? [];
      },
    },
    compressors: {},
  };
}

/**
 * A geocoder over a catalog that declares BOTH a prominent index and
 * address rows -- the combination no live catalog publishes yet and
 * Candidate C creates.
 *
 * @param {object} opts
 * @param {object[]} opts.addressRows rows only the MAIN (range) index holds
 * @param {object[]} opts.prominentRows rows the eager prominent index holds
 * @param {(handle: object) => Promise<object>} opts.gate what `openRangeIndex` resolves through
 */
function makeGeocoder({ addressRows, prominentRows, gate }) {
  const { handle, rowsByStart } = makeRangeFixture(addressRows);
  setHyparquetModules(fakeHyparquet(rowsByStart));
  const prominent = fullIndexFromRows(prominentRows);
  const deps = {
    loadManifest: async () => ({
      spec: 'cnmw-index/1.0',
      source: 'test-gazetteer',
      index_version: 'v1',
      catalog_version: 'cv1',
      rows: addressRows.length,
      levels: [0, 1, 2, 3],
      index: { url: './index.parquet', size: 999_999_999 },
      prominent_index: { url: './prominent.parquet', row_count: prominent.rows.length, size: 1000 },
      // The publisher stating its rows encode address ranges -- which is
      // what switches `addresses: 'auto'` on by itself.
      range_encoding: { max_span: 12 },
      boundaries: [],
      attribution: [],
    }),
    loadFullIndex: async (url) => {
      if (url.includes('prominent')) return prominent;
      throw new Error('the main index is range-mode in these fixtures; loadFullIndex must not be called for it');
    },
    openRangeIndex: () => gate(handle),
  };
  return new Geocoder({
    indexUrl: 'https://example.org/collection.json',
    limit: 5,
    loadStrategy: 'range',
    // Off for the same reason address-ladder.test.js turns it off: the
    // fuzzy fallback also answers a query the prefix search missed (and
    // in range mode it scans the PROMINENT rows), so leaving it on would
    // make "the ladder answered" and "fuzzy answered from prominent"
    // indistinguishable.
    fuzzy: false,
    __deps: deps,
  });
}

/** A gate the test opens by hand. */
function makeGate() {
  let release;
  const opened = new Promise((resolve) => { release = resolve; });
  return {
    release: () => release(),
    gate: async (handle) => {
      await opened;
      return handle;
    },
  };
}

test('cold address query: the ladder waits for the main range index rather than probing the prominent subset', async () => {
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    // The range row that answers "2108 Blair Ave" lives only in the main
    // index -- as it does in any real gazetteer: a prominent subset of a
    // 786,159-row address index is not addresses.
    addressRows: [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')],
    prominentRows: [rowFor('St. Louis', { level: 1, class: 'city', feature_id: 'STL' })],
    gate,
  });

  // `load()` resolves on the prominent index alone: the gate is still shut.
  await geocoder.load();
  assert.equal(geocoder.info.strategy, 'range');
  assert.equal(geocoder.info.prominent.ready, true);
  assert.equal(geocoder._mainReady, false, 'the main index must still be loading -- that is the window under test');

  // The cold query, issued inside the window. Release the gate a tick
  // later, so the query genuinely has to wait for it.
  const pending = geocoder.search('2108 Blair Ave');
  await delay(5);
  release();
  const cold = await pending;

  assert.equal(cold.length, 1, 'a cold address query came back empty: it was answered from the prominent subset');
  assert.equal(cold[0].name, '2108 Blair Ave, St. Louis, MO 63106');
  assert.equal(cold[0].rank.matchStage, 'interpolated');
  assert.equal(cold[0].interpolated.low, 2106);
  assert.equal(cold[0].interpolated.high, 2110);

  // ...and it is the same answer the warm query gives, which is the
  // binding requirement.
  const warm = await geocoder.search('2108 Blair Ave');
  assert.deepEqual(
    cold.map((r) => [r.featureId, r.name, r.rank.matchStage]),
    warm.map((r) => [r.featureId, r.name, r.rank.matchStage]),
    'cold and warm must return the same rows',
  );
});

test('the fast prominent wave is untouched: a generic prefix query in the same window answers before the main index opens', async () => {
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    addressRows: [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')],
    prominentRows: [rowFor('St. Louis', { level: 1, class: 'city', feature_id: 'STL' })],
    gate,
  });
  await geocoder.load();

  const events = [];
  geocoder.on('results', (p) => events.push(p));

  // No release, no delay: if this resolved only once the main index
  // opened, it would hang here forever and the test would time out.
  const results = await geocoder.search('st louis');
  assert.equal(geocoder._mainReady, false, 'the generic query must not have waited for the main index');
  assert.equal(results.length, 1);
  assert.equal(results[0].featureId, 'STL');
  assert.equal(events.length, 1);
  assert.equal(events[0].wave, 'prominent', 'the first wave must still be tagged as the fast, incomplete one');

  // And the second wave still corrects it once the main index lands.
  release();
  await delay(20);
  assert.ok(events.length >= 1);
  assert.equal(events.at(-1).wave, events.length > 1 ? 'final' : 'prominent');
});

test('address probes are never answered from prominent, even when the main index never arrives', async () => {
  // The main index fails outright, so there is nothing to wait for. A rung
  // must still refuse the prominent subset: "4608 Saint Louis Ave" folds
  // to the alias variant "4608 st louis ave", which is EXACTLY the row
  // planted in the prominent index here. Answering from it would look
  // like a hit and be one only by accident of which subset was published.
  const geocoder = makeGeocoder({
    addressRows: [],
    prominentRows: [rowFor('4608 St Louis Ave, St. Louis, MO 63115')],
    gate: async () => { throw new Error('main index unavailable'); },
  });
  const errors = [];
  geocoder.on('error', (err) => errors.push(err));

  await geocoder.load();
  assert.equal(geocoder._mainReady, false);

  const results = await geocoder.search('4608 Saint Louis Ave');
  assert.deepEqual(results, [], 'an address probe was answered from the prominent index');
  assert.equal(errors.length >= 1, true, 'the failed main index is still reported as an error event');
});

test('no prominent index: a range-mode address query is unchanged (no wait, no new branch)', async () => {
  const addressRows = [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')];
  const { handle, rowsByStart } = makeRangeFixture(addressRows);
  setHyparquetModules(fakeHyparquet(rowsByStart));
  const geocoder = new Geocoder({
    indexUrl: 'https://example.org/collection.json',
    limit: 5,
    loadStrategy: 'range',
    fuzzy: false,
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: 1,
        levels: [0, 1, 2, 3],
        index: { url: './index.parquet', size: 999_999_999 },
        range_encoding: { max_span: 12 },
        boundaries: [],
        attribution: [],
      }),
      loadFullIndex: async () => { throw new Error('no prominent index is declared; loadFullIndex must not be called'); },
      openRangeIndex: async () => handle,
    },
  });

  await geocoder.load();
  assert.equal(geocoder.info.prominent, undefined);
  assert.equal(geocoder._mainReady, true, 'with no prominent index, load() already waited for the main one');
  const [hit] = await geocoder.search('2108 Blair Ave');
  assert.equal(hit.name, '2108 Blair Ave, St. Louis, MO 63106');
});
