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
 * @param {object} [opts.options] extra `GeocoderOptions`
 */
function makeGeocoder({ addressRows, prominentRows, gate, options = {} }) {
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
    ...options,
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

test('the fast prominent wave is untouched: a generic prefix query in the same window answers before the main index opens, and the second wave still corrects it', async () => {
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    // `St Louis Ave` is in the MAIN index only -- so the final wave has a
    // row to add that the prominent wave could not have had, which is what
    // makes the second-wave assertion below non-vacuous.
    addressRows: [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106'), rowFor('St Louis Ave', { level: 2, class: 'street', feature_id: 'STL-AVE' })],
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

  // And the second wave still corrects it once the main index lands --
  // asserted on the row it adds, not on "whatever the last event was".
  release();
  await delay(50);
  assert.equal(events.length, 2, 'the main index holds a matching row the prominent wave missed: a final wave must have fired');
  assert.equal(events[1].wave, 'final');
  assert.deepEqual(events[1].results.map((r) => r.featureId).sort(), ['STL-AVE']);
});

test('fix round 1: a non-address cold miss the prominent rows can answer by FUZZY does not wait either', async () => {
  // The review finding this guards. Gated on "the prefix search found
  // nothing" alone, every cold miss on an addresses-enabled catalog paid
  // the main index's footer open -- including the typo'd place names the
  // prominent index exists to answer (measured 24ms -> 2893ms median on
  // St. Louis). The fast wave gets its FULL turn, fuzzy fallback included,
  // before anything waits.
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    addressRows: [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')],
    prominentRows: [rowFor('Forest Park', { level: 2, class: 'park', feature_id: 'FP' })],
    gate,
    options: { fuzzy: true },
  });
  await geocoder.load();

  // No release: "forst park" prefix-matches nothing, and if this waited for
  // the main index it would hang here.
  const results = await geocoder.search('forst park');
  assert.equal(geocoder._mainReady, false, 'a fuzzy-answerable query must not have waited for the main index');
  assert.equal(results.length, 1);
  assert.equal(results[0].featureId, 'FP');
  assert.equal(results[0].rank.matchClass, 'fuzzy', 'the prominent-scanning fuzzy fallback is what answered');
  release();
});

test('fix round 1: a query opening with a house number waits even when the fuzzy scan COULD have answered from prominent', async () => {
  // The house-number gate. The prominent subset carries the street row
  // "S Memorial Dr", which the fuzzy scan answers "1 Memorial Dr" with at a
  // decent similarity -- and which is not what the user asked for. The
  // ladder's directional rung, against the real index, has the address.
  // Without the gate this query is answered fast and wrongly; with it, the
  // fuzzy scan is not even consulted.
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    addressRows: [rowFor('1 S Memorial Dr, St. Louis, MO 63102')],
    prominentRows: [rowFor('S Memorial Dr', { level: 2, class: 'street', feature_id: 'SMD' })],
    gate,
    options: { fuzzy: true },
  });
  await geocoder.load();

  const pending = geocoder.search('1 Memorial Dr');
  await delay(5);
  release();
  const [hit] = await pending;
  assert.ok(hit, 'the cold numbered query was not answered');
  assert.equal(hit.name, '1 S Memorial Dr, St. Louis, MO 63102');
  assert.equal(hit.rank.matchStage, 'directional');
  assert.notEqual(hit.featureId, 'SMD', 'the prominent street row must not be what answers a numbered address query');
});

test('fix round 1: a cold address query still waits even with the fuzzy fallback on -- nothing in the prominent rows resembles it', async () => {
  // The other half of the same branch: the fuzzy scan is given its turn,
  // finds nothing (a 20k-row place-name subset holds nothing resembling
  // "2108 blair ave"), and the wait happens anyway. This is why reordering
  // the fast wave ahead of the wait costs no address-row resolution.
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    addressRows: [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')],
    prominentRows: [rowFor('Forest Park', { level: 2, class: 'park', feature_id: 'FP' })],
    gate,
    options: { fuzzy: true },
  });
  await geocoder.load();

  const pending = geocoder.search('2108 Blair Ave');
  await delay(5);
  release();
  const [hit] = await pending;
  assert.ok(hit, 'the cold address query was not answered');
  assert.equal(hit.name, '2108 Blair Ave, St. Louis, MO 63106');
  assert.equal(hit.rank.matchStage, 'interpolated');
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

test('review finding I1: keystrokes superseded during the open window do not each re-run the whole query when the gate opens', async () => {
  // `search()` does not cancel a superseded call -- it bumps
  // `_searchGeneration` and discards the result -- which is free only while
  // a superseded call is cheap. The cold-address wait makes them expensive
  // AND synchronises them: every keystroke typed inside the 1-2s open
  // window parks on the same `_mainReadyPromise`, so without a generation
  // check every one of them recurses into a full range search at the
  // instant the gate opens. This pins that only the LIVE generation does.
  //
  // The re-entry count is what is asserted, not the read count: this
  // fixture\'s handle has a single row group and no `groupCache` at all
  // (`makeRangeFixture` builds the handle by hand, not through
  // `openRangeIndex`, so nothing attaches one), which means a read count
  // here would measure how narrow the fixture is -- one group, re-read
  // per re-run -- rather than whether the fix stops the re-runs.
  const addressRows = [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')];
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    addressRows,
    prominentRows: [rowFor('St. Louis', { level: 1, class: 'city', feature_id: 'STL' })],
    gate,
  });

  await geocoder.load();
  assert.equal(geocoder._mainReady, false, 'the main index must still be loading -- that is the window under test');

  // Count every entry into the query path, the recursion included.
  let runs = 0;
  const realRunSearch = geocoder._runSearch.bind(geocoder);
  geocoder._runSearch = (...args) => {
    runs++;
    return realRunSearch(...args);
  };

  // Eleven keystrokes of `2108 Blair Ave`, every one a numbered address
  // query (so the house-number gate sends each straight to the wait with no
  // fuzzy pre-empt), all issued inside the window. Only the last is still
  // current when the gate opens.
  //
  // They are spaced by a tick, because that is what typing is: issued in
  // one synchronous burst, `search()`'s own post-`load()` generation check
  // turns all but the last into `[]` before any of them reaches
  // `_runSearch`, and there is no herd to gather. A keystroke that gets as
  // far as the wait and is superseded THERE is the case this fix is for.
  const typed = '2108 Blair Ave';
  const pending = [];
  for (let n = 4; n <= typed.length; n++) {
    pending.push(geocoder.search(typed.slice(0, n)));
    await delay(1);
  }
  assert.equal(pending.length, 11);
  assert.equal(runs, 11, 'each keystroke enters the query path exactly once before the gate opens');

  release();
  const settled = await Promise.all(pending);

  // Every superseded query resolved to `[]` -- never a rejection, which is
  // the documented contract the generation check must not break.
  for (let i = 0; i < settled.length - 1; i++) {
    assert.deepEqual(settled[i], [], `superseded query ${i} did not resolve to []`);
  }
  assert.equal(settled.at(-1)[0].name, '2108 Blair Ave, St. Louis, MO 63106', 'the live query still answers');
  assert.equal(settled.at(-1)[0].rank.matchStage, 'interpolated');

  // ONE re-run, by the live generation. Without the check it is eleven.
  assert.equal(runs, 12, `${runs - 11} of 11 superseded queries re-ran the whole search after the gate opened`);
});

test('review fix: a query superseded while its own rows are being read does not re-run after the gate opens', async () => {
  // The I1 check above captured `_searchGeneration` INSIDE `_runSearch`,
  // after `_searchRows` had already been awaited -- so a query superseded
  // during that await read the newer query's generation as its own, matched
  // it, and recursed into a full range search for a dead query anyway. The
  // generation now comes in as a parameter from `search()`, fixed at the
  // moment the call started. This holds `_searchRows` open to make that
  // window wide enough to type into.
  const addressRows = [rowFor('2106-2110 Blair Ave, St. Louis, MO 63106')];
  const { gate, release } = makeGate();
  const geocoder = makeGeocoder({
    addressRows,
    prominentRows: [rowFor('St. Louis', { level: 1, class: 'city', feature_id: 'STL' })],
    gate,
  });

  await geocoder.load();
  assert.equal(geocoder._mainReady, false);

  let runs = 0;
  const realRunSearch = geocoder._runSearch.bind(geocoder);
  geocoder._runSearch = (...args) => {
    runs++;
    return realRunSearch(...args);
  };

  let openHold;
  const hold = new Promise((resolve) => { openHold = resolve; });
  const realSearchRows = geocoder._searchRows.bind(geocoder);
  let holdNext = true;
  geocoder._searchRows = async (...args) => {
    const rows = await realSearchRows(...args);
    if (holdNext) {
      holdNext = false;
      await hold;
    }
    return rows;
  };

  const first = geocoder.search('2108 Blair Av');
  await delay(1); // the first query is now parked inside its own row read
  const second = geocoder.search('2108 Blair Ave');
  await delay(1);
  openHold(); // the first query resumes, superseded, into the cold-address gate
  await delay(1);
  release();

  assert.deepEqual(await first, [], 'the superseded query still resolves to [], never rejects');
  assert.equal((await second)[0].name, '2108 Blair Ave, St. Louis, MO 63106');
  assert.equal(runs, 3, `only the live query may re-run: ${runs - 3} superseded re-run(s)`);
});
