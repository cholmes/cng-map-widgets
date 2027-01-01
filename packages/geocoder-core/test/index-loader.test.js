import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { indexFromMetadata } from '@cngeo/spec';
import {
  openRangeIndex,
  searchRangeIndex,
  readRangeGroup,
  createGroupCache,
  selectCandidateGroups,
  footerLevelBounds,
  POPULATION_THRESHOLD,
  DEFAULT_GROUP_CACHE_SIZE,
  DEFAULT_RANGE_MAX_CANDIDATE_GROUPS,
} from '../src/index-loader.js';
import { DEFAULT_ADDRESS_MAX_GROUPS } from '../src/address-search.js';
import { Geocoder } from '../src/index.js';
import { setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

// Task 3 ("retire the HEAD"): `openRangeIndex` called
// `hyparquet.asyncBufferFromUrl({ url, fetch, requestInit })` with no
// `byteLength`, so hyparquet always issued a HEAD request to learn the
// file's size before it could even ask for the footer -- even though the
// manifest already declares `index.size`. hyparquet 1.34.1 skips that HEAD
// entirely when `byteLength` is supplied (`asyncBufferFromUrl`'s
// `byteLength ??= await byteLengthFromUrl(...)`).
//
// This exercises the REAL hyparquet (injected via the host seam, since
// plain `node --test` can't `import()` the pinned CDN URL) against a real
// parquet buffer served by a fake fetch that honors Range/HEAD like a real
// object-storage endpoint would -- not a mock of `openRangeIndex` itself.

afterEach(() => clearHyparquetModules());

function buildIndexParquet() {
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'name_norm', data: ['alpha', 'beta', 'gamma'], type: 'STRING', nullable: false },
      { name: 'feature_id', data: ['f1', 'f2', 'f3'], type: 'STRING', nullable: false },
    ],
    rowGroupSize: 3,
    createdBy: '@cngeo/geocoder-core test',
  });
  return new Uint8Array(buffer);
}

/**
 * A `fetch` that serves `bytes` over real HTTP Range/HEAD semantics, like
 * object storage, and records `{ method, range }` per request.
 */
function rangeFetch(bytes, log) {
  return async function fakeFetch(url, init = {}) {
    const method = init.method ?? 'GET';
    const range = init.headers?.get?.('Range') ?? null;
    log.push({ method, range });
    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength), 'accept-ranges': 'bytes' },
      });
    }
    if (!range) {
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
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

test('openRangeIndex with byteLength issues no HEAD', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildIndexParquet();
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, { byteLength: bytes.byteLength });

  assert.equal(log.some((r) => r.method === 'HEAD'), false, 'a declared byteLength must make hyparquet skip its size HEAD entirely');
  assert.equal(log[0].method, 'GET', 'first request must be the footer read, not a HEAD');
  assert.ok(log[0].range, 'first request must be a Range request (the footer), not a whole-file GET');
});

test('openRangeIndex with no byteLength given still issues a HEAD (unchanged default behavior)', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildIndexParquet();
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536);

  assert.equal(log.some((r) => r.method === 'HEAD'), true, 'absent byteLength must behave exactly as before this change: hyparquet still HEADs for the size');
});

test('openRangeIndex with a non-numeric byteLength behaves the same as omitting it (still HEADs)', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildIndexParquet();
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, { byteLength: undefined });

  assert.equal(log.some((r) => r.method === 'HEAD'), true);
});

// --- Geocoder#load(): the real call-site coercion (geocoder.js's
// `toFiniteNumber(manifest.index?.size)`) ----------------------------------
//
// The three tests above pin down `openRangeIndex` forwarding whatever
// `options.byteLength` it's handed -- they never touch `toFiniteNumber`,
// which is geocoder.js's own job and where the brief's "a non-numeric
// declared size must behave exactly as today" constraint actually lives.
// A manifest's `index.size` is attacker-adjacent JSON from a published
// catalog, not a value this code controls, so a string, `NaN`, or an
// absent field are all real inputs a catalog could ship. These fake
// `openRangeIndex` at the `Geocoder` level (the same `__deps` seam
// `prominent-index.test.js` uses for its own footer_bytes/handleCache
// assertions) and inspect exactly what `_doLoad` passed it -- the
// coercion itself, not a re-test of the forwarding already covered above.

function rangeManifest(size) {
  return {
    spec: 'cnmw-index/1.0',
    source: 'test-source',
    index_version: 'v1',
    catalog_version: 'cv1',
    rows: 0,
    levels: [4],
    index: { url: './index.parquet', size },
    boundaries: [],
    attribution: [],
  };
}

async function loadAndCaptureByteLength(size) {
  const seenOptions = [];
  const deps = {
    loadManifest: async () => rangeManifest(size),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seenOptions.push(options);
      return { groups: [], rows: 0 };
    },
  };
  // `loadStrategy: 'range'` forces the range branch regardless of the
  // declared size -- the thing under test is the coercion, not the
  // full-vs-range threshold (already covered elsewhere).
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  await geocoder.load();
  return seenOptions[0].byteLength;
}

test('Geocoder#load(): a numeric manifest index.size reaches openRangeIndex as options.byteLength, unchanged', async () => {
  assert.equal(await loadAndCaptureByteLength(123_456), 123_456);
});

test('Geocoder#load(): a string index.size (malformed JSON from a catalog) coerces to byteLength: undefined', async () => {
  assert.equal(await loadAndCaptureByteLength('123456'), undefined);
});

test('Geocoder#load(): a NaN index.size coerces to byteLength: undefined', async () => {
  assert.equal(await loadAndCaptureByteLength(NaN), undefined);
});

test('Geocoder#load(): an absent index.size (no size field at all) coerces to byteLength: undefined', async () => {
  const seenOptions = [];
  const manifest = rangeManifest(0);
  delete manifest.index.size;
  const deps = {
    loadManifest: async () => manifest,
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seenOptions.push(options);
      return { groups: [], rows: 0 };
    },
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  await geocoder.load();
  assert.equal(seenOptions[0].byteLength, undefined);
});

// --- Task 4, "plain-search row-group cache" -------------------------------
//
// `searchRangeIndex` had NO cache at all: consecutive keystrokes ("sa" then
// "san") whose candidate row groups overlap re-fetch the same groups from
// scratch every time, even though `readRangeGroup`'s caller
// (`Geocoder#_readAddressRangeGroup`) already had exactly this LRU for the
// address ladder's own repeated probes. `createGroupCache` extracts that
// LRU so `openRangeIndex` can attach ONE of it to the handle
// (`handle.groupCache`), and both `searchRangeIndex` and `readRangeGroup`
// consult it -- these tests exercise the real `openRangeIndex` +
// `searchRangeIndex` against a real parquet fixture, over the same
// Range-honoring fake fetch used above, and count actual HTTP requests.

/**
 * Eight rows, sorted by `name_norm` exactly as a real index's builder would
 * sort them, laid out so that a "sa" search and a later "san" search
 * candidate DIFFERENT but OVERLAPPING sets of row groups (rowGroupSize: 2
 * gives four groups of two rows each; "san"'s candidates are a strict
 * subset of "sa"'s).
 */
function buildSearchFixtureParquet() {
  const names = ['Sacramento', 'Salem', 'San Antonio', 'San Diego', 'San Francisco', 'Santa Fe', 'Saratoga', 'Seattle'];
  const nameNorms = names.map((n) => n.toLowerCase());
  for (let i = 1; i < nameNorms.length; i++) {
    if (!(nameNorms[i - 1] < nameNorms[i])) throw new Error(`fixture rows must be sorted: ${nameNorms[i - 1]} < ${nameNorms[i]}`);
  }
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'name', data: names, type: 'STRING', nullable: false },
      { name: 'name_norm', data: nameNorms, type: 'STRING', nullable: false },
      { name: 'feature_id', data: names.map((_, i) => `f${i}`), type: 'STRING', nullable: false },
    ],
    rowGroupSize: 2,
    createdBy: '@cngeo/geocoder-core test',
  });
  return new Uint8Array(buffer);
}

/** Counts calls to the real `hyparquet.parquetReadObjects`, and can be told
 *  to throw once (and only once) for a given `rowStart` before delegating
 *  to the real read -- a controlled, one-shot "this group's read failed"
 *  that still exercises real decode on every call that is allowed to
 *  succeed. */
function flakyHyparquet({ failRowStartOnce } = {}) {
  const failedOnce = new Set();
  const callsByRowStart = new Map();
  return {
    callsByRowStart,
    mods: {
      hyparquet: {
        ...hyparquet,
        parquetReadObjects: async (args) => {
          callsByRowStart.set(args.rowStart, (callsByRowStart.get(args.rowStart) ?? 0) + 1);
          if (args.rowStart === failRowStartOnce && !failedOnce.has(args.rowStart)) {
            failedOnce.add(args.rowStart);
            throw new Error('simulated network failure');
          }
          return hyparquet.parquetReadObjects(args);
        },
      },
      compressors,
    },
  };
}

test('searchRangeIndex: a second search over overlapping row groups issues no re-reads', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  const handle = await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, { byteLength: bytes.byteLength });
  assert.ok(handle.groupCache, 'openRangeIndex must attach a groupCache to the handle');
  const afterOpen = log.length;

  const first = await searchRangeIndex(handle, 'sa');
  assert.deepEqual(
    first.map((r) => r.name).sort(),
    ['Sacramento', 'Salem', 'San Antonio', 'San Diego', 'San Francisco', 'Santa Fe', 'Saratoga'],
  );
  const afterFirst = log.length;
  assert.ok(afterFirst > afterOpen, 'the first search must actually read row groups over the network');

  const second = await searchRangeIndex(handle, 'san');
  assert.deepEqual(
    // "Santa Fe" belongs here too -- "san" is a literal prefix of "santa".
    second.map((r) => r.name).sort(),
    ['San Antonio', 'San Diego', 'San Francisco', 'Santa Fe'],
  );
  assert.equal(log.length, afterFirst, 'every row group "san" needed was already read by "sa" -- zero new requests');
});

test('searchRangeIndex: a failed group read is retried on the next call, not replayed from the cache', async () => {
  const bytes = buildSearchFixtureParquet();
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  // Real hyparquet for the metadata/footer read inside openRangeIndex;
  // the flaky wrapper only affects parquetReadObjects (the row-group
  // reads searchRangeIndex itself triggers).
  setHyparquetModules({ hyparquet, compressors });
  const handle = await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, { byteLength: bytes.byteLength });

  // Group containing rows 4-5 ("san francisco", "santa fe") is one of
  // "san"'s two candidate groups (the other holds "san antonio"/"san
  // diego") -- fail its first read only.
  const flaky = flakyHyparquet({ failRowStartOnce: 4 });
  setHyparquetModules(flaky.mods);

  await assert.rejects(() => searchRangeIndex(handle, 'san'), /simulated network failure/);

  const retried = await searchRangeIndex(handle, 'san');
  assert.deepEqual(
    retried.map((r) => r.name).sort(),
    ['San Antonio', 'San Diego', 'San Francisco', 'Santa Fe'],
  );
  assert.equal(flaky.callsByRowStart.get(4), 2, 'the failed group was read again (failed once, then retried once)');
  assert.equal(flaky.callsByRowStart.get(2), 1, 'the group that succeeded the first time was never re-read -- its cache entry survived the sibling failure');
});

// --- Task 4 code review fix, Important 1: shared cache sizing ------------
//
// A cache sized at exactly one consumer's own per-query cap (24, for both
// `DEFAULT_RANGE_MAX_CANDIDATE_GROUPS` and `DEFAULT_ADDRESS_MAX_GROUPS`)
// can be wholly evicted by a single query of the OTHER kind: one
// unselective plain-search keystroke fills all 24 slots with its own
// groups, and the address ladder that runs right after it on the same
// query starts cold. `DEFAULT_GROUP_CACHE_SIZE` doubles the larger of the
// two per-query caps so a single query of either kind can fill at most
// half the cache.

test('DEFAULT_GROUP_CACHE_SIZE is double the larger of the two per-query caps, not equal to either', () => {
  assert.equal(DEFAULT_GROUP_CACHE_SIZE, Math.max(DEFAULT_RANGE_MAX_CANDIDATE_GROUPS, DEFAULT_ADDRESS_MAX_GROUPS) * 2);
  assert.ok(DEFAULT_GROUP_CACHE_SIZE > DEFAULT_RANGE_MAX_CANDIDATE_GROUPS);
  assert.ok(DEFAULT_GROUP_CACHE_SIZE > DEFAULT_ADDRESS_MAX_GROUPS);
});

test('createGroupCache: a full-width plain search does not evict a previously cached address-ladder group', () => {
  // Default size (createGroupCache() with no argument) is what
  // openRangeIndex attaches when the caller supplies no groupCacheSize --
  // the case this fix is about.
  const cache = createGroupCache();

  // The address ladder has already cached its own full DEFAULT_ADDRESS_MAX_GROUPS
  // worth of groups, at indices that do not collide with the plain-search
  // indices used below.
  const addressIndices = Array.from({ length: DEFAULT_ADDRESS_MAX_GROUPS }, (_, i) => 10_000 + i);
  for (const i of addressIndices) cache.set(i, Promise.resolve([{ marker: `address-${i}` }]));

  // The most unselective plain search possible: DEFAULT_RANGE_MAX_CANDIDATE_GROUPS
  // distinct, brand-new groups -- the worst case searchRangeIndex itself
  // ever asks for in one query.
  const searchIndices = Array.from({ length: DEFAULT_RANGE_MAX_CANDIDATE_GROUPS }, (_, i) => i);
  for (const i of searchIndices) cache.set(i, Promise.resolve([{ marker: `search-${i}` }]));

  // A cache sized at exactly 24 (either consumer's own per-query cap)
  // would have evicted every single address-ladder entry by now. At 48,
  // both full per-query sets fit at once.
  for (const i of addressIndices) {
    assert.ok(cache.get(i) !== undefined, `address group ${i} was evicted by the plain search`);
  }
});

// --- Task 4 code review fix, Important 2: a top-level, shared option -----
//
// `groupCacheSize` sizes a cache shared by plain search and the address
// ladder, but its only knob used to live under `addresses`, which reads as
// address-only. `GeocoderOptions.groupCacheSize` is now the top-level
// field; `addresses.groupCacheSize` keeps working as an alias, and the
// top-level field wins when both are given.

async function loadAndCaptureGroupCacheSize(geocoderOptions) {
  const seenOptions = [];
  const deps = {
    loadManifest: async () => rangeManifest(0),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seenOptions.push(options);
      return { groups: [], rows: 0 };
    },
  };
  const geocoder = new Geocoder({
    indexUrl: 'https://example.test/index.json',
    loadStrategy: 'range',
    __deps: deps,
    ...geocoderOptions,
  });
  await geocoder.load();
  return seenOptions[0].groupCacheSize;
}

test('Geocoder#load(): a top-level groupCacheSize reaches openRangeIndex', async () => {
  assert.equal(await loadAndCaptureGroupCacheSize({ groupCacheSize: 99 }), 99);
});

test('Geocoder#load(): addresses.groupCacheSize still works as an alias when no top-level option is given', async () => {
  assert.equal(await loadAndCaptureGroupCacheSize({ addresses: { groupCacheSize: 77 } }), 77);
});

test('Geocoder#load(): the top-level groupCacheSize wins when both are given', async () => {
  assert.equal(await loadAndCaptureGroupCacheSize({ groupCacheSize: 99, addresses: { groupCacheSize: 77 } }), 99);
});

test('Geocoder#load(): with neither given, openRangeIndex gets DEFAULT_GROUP_CACHE_SIZE, not the old address-only default of 24', async () => {
  assert.equal(await loadAndCaptureGroupCacheSize({}), DEFAULT_GROUP_CACHE_SIZE);
});

// --- Task 5, "projected group reads" --------------------------------------
//
// A range-mode group read (`readRangeGroup`/`readRangeGroupUncached`,
// consumed by `searchRangeIndex` and the address ladder alike) used to ask
// hyparquet for every column in the file. Overture's names index carries a
// `geometry` point column alongside the contract columns, and nothing here
// ever reads it -- every row group paid to decode and transport bytes this
// client throws away. `CONTRACT_COLUMNS` (types.js) is now the requested
// `columns` projection, intersected against the file's own schema so a
// missing contract column is never requested (hyparquet throws on an
// unknown column name) and a renamed `feature_id` column is requested under
// its real name.

/**
 * A fixture with every contract column this task's two tests care about,
 * PLUS one publisher-only column no contract lists -- stood in as a large
 * per-row string (not a single byte) so a leaked read is unmistakable
 * rather than a coincidentally-cheap value to have decoded by accident.
 * @param {{ idColumn?: string }} [opts] `idColumn` lets the second test
 *   rename the feature-id column the way geoboundaries-catalog's
 *   `shape_id` does.
 */
function buildProjectionFixtureParquet({ idColumn = 'feature_id' } = {}) {
  const columnData = [
    { name: 'name', data: ['Alpha', 'Beta'], type: 'STRING', nullable: false },
    { name: 'name_norm', data: ['alpha', 'beta'], type: 'STRING', nullable: false },
    { name: idColumn, data: ['f1', 'f2'], type: 'STRING', nullable: false },
    // `bbox`/`geometry_ref`: plain JS values, auto-detected as JSON
    // BYTE_ARRAY columns by hyparquet-writer's schema inference -- real
    // structure doesn't matter for this test, only that each is ONE
    // top-level column name the projection must keep.
    { name: 'bbox', data: [[-1, -1, 1, 1], [2, 2, 3, 3]] },
    { name: 'geometry_ref', data: [{ file: 'a.parquet', row_group: 0, row: 0 }, { file: 'a.parquet', row_group: 0, row: 1 }] },
    { name: 'addr_low', data: [100, 200], type: 'INT32', nullable: false },
    { name: 'addr_high', data: [110, 210], type: 'INT32', nullable: false },
    { name: 'addr_parity', data: ['even', 'odd'], type: 'STRING', nullable: false },
    // The publisher extra: not on CONTRACT_COLUMNS, must never be requested.
    { name: 'fat_extra', data: ['x'.repeat(5000), 'y'.repeat(5000)], type: 'STRING', nullable: false },
  ];
  const buffer = parquetWriteBuffer({ columnData, rowGroupSize: 2, createdBy: '@cngeo/geocoder-core test' });
  return new Uint8Array(buffer);
}

test('group reads project contract columns only', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildProjectionFixtureParquet();
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  const handle = await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, { byteLength: bytes.byteLength });
  const rows = await readRangeGroup(handle, 0);

  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'fat_extra'), false, 'a publisher-only column must never be decoded into a range-group row');
  }
  assert.equal(rows[0].name, 'Alpha');
  assert.ok(rows[0].bbox, 'bbox must survive projection');
  assert.ok(rows[0].geometry_ref, 'geometry_ref must survive projection');
  assert.equal(rows[0].addr_low, 100);
  assert.equal(rows[0].addr_high, 110);
  assert.equal(rows[0].addr_parity, 'even');
});

// --- geocoder.js wiring: manifest range_encoding.columns -> openRangeIndex
//
// The two tests above exercise `openRangeIndex`/`readRangeGroup` directly;
// these cover the other half, that `Geocoder#load()` actually reaches into
// `this._rangeEncoding` (already resolved by `_resolveAddressMetadata`,
// earlier in `_doLoad`) and forwards its declared column renames, using the
// same `__deps` seam as `loadAndCaptureByteLength`/`loadAndCaptureGroupCacheSize`
// above.

async function loadAndCaptureRangeEncodingColumns(manifestExtra) {
  const seenOptions = [];
  const manifest = { ...rangeManifest(0), ...manifestExtra };
  const deps = {
    loadManifest: async () => manifest,
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seenOptions.push(options);
      return { groups: [], rows: 0 };
    },
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  await geocoder.load();
  return seenOptions[0].rangeEncodingColumns;
}

test('Geocoder#load(): no declared range_encoding reaches openRangeIndex as an empty rangeEncodingColumns', async () => {
  assert.deepEqual(await loadAndCaptureRangeEncodingColumns({}), []);
});

test('Geocoder#load(): a declared range_encoding.columns renaming reaches openRangeIndex as rangeEncodingColumns', async () => {
  const columns = await loadAndCaptureRangeEncodingColumns({
    range_encoding: { pattern: 'low-high-prefix', columns: { low: 'house_low', high: 'house_high', parity: 'parity_flag' } },
  });
  assert.deepEqual(columns.sort(), ['house_high', 'house_low', 'parity_flag']);
});

test('projection keeps renamed feature_id column', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildProjectionFixtureParquet({ idColumn: 'shape_id' });
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  const handle = await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, {
    byteLength: bytes.byteLength,
    featureIdColumn: 'shape_id',
  });
  const rows = await readRangeGroup(handle, 0);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].feature_id, 'f1', 'the renamed id column must be requested under its real schema name, then projected onto feature_id as today');
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'shape_id'), false, 'projectRow already renames shape_id away -- unchanged by this task');
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'fat_extra'), false, 'a publisher-only column must never be decoded, even alongside a renamed id column');
});

// --- Review fix, Important 1 --------------------------------------------
//
// The two tests above never pass `rangeEncodingColumns`: their address
// columns (`addr_low`/`addr_high`/`addr_parity`) are already on
// `CONTRACT_COLUMNS`, so the union half of `rangeProjectionColumns` was
// never actually exercised end to end. This drives a genuinely
// NON-contract column name (`house_low`, the way a catalog's
// `gazetteer:range_encoding.columns` might rename `addr_low`) through a
// real `openRangeIndex` + `readRangeGroup`, and checks it both survives
// (because it's named in `rangeEncodingColumns`) and that an unrelated
// publisher extra still does not.

test('rangeEncodingColumns lets a non-contract renamed column survive projection, while an unrelated publisher extra still drops', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const columnData = [
    { name: 'name', data: ['Alpha', 'Beta'], type: 'STRING', nullable: false },
    { name: 'name_norm', data: ['alpha', 'beta'], type: 'STRING', nullable: false },
    { name: 'feature_id', data: ['f1', 'f2'], type: 'STRING', nullable: false },
    // A catalog's own renamed addr_low column -- NOT on CONTRACT_COLUMNS,
    // must survive only because it's named in rangeEncodingColumns below.
    { name: 'house_low', data: [100, 200], type: 'INT32', nullable: false },
    // An unrelated publisher extra -- must still be dropped even though
    // rangeEncodingColumns is non-empty this time.
    { name: 'fat_extra', data: ['x'.repeat(5000), 'y'.repeat(5000)], type: 'STRING', nullable: false },
  ];
  const bytes = new Uint8Array(parquetWriteBuffer({ columnData, rowGroupSize: 2, createdBy: '@cngeo/geocoder-core test' }));
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  const handle = await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, {
    byteLength: bytes.byteLength,
    rangeEncodingColumns: ['house_low'],
  });
  const rows = await readRangeGroup(handle, 0);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].house_low, 100, 'a renamed range_encoding column not on CONTRACT_COLUMNS must survive projection when named in rangeEncodingColumns');
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'fat_extra'), false, 'an unrelated publisher extra must still be dropped even when rangeEncodingColumns is non-empty');
});

// --- Review fix, Important 2 ---------------------------------------------
//
// hyparquet's `parquetReadObjects({ columns: [] })` means "decode
// nothing", not "no filter" (hyparquet/src/plan.js) -- so an empty
// intersection (a schema sharing NO column with CONTRACT_COLUMNS or
// rangeEncodingColumns) must fall back to an unprojected read, never a
// `columns: []` read. Before this task such a catalog's every
// (oddly-named) real column decoded; this proves that is still true,
// by reading real rows off a real fixture whose schema shares nothing
// with the contract at all.

test('an empty projection intersection falls back to an unprojected read, not hyparquet\'s decode-nothing columns: []', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const columnData = [
    { name: 'widget_a', data: ['A', 'B'], type: 'STRING', nullable: false },
    { name: 'widget_b', data: [1, 2], type: 'INT32', nullable: false },
  ];
  const bytes = new Uint8Array(parquetWriteBuffer({ columnData, rowGroupSize: 2, createdBy: '@cngeo/geocoder-core test' }));
  const log = [];
  const fetchImpl = rangeFetch(bytes, log);

  const handle = await openRangeIndex('https://example.test/index.parquet', fetchImpl, 65_536, { byteLength: bytes.byteLength });
  assert.equal(handle.columns, undefined, 'an empty intersection must store undefined on the handle, never a truthy empty array');

  const rows = await readRangeGroup(handle, 0);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].widget_a, 'A', 'the unprojected fallback must decode every real column, not hyparquet\'s "decode nothing" for columns: []');
  assert.equal(rows[0].widget_b, 1);
});

// --- Task 9: plan the range index from a declared `cng-pqidx/1.0` sidecar --
//
// `openRangeIndex` has always learnt its row-group layout by reading the
// parquet's own footer: one range GET of `initialFetchSize` bytes (and, by
// itself, a HEAD for the length -- task 3 retired that one). A published
// PLANNING SIDECAR (`cng-pqidx/1.0`, spec-draft/parquet-sidecar.md) carries
// exactly the facts that footer read is for -- per-row-group row counts and
// per-column statistics -- in one small JSON document, discovered off the
// manifest by task 8 (`manifest.index.planning_index`).
//
// These exercise the REAL hyparquet and the REAL `@cngeo/spec` pqidx reader
// against a real parquet fixture and a sidecar GENERATED FROM ITS OWN
// FOOTER (`indexFromMetadata`), served by a fake fetch with real
// Range/HEAD/Content-Range semantics -- so "the sidecar plans the same
// groups the footer does" is a measured equality, not a restated
// assumption.

const SIDECAR_URL = 'https://example.test/index.pqidx.json';
const PARQUET_URL = 'https://example.test/index.parquet';

/** The footer-derived `cng-pqidx/1.0` document for `bytes`, with `name_norm` statistics. */
async function buildSidecar(bytes, overrides = {}) {
  const metadata = await hyparquet.parquetMetadataAsync(
    { byteLength: bytes.byteLength, slice: async (start, end) => bytes.slice(start, end).buffer },
    { geoparquet: false },
  );
  const index = indexFromMetadata(metadata, {
    file: { href: PARQUET_URL, byteLength: bytes.byteLength },
    stats: ['name_norm'],
    generator: '@cngeo/geocoder-core test',
  });
  return { ...index, ...overrides };
}

/**
 * A `fetch` serving the parquet `bytes` (Range/HEAD, like object storage)
 * AND one JSON document at `SIDECAR_URL`, logging `{ url, method, range }`
 * per request. `options.sidecarStatus`/`options.sidecarBody` override what
 * the sidecar URL answers; `options.totalOverride` makes every 206 report a
 * DIFFERENT total byte length than the file really has -- a republished
 * file, which is what the staleness check exists to catch.
 */
function sidecarFetch(bytes, sidecarDoc, log, options = {}) {
  const inner = rangeFetch(bytes, []);
  return async function fakeFetch(url, init = {}) {
    const method = init.method ?? 'GET';
    const range = init.headers?.get?.('Range') ?? null;
    log.push({ url: String(url), method, range });
    if (String(url) === SIDECAR_URL) {
      const status = options.sidecarStatus ?? 200;
      if (status !== 200) return new Response(null, { status });
      const body = options.sidecarBody ?? JSON.stringify(sidecarDoc);
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const res = await inner(url, init);
    if (res.status === 206 && options.totalOverride !== undefined) {
      const cr = res.headers.get('content-range');
      const head = /^bytes (\d+)-(\d+)\//.exec(cr);
      return new Response(await res.arrayBuffer(), {
        status: 206,
        headers: { 'content-range': `bytes ${head[1]}-${head[2]}/${options.totalOverride}` },
      });
    }
    return res;
  };
}

test('openRangeIndex plans from a declared sidecar: no HEAD, no footer read, and the SAME groups the footer gives', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const sidecar = await buildSidecar(bytes);

  // The control: what the footer path itself plans.
  const footerHandle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });

  const log = [];
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, sidecar, log), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });

  assert.equal(handle.planningSource, 'sidecar');
  assert.deepEqual(handle.warnings, [], 'a usable sidecar must raise no warning at all');
  assert.deepEqual(log.map((r) => r.url), [SIDECAR_URL], 'planning must cost exactly one request: the sidecar itself');
  assert.equal(log.some((r) => r.method === 'HEAD'), false);

  assert.deepEqual(handle.groups, footerHandle.groups, 'sidecar-planned groups must equal footer-planned groups exactly');
  assert.equal(handle.rows, footerHandle.rows);
  assert.deepEqual(handle.columns, footerHandle.columns);

  // And the rows a query answers with are identical, through a real read.
  const viaSidecar = await searchRangeIndex(handle, 'san');
  const viaFooter = await searchRangeIndex(footerHandle, 'san');
  assert.ok(viaSidecar.length > 0);
  assert.deepEqual(viaSidecar, viaFooter, 'searchRangeIndex must answer identically whichever way the plan was built');
});

test('review finding I2 / deferred #15: a sidecar describing a DIFFERENT file is refused, not planned from', async () => {
  // Rule 1 ("identical answers, or no sidecar") has one hole the coverage
  // and statistics checks cannot see: a `cng:indexes` bound to the wrong
  // asset, or a hand-written `planning_index.url` pointing at another
  // file's index. Such a document parses, covers its own file's columns and
  // carries real statistics -- it just names row groups at another file's
  // offsets. `file.href` is the cheap exact test; the byte-length staleness
  // check would only catch it when the sizes happen to differ.
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const footerHandle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });
  const sidecar = await buildSidecar(bytes, { file: { href: 'https://example.test/some-other.parquet', byte_length: bytes.byteLength } });

  const log = [];
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, sidecar, log), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });

  assert.equal(handle.planningSource, 'footer');
  assert.deepEqual(handle.groups, footerHandle.groups, 'the fallback must be a real, working footer plan');
  assert.equal(handle.warnings.length, 1);
  assert.equal(handle.warnings[0].code, 'PLANNING_INDEX_FAILED');
  assert.equal(handle.warnings[0].reason, 'invalid');
  assert.match(handle.warnings[0].message, /different file/);
});

test('review finding I2 / deferred #15: a RELATIVE file.href beside the sidecar is accepted', async () => {
  // `file.href` is resolved against the SIDECAR's URL, which is what the
  // generator writes for a local input (`basename(input)`).
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const sidecar = await buildSidecar(bytes, { file: { href: 'index.parquet', byte_length: bytes.byteLength } });

  const log = [];
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, sidecar, log), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });
  assert.equal(handle.planningSource, 'sidecar');
  assert.deepEqual(handle.warnings, []);
});

test('openRangeIndex falls back to the footer when the sidecar 404s, and says so on the handle', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const footerHandle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });

  const log = [];
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, null, log, { sidecarStatus: 404 }), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });

  assert.equal(handle.planningSource, 'footer');
  assert.deepEqual(handle.groups, footerHandle.groups, 'the fallback must be a real, working footer plan');
  assert.equal(handle.warnings.length, 1);
  assert.equal(handle.warnings[0].code, 'PLANNING_INDEX_FAILED');
  assert.equal(handle.warnings[0].reason, 'fetch-failed');
  assert.equal(handle.warnings[0].url, SIDECAR_URL);
  assert.ok(log.some((r) => r.url === PARQUET_URL && r.range), 'the footer range read must actually have happened');
});

test('openRangeIndex falls back to the footer when the sidecar URL serves HTML', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, null, [], { sidecarBody: '<!DOCTYPE html><html><body>404</body></html>' }), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });

  assert.equal(handle.planningSource, 'footer');
  assert.equal(handle.warnings[0].code, 'PLANNING_INDEX_FAILED');
  assert.equal(handle.warnings[0].reason, 'invalid', 'a body that is not the document it claims to be is invalid, not a fetch failure');
  assert.ok(handle.groups.length > 0);
});

test('openRangeIndex falls back to the footer when the sidecar carries no name_norm statistics', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  // A sidecar generated with NO `--stats` at all: structurally valid, and
  // useless for the one thing the range path plans by.
  const metadata = await hyparquet.parquetMetadataAsync(
    { byteLength: bytes.byteLength, slice: async (start, end) => bytes.slice(start, end).buffer },
    { geoparquet: false },
  );
  const sidecar = indexFromMetadata(metadata, { file: { href: PARQUET_URL, byteLength: bytes.byteLength }, stats: [] });
  assert.deepEqual(sidecar.coverage.statistics, [], 'fixture precondition: no statistics at all');

  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, sidecar, []), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });

  assert.equal(handle.planningSource, 'footer');
  assert.equal(handle.warnings[0].code, 'PLANNING_INDEX_FAILED');
  assert.equal(handle.warnings[0].reason, 'statistics');
  assert.ok(handle.groups.length > 0);
});

test('openRangeIndex: a group read against a file whose size no longer matches the sidecar fires onStale exactly once and refuses to decode', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const sidecar = await buildSidecar(bytes);
  const stale = [];

  const handle = await openRangeIndex(
    PARQUET_URL,
    sidecarFetch(bytes, sidecar, [], { totalOverride: bytes.byteLength + 4096 }),
    65_536,
    { byteLength: bytes.byteLength, sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' }, onStale: (detail) => stale.push(detail) },
  );
  assert.equal(handle.planningSource, 'sidecar', 'planning itself costs no range read, so nothing can look stale yet');

  // 's' spans every one of the fixture's four row groups: several reads
  // see the mismatch concurrently, and `onStale` must still fire once.
  await assert.rejects(searchRangeIndex(handle, 's'), (err) => err.context?.reason === 'index-stale');
  assert.equal(stale.length, 1, 'onStale fires ONCE per handle however many concurrent reads saw the mismatch');
  assert.equal(stale[0].indexUrl, SIDECAR_URL);
});

// --- Task 9, the Geocoder half: declaration in, warnings out ---------------
//
// (There is no `geocoder.test.js` in this package -- the brief named one --
// so these live here, beside the `openRangeIndex` fixtures they are about
// and alongside the other `Geocoder#load()` tests already in this file.)

function sidecarManifest(planningIndex, size = 4_000_000) {
  const manifest = rangeManifest(size);
  if (planningIndex) manifest.index.planning_index = planningIndex;
  return manifest;
}

test('Geocoder#load(): a manifest-declared planning_index reaches openRangeIndex as options.sidecar', async () => {
  const seen = [];
  const deps = {
    loadManifest: async () => sidecarManifest({ url: SIDECAR_URL, spec: 'cng-pqidx/1.0' }),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seen.push(options);
      return { groups: [], rows: 0, planningSource: 'sidecar' };
    },
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  const info = await geocoder.load();
  assert.deepEqual(seen[0].sidecar, { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' });
  assert.equal(typeof seen[0].onStale, 'function', 'the geocoder must hand down a staleness handler, or staleness is undetectable');
  assert.equal(info.planningSource, 'sidecar', 'IndexInfo must say how the plan was built');
});

test('Geocoder#load(): no declared planning_index means no sidecar option at all (unchanged behavior)', async () => {
  const seen = [];
  const deps = {
    loadManifest: async () => sidecarManifest(null),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seen.push(options);
      return { groups: [], rows: 0, planningSource: 'footer' };
    },
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  const info = await geocoder.load();
  assert.equal(seen[0].sidecar, undefined);
  assert.equal(info.planningSource, 'footer');
});

test('Geocoder#load(): a handle\'s PLANNING_INDEX_FAILED warning is emitted as a warning event, like PROMINENT_INDEX_FAILED', async () => {
  const warnings = [];
  const deps = {
    loadManifest: async () => sidecarManifest({ url: SIDECAR_URL, spec: 'cng-pqidx/1.0' }),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async () => ({
      groups: [],
      rows: 0,
      planningSource: 'footer',
      warnings: [{ code: 'PLANNING_INDEX_FAILED', reason: 'fetch-failed', message: 'HTTP 404', url: SIDECAR_URL }],
    }),
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  geocoder.on('warning', (w) => warnings.push(w));
  await geocoder.load();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'PLANNING_INDEX_FAILED');
  assert.equal(warnings[0].reason, 'fetch-failed');
});

test('review finding I2: a planning sidecar refused at DISCOVERY is surfaced as a warning, not silence', async () => {
  // `attachPlanningIndex` records a binding it cannot vouch for as
  // `index.planning_index_ignored` -- and until this fix nothing read it,
  // so a publisher who bound an `index`-role asset by `cng:indexes` and
  // mistyped `cng:index_spec` got no warning, no info field, and a
  // `planningSource: 'footer'` indistinguishable from "declared nothing".
  const warnings = [];
  const manifest = sidecarManifest(null);
  manifest.index.planning_index_ignored = { url: SIDECAR_URL, reason: 'unsupported cng:index_spec "cng-pqidx/2.0"' };
  const deps = {
    loadManifest: async () => manifest,
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async () => ({ groups: [], rows: 0, planningSource: 'footer' }),
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  geocoder.on('warning', (w) => warnings.push(w));
  const info = await geocoder.load();
  assert.equal(info.planningSource, 'footer');
  assert.equal(warnings.length, 1, 'a declared-but-refused planning sidecar was silent');
  assert.equal(warnings[0].code, 'PLANNING_INDEX_FAILED');
  assert.equal(warnings[0].reason, 'spec');
  assert.equal(warnings[0].url, SIDECAR_URL);
  assert.match(warnings[0].message, /cng-pqidx\/2\.0/);
});

test('review finding I2: no declaration at all stays silent -- absence is not a refusal', async () => {
  const warnings = [];
  const deps = {
    loadManifest: async () => sidecarManifest(null),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async () => ({ groups: [], rows: 0, planningSource: 'footer' }),
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  geocoder.on('warning', (w) => warnings.push(w));
  await geocoder.load();
  assert.deepEqual(warnings, []);
});

test('Geocoder: a stale sidecar re-plans from the footer ONCE, answers the query, and emits PLANNING_INDEX_STALE', async () => {
  // The DETECTION of staleness is measured against real bytes by the
  // `onStale` test above; what this one is about is what the Geocoder does
  // with it -- re-plan, retry the query that was in flight, emit once, and
  // never loop. So the read is faked (a handle whose `file` is a marker the
  // fake hyparquet reads) and the rows are plain objects, which is what lets
  // them carry the `bbox` struct ranking requires.
  const ROWS = [
    { name: 'San Diego', name_norm: 'san diego', level: 4, country: 'USA', feature_id: 'f3', source: 'test-source', bbox: { xmin: 0, ymin: 0, xmax: 1, ymax: 1 } },
  ];
  const opens = [];
  const warnings = [];
  let onStale;

  setHyparquetModules({
    hyparquet: {
      ...hyparquet,
      parquetReadObjects: async (args) => {
        if (args.file?.stale) {
          // Exactly what `staleCheckedFetch` does: signal, then fail before
          // anything is decoded at the wrong offsets.
          onStale({ url: PARQUET_URL, indexUrl: SIDECAR_URL, reason: 'index-stale', staleReason: 'byte-length' });
          throw new Error('stale plan: refused to decode');
        }
        return ROWS;
      },
    },
    compressors,
  });

  const handleFor = (stale, planningSource) => ({
    strategy: 'range',
    url: PARQUET_URL,
    file: { stale },
    metadata: { row_groups: [] },
    groups: [{ rowStart: 0, rowEnd: 1, min: 'sa', max: 'sz' }],
    rows: 1,
    featureIdColumn: 'feature_id',
    groupCache: createGroupCache(),
    planningSource,
    warnings: [],
  });

  const deps = {
    loadManifest: async () => sidecarManifest({ url: SIDECAR_URL, spec: 'cng-pqidx/1.0' }),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      opens.push(options);
      if (options.onStale) onStale = options.onStale;
      return handleFor(opens.length === 1, opens.length === 1 ? 'sidecar' : 'footer');
    },
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  geocoder.on('warning', (w) => warnings.push(w));
  await geocoder.load();
  assert.equal(opens.length, 1);
  assert.equal(geocoder.info.planningSource, 'sidecar');

  const results = await geocoder.search('san');
  assert.ok(results.length > 0, 'the query must be answered, through the re-planned footer handle');

  assert.equal(opens.length, 2, 'exactly one re-plan');
  assert.equal(opens[1].sidecar, undefined, 'the re-plan must NOT carry the sidecar again, or staleness could loop');
  assert.equal(opens[1].onStale, undefined, 'nor a staleness handler: a footer plan cannot go stale the same way');
  assert.equal(warnings.filter((w) => w.code === 'PLANNING_INDEX_STALE').length, 1);
  assert.equal(geocoder.info.planningSource, 'footer', 'IndexInfo must follow the handle that is actually in use');

  // A second query on the re-planned handle must not re-plan again.
  await geocoder.search('san');
  assert.equal(opens.length, 2);
  assert.equal(warnings.filter((w) => w.code === 'PLANNING_INDEX_STALE').length, 1);
});

// --- Task 10b fix: a legacy manifest's planning_index.url must be
// resolved at load time, same as the STAC path already does -----------------
//
// `loadManifest`'s legacy branch (`cnmw-index/1.0` | `cng-index/1.0`) used
// to return the fetched document completely verbatim -- so a RELATIVE
// `index.planning_index.url` reached `openRangeIndex` as `options.sidecar`
// unresolved, and `planFromSidecar` (this file, above) fetched it against
// the WRONG base: silently never the file it meant, footer fallback, no
// error ever surfaced. The STAC path never had this gap
// (`normalizeStacGazetteerCollection`'s `attachPlanningIndex` resolves at
// manifest-load time, task 8); index-loader.js's `resolveLegacyPlanningIndexUrls`
// now does the same for the legacy branch.
//
// Unlike every other `Geocoder#load()` test in this file, `loadManifest`
// is deliberately left OFF `deps` here -- the real one (`Geocoder`'s own
// default) must run, against a faked `fetch`, so this actually exercises
// the resolution fix rather than assuming a manifest that was already
// resolved by the test fixture itself.

test("Geocoder#load(): a legacy manifest's relative index.planning_index.url reaches openRangeIndex already resolved", async () => {
  const manifestUrl = 'https://example.test/catalog/index.json';
  const legacyManifest = {
    spec: 'cnmw-index/1.0',
    source: 'test-source',
    index_version: 'v1',
    catalog_version: 'cv1',
    rows: 0,
    levels: [4],
    index: {
      url: './index.parquet',
      size: 4_000_000,
      planning_index: { url: './index.pqidx.json', spec: 'cng-pqidx/1.0' },
    },
    boundaries: [],
    attribution: [],
  };
  const fakeManifestFetch = async (url) => {
    if (url === manifestUrl) return { ok: true, json: async () => legacyManifest };
    throw new Error(`unexpected fetch in this test: ${url}`);
  };
  const seen = [];
  const deps = {
    // `loadManifest` is NOT overridden: the real implementation must run.
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      seen.push(options);
      return { groups: [], rows: 0 };
    },
  };
  const geocoder = new Geocoder({ indexUrl: manifestUrl, fetch: fakeManifestFetch, loadStrategy: 'range', __deps: deps });
  await geocoder.load();
  assert.deepEqual(seen[0].sidecar, { url: 'https://example.test/catalog/index.pqidx.json', spec: 'cng-pqidx/1.0' });
});

// --- Task 9, fix round 1: the three review findings --------------------------

/**
 * A fixture whose rows carry everything `_rankAndFilter` needs -- `bbox`
 * above all, which is read unconditionally (`row.bbox.xmin`), so a fixture
 * without it cannot reach `search()` at all. `count` sizes the file, which
 * is how a "republished, and now bigger" file is made.
 */
function buildRankableParquet(count) {
  const names = Array.from({ length: count }, (_, i) => `San Place ${String(i).padStart(3, '0')}`);
  const bbox = { xmin: 0, ymin: 0, xmax: 1, ymax: 1 };
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'name', data: names, type: 'STRING', nullable: false },
      { name: 'name_norm', data: names.map((n) => n.toLowerCase()), type: 'STRING', nullable: false },
      { name: 'level', data: names.map(() => 4), type: 'INT32', nullable: false },
      { name: 'country', data: names.map(() => 'USA'), type: 'STRING', nullable: false },
      { name: 'feature_id', data: names.map((_, i) => `f${i}`), type: 'STRING', nullable: false },
      { name: 'bbox', data: names.map(() => bbox) },
    ],
    rowGroupSize: 2,
    createdBy: '@cngeo/geocoder-core test',
  });
  return new Uint8Array(buffer);
}

test('Geocoder: the footer re-plan reads the file as it is NOW, not at the byte length the sidecar and manifest both got wrong', async () => {
  // Review finding, Critical 1. The whole point of the staleness path is a
  // catalog republishing its names index under a live reader -- and a
  // republished index is a DIFFERENT SIZE, which is the very thing the check
  // fires on. Re-planning with `manifest.index.size` (the size the sidecar
  // also declared, and the one now known to be wrong) sends hyparquet
  // looking for the footer at the old tail offset, where it throws
  // `parquet file invalid (footer != PAR1)`; the re-plan then resolves null
  // and `search()` answers "no results" for a query that has an answer.
  //
  // Real hyparquet, real footer, real bytes on both sides: the sidecar (and
  // the manifest) describe an 8-row file, and the fetch serves the 40-row
  // file that replaced it.
  setHyparquetModules({ hyparquet, compressors });
  const oldBytes = buildRankableParquet(8);
  const newBytes = buildRankableParquet(40);
  assert.notEqual(oldBytes.byteLength, newBytes.byteLength, 'fixture precondition: the republished file is a different size');
  const sidecar = await buildSidecar(oldBytes);
  assert.equal(sidecar.file.byte_length, oldBytes.byteLength);

  const warnings = [];
  const deps = {
    // `index.size` is the STALE declaration too -- both published facts about
    // this file's length are wrong, which is exactly the real case.
    loadManifest: async () => sidecarManifest({ url: SIDECAR_URL, spec: 'cng-pqidx/1.0' }, oldBytes.byteLength),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex,
    _fetchFor: null,
  };
  const geocoder = new Geocoder({
    indexUrl: 'https://example.test/index.json',
    loadStrategy: 'range',
    fetch: sidecarFetch(newBytes, sidecar, []),
    __deps: deps,
  });
  geocoder.on('warning', (w) => warnings.push(w));
  geocoder.on('error', (err) => warnings.push({ code: 'ERROR', err }));
  await geocoder.load();
  assert.equal(geocoder.info.planningSource, 'sidecar');

  const results = await geocoder.search('san place 00');
  assert.ok(results.length > 0, 'the re-planned footer handle must actually read the republished file, not fail on a stale byte length');
  assert.equal(warnings.filter((w) => w.code === 'PLANNING_INDEX_STALE').length, 1);
  assert.equal(warnings.filter((w) => w.code === 'ERROR').length, 0, 'a working re-plan emits no error event');
  assert.equal(geocoder.info.planningSource, 'footer');
});

/** A fake read whose handles are told apart by `file.stale`, with a release-on-demand re-plan. */
function stalenessHarness() {
  const ROWS = [
    { name: 'San Diego', name_norm: 'san diego', level: 4, country: 'USA', feature_id: 'f3', source: 'test-source', bbox: { xmin: 0, ymin: 0, xmax: 1, ymax: 1 } },
  ];
  const state = { opens: [], onStale: null, staleReads: 0, releaseReplan: null };
  setHyparquetModules({
    hyparquet: {
      ...hyparquet,
      parquetReadObjects: async (args) => {
        if (!args.file?.stale) return ROWS;
        state.staleReads += 1;
        state.onStale({ url: PARQUET_URL, indexUrl: SIDECAR_URL, reason: 'index-stale', staleReason: 'byte-length', actualBytes: 5077 });
        const err = new Error('stale plan: refused to decode');
        err.context = { reason: 'index-stale' };
        throw err;
      },
    },
    compressors,
  });
  const handleFor = (stale, planningSource) => ({
    strategy: 'range',
    url: PARQUET_URL,
    file: { stale },
    metadata: { row_groups: [] },
    groups: [{ rowStart: 0, rowEnd: 1, min: 'sa', max: 'sz' }],
    rows: 1,
    featureIdColumn: 'feature_id',
    groupCache: createGroupCache(),
    planningSource,
    warnings: [],
  });
  state.deps = {
    loadManifest: async () => sidecarManifest({ url: SIDECAR_URL, spec: 'cng-pqidx/1.0' }),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async (url, fetchImpl, footerBytes, options) => {
      state.opens.push(options);
      if (options.onStale) {
        state.onStale = options.onStale;
        return handleFor(true, 'sidecar');
      }
      // The re-plan: held open until the test releases it, so a query can be
      // started inside the window it is pending for.
      if (state.holdReplan) await new Promise((resolve) => { state.releaseReplan = resolve; });
      return handleFor(false, 'footer');
    },
  };
  return state;
}

test('Geocoder: a query starting DURING the footer re-plan is retried too, not rejected', async () => {
  // Review finding, Important 2. `this._range` is swapped only in the
  // re-plan's `.then`, so a keystroke landing in that window reads the
  // still-stale handle and fails with the same `'index-stale'` reason -- but
  // `_replanCount` has not moved during ITS call, so a gate reading only the
  // count rethrows. A user typing at four keystrokes a second through a
  // 300-800 ms re-plan saw keystrokes 2-4 reject, mid-recovery.
  const h = stalenessHarness();
  h.holdReplan = true;
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: h.deps });
  await geocoder.load();

  // Keystroke 1 finds the staleness and starts the (held) re-plan.
  const first = geocoder.search('san');
  while (h.releaseReplan === null) await new Promise((r) => setTimeout(r, 1));
  assert.equal(h.opens.length, 2, 'the re-plan is in flight');

  // Keystroke 2, inside the window: `this._range` is still the stale handle.
  const second = geocoder.search('san');
  await new Promise((r) => setTimeout(r, 1));
  h.releaseReplan();

  assert.ok((await second).length > 0, 'a query that starts during the re-plan must be answered, not rejected');
  assert.deepEqual(await first, [], 'and the superseded one resolves empty, as always');
  assert.equal(h.opens.length, 2, 'still exactly one re-plan');
});

test('Geocoder#search(): a superseded range-mode search whose read FAILS still resolves [], never rejects', async () => {
  // Review finding, Important 3. Making `_searchRangeRowsFirstWave` reject
  // (so a stale plan can be retried at all) also made an ordinary read
  // failure reject `search()` where it used to hang -- which collides with
  // the documented "a superseded search resolves to [], never rejects"
  // (AGENTS.md recipe 1, this package's README). `search()` checked the
  // generation only AFTER awaiting `_runSearch`.
  const ROWS = [
    { name: 'San Diego', name_norm: 'san diego', level: 4, country: 'USA', feature_id: 'f3', source: 'test-source', bbox: { xmin: 0, ymin: 0, xmax: 1, ymax: 1 } },
  ];
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  let failFirst;
  setHyparquetModules({
    hyparquet: {
      ...hyparquet,
      // Keyed by row group, not by call order: the two queries below
      // deliberately land in DIFFERENT groups, because `handle.groupCache`
      // is shared and two searches of the same group would share one read
      // (and so one failure) -- which is correct behaviour, and not what
      // this test is about.
      parquetReadObjects: async (args) => {
        if (args.rowStart !== 0) return ROWS;
        started();
        await new Promise((resolve) => { failFirst = resolve; });
        throw new Error('HTTP 502');          // a plain network failure, nothing to do with staleness
      },
    },
    compressors,
  });
  const deps = {
    loadManifest: async () => sidecarManifest(null),
    loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    openRangeIndex: async () => ({
      strategy: 'range',
      url: PARQUET_URL,
      file: {},
      metadata: { row_groups: [] },
      groups: [
        { rowStart: 0, rowEnd: 1, min: 'sal', max: 'sam' },
        { rowStart: 1, rowEnd: 2, min: 'san', max: 'sao' },
      ],
      rows: 2,
      featureIdColumn: 'feature_id',
      groupCache: createGroupCache(),
      planningSource: 'footer',
      warnings: [],
    }),
  };
  const geocoder = new Geocoder({ indexUrl: 'https://example.test/index.json', loadStrategy: 'range', __deps: deps });
  await geocoder.load();

  const superseded = geocoder.search('sal');  // row group 0: the read that will fail
  await startedPromise;                        // it is inside `_runSearch`, reading
  const winner = geocoder.search('san');       // row group 1, and supersedes it
  failFirst();                                 // ...and only now does its read fail

  assert.deepEqual(await superseded, [], 'a superseded search resolves to [] even when its own read rejected');
  assert.ok((await winner).length > 0);
});

// --- Task 11, "bounded selection in the client" ----------------------------
//
// `searchRangeIndex`'s truncation used to be blind: the first `maxGroups`
// candidate groups, in name order, full stop. `selectCandidateGroups`
// (design doc's resolution 3) is the pure function that now decides both the
// read ORDER and, once truncated, the MEMBERSHIP -- every exact-match group
// first however many there are, then the rest ranked by bound score. It
// touches nothing but `groups`/`candidates` themselves, so these tests build
// synthetic groups rather than a real parquet handle.

/** `n` single-point groups `g000`..`g0(n-1)`, ascending, each a group whose
 *  `[min, max]` is exactly one `name_norm` value -- the simplest fixture
 *  that still lets an "exact match" test mean something. */
function makeGroups(n) {
  return Array.from({ length: n }, (_, i) => {
    const key = `g${String(i).padStart(3, '0')}`;
    return { min: key, max: key };
  });
}

test('selectCandidateGroups: candidates.length <= cap, bounds == null -- the identical set, in name order (the identity-constraint path)', () => {
  const groups = makeGroups(5);
  const candidates = [4, 1, 3]; // deliberately unsorted
  const result = selectCandidateGroups(groups, candidates, { cap: 10, queryNorm: 'g003', bounds: null });
  assert.deepEqual(result, [1, 3, 4], 'untruncated, no bound source: name order, verbatim');
});

// --- Fix round 1, Important #1 ---------------------------------------------
//
// Coordinator ruling: the design doc's resolution 3 text itself ("when
// candidates <= cap, B changes read ORDER only and the final set must be
// identical") is binding over the brief's own paraphrase of it. So an
// untruncated query with a BOUND SOURCE must still reorder the read
// sequence by bound score -- same SET as `candidates`, just not
// necessarily name order -- which is what lets a better-bounded group
// land in `_searchRangeRowsFirstWave`'s first wave sooner even when
// nothing is ever dropped.

test('selectCandidateGroups: candidates.length <= cap, bounds given -- the identical SET, reordered by bound score', () => {
  const groups = makeGroups(5);
  const candidates = [4, 1, 3]; // deliberately unsorted -- see the order-independence test below too
  const bounds = { minLevel: [9, 9, 9, 0, 9] }; // group 3 is the one low-level group among the candidates
  const result = selectCandidateGroups(groups, candidates, { cap: 10, queryNorm: 'zzz', bounds });

  assert.deepEqual(result.slice().sort((a, b) => a - b), [1, 3, 4], 'the SET is untouched: nothing was dropped or added');
  assert.deepEqual(result, [3, 1, 4], 'but the ORDER is bound-score, not name order: group 3 (minLevel 0) reads first');
});

test('selectCandidateGroups: the untruncated+bounds case is independent of the input candidates array order', () => {
  const groups = makeGroups(5);
  const bounds = { minLevel: [9, 9, 9, 0, 9] };
  const orderings = [[1, 3, 4], [4, 1, 3], [3, 4, 1], [4, 3, 1]];
  const results = orderings.map((candidates) => selectCandidateGroups(groups, candidates, { cap: 10, queryNorm: 'zzz', bounds }));
  for (const r of results) assert.deepEqual(r, results[0], 'every permutation of the same candidate set must produce the identical result');
});

test('selectCandidateGroups: truncated, bounds == null -- first `cap` candidates in name order, byte-identical to before this task', () => {
  const groups = makeGroups(30);
  const candidates = Array.from({ length: 30 }, (_, i) => i);
  for (const cap of [1, 5, 24, 29]) {
    assert.deepEqual(
      selectCandidateGroups(groups, candidates, { cap, queryNorm: 'g015', bounds: null }),
      candidates.slice(0, cap),
      `cap=${cap}`,
    );
  }
});

test('selectCandidateGroups: truncated, bounds given -- every exact-match group is kept, however many, even past the cap', () => {
  const groups = makeGroups(30);
  // Groups 14 and 15 both straddle the literal query value -- a duplicate
  // name_norm spanning a row-group boundary, which happens for real on a
  // published catalog whenever a name repeats enough times to cross a
  // group edge. Every other group is a disjoint single point, so only
  // these two can contain 'g014b' exactly.
  groups[14] = { min: 'g014', max: 'g014b' };
  groups[15] = { min: 'g014b', max: 'g015' };
  const candidates = Array.from({ length: 28 }, (_, i) => i); // 0..27, includes 14 and 15
  const bounds = { minLevel: Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0 : 2)) };

  const result = selectCandidateGroups(groups, candidates, { cap: 10, queryNorm: 'g014b', bounds });

  assert.equal(result.length, 10, 'capped at 10 overall');
  assert.ok(result.includes(14) && result.includes(15), 'both exact-match groups survive truncation');
  assert.deepEqual(result.slice(0, 2), [14, 15], 'exact matches are read first, in name order');
});

// --- Fix round 1, Important #2 ---------------------------------------------
//
// Review's own sharpest edge case, explicitly called out as untested: a
// cap SMALLER than the exact-match count alone. Rule (b) must return every
// exact match regardless -- the result can legitimately be LONGER than
// `cap`, and the caller (`searchRangeIndex`, via `options.order`) must
// still report `truncated` correctly against it (covered separately,
// below, by the `searchRangeIndex` tests).

test('selectCandidateGroups: the exact-match set ALONE exceeding cap returns every exact match, nothing more', () => {
  const groups = makeGroups(5);
  groups[1] = { min: 'g001', max: 'g001b' };
  groups[2] = { min: 'g001b', max: 'g002' }; // both straddle 'g001b', same device as the test above
  const candidates = [0, 1, 2, 3, 4];
  const bounds = { minLevel: [0, 9, 9, 0, 0] }; // even the non-exact candidates would score better than the exact ones here

  const result = selectCandidateGroups(groups, candidates, { cap: 1, queryNorm: 'g001b', bounds });

  assert.deepEqual(result, [1, 2], 'both exact matches, and ONLY them -- length 2 over a cap of 1');
});

test('selectCandidateGroups: fill order prefers lower minLevel', () => {
  const groups = makeGroups(10);
  const candidates = Array.from({ length: 10 }, (_, i) => i);
  // No exact match for this query (it falls strictly between every
  // single-point group), so every candidate is filled purely by bound score.
  const minLevel = [2, 2, 2, 0, 2, 2, 0, 2, 2, 0]; // groups 3, 6, 9 are the low-level ones
  const result = selectCandidateGroups(groups, candidates, { cap: 5, queryNorm: 'zzz', bounds: { minLevel } });

  assert.deepEqual(result.slice(0, 3), [3, 6, 9], 'the three minLevel=0 groups come first, in name order among themselves');
  assert.equal(result.length, 5);
  // The remaining 2 slots are filled from the minLevel=2 groups, by name
  // order (no population or viewport bound given to break the tie further).
  assert.deepEqual(result.slice(3), [0, 1]);
});

test('selectCandidateGroups: fill order prefers a maxPopulation >= POPULATION_THRESHOLD over a known lower one', () => {
  const groups = makeGroups(4);
  const candidates = [0, 1, 2, 3];
  const maxPopulation = [50_000, POPULATION_THRESHOLD, POPULATION_THRESHOLD * 5, 1_000];
  const result = selectCandidateGroups(groups, candidates, { cap: 2, queryNorm: 'zzz', bounds: { maxPopulation } });
  // Groups 1 and 2 both clear the threshold; 0 and 3 do not. Ties within
  // each side break by name order.
  assert.deepEqual(result, [1, 2]);
});

test('selectCandidateGroups: fill order prefers viewport-overlapping groups, only when a viewport is given', () => {
  const groups = makeGroups(3);
  const candidates = [0, 1, 2];
  const bbox = [
    [-170, -10, -160, 10], // group 0: far away
    [0, 0, 10, 10],        // group 1: overlaps the viewport below
    [100, 80, 110, 85],    // group 2: far away
  ];
  const viewport = [-5, -5, 5, 5];

  const withViewport = selectCandidateGroups(groups, candidates, { cap: 2, queryNorm: 'zzz', bounds: { bbox }, viewport });
  assert.deepEqual(withViewport, [1, 0], 'the overlapping group is preferred; the tie between the two non-overlapping ones breaks by name order');

  const withoutViewport = selectCandidateGroups(groups, candidates, { cap: 2, queryNorm: 'zzz', bounds: { bbox } });
  assert.deepEqual(withoutViewport, [0, 1], 'with no viewport passed, the bbox tier is skipped entirely -- name order decides');
});

test('selectCandidateGroups: an unknown bound is never starved -- it is skipped, not treated as the worst value', () => {
  const groups = makeGroups(3);
  const candidates = [0, 1, 2];
  // Group 0's minLevel is unknown; group 1's is a high (bad) 5; group 2's is
  // a low (good) 0. A naive "unknown sorts last" rule would rank this
  // 2, 1, 0 and drop group 0 entirely once capped at 2. The actual rule
  // (unknown skips this tier, deferring to name order) instead ranks group
  // 0 FIRST, ahead of even the known-good group 2.
  const minLevel = [null, 5, 0];
  const result = selectCandidateGroups(groups, candidates, { cap: 2, queryNorm: 'zzz', bounds: { minLevel } });
  assert.deepEqual(result, [0, 2], 'the unknown-bound group (0) is kept, and even ranks ahead of the known-good one (2)');
});

// --- Fix round 1, Critical #1 -----------------------------------------------
//
// The review's own reproduction: A (known, bad=2), B (unknown), C (known,
// good=0), in that name order. The shipped (buggy) pairwise comparator
// returned [A, B] for cap=2 -- dropping C, the single BEST-bounded
// candidate, while keeping A, the single WORST. It also returned three
// different answers for three permutations of the same candidate set,
// because an inconsistent comparator's result under `Array.sort` is
// engine- and order-dependent. Both are pinned here against the fix.

test('selectCandidateGroups: CRITICAL FIX -- a known-bad/unknown/known-good pattern no longer drops the best-bounded group', () => {
  const groups = makeGroups(3); // A=0, B=1, C=2, in name order
  const candidates = [0, 1, 2];
  const minLevel = [2, null, 0]; // A bad, B unknown, C good
  const result = selectCandidateGroups(groups, candidates, { cap: 2, queryNorm: 'zzz', bounds: { minLevel } });

  assert.ok(result.includes(2), 'C -- the single best-bounded candidate -- must never be dropped in favor of the worst one');
  assert.equal(result.length, 2);
});

test('selectCandidateGroups: CRITICAL FIX -- the same candidate set produces the same result under every permutation of the input array', () => {
  const groups = makeGroups(3);
  const minLevel = [2, null, 0];
  const orderings = [[0, 1, 2], [1, 0, 2], [1, 2, 0], [2, 1, 0], [2, 0, 1], [0, 2, 1]];
  const results = orderings.map((candidates) => selectCandidateGroups(groups, candidates, { cap: 2, queryNorm: 'zzz', bounds: { minLevel } }));
  for (const r of results) assert.deepEqual(r, results[0], 'a valid ordering relation cannot depend on the caller\'s input array order');
});

test('selectCandidateGroups: candidates === [] returns []', () => {
  assert.deepEqual(selectCandidateGroups(makeGroups(5), [], { cap: 2, bounds: { minLevel: [0, 0, 0, 0, 0] } }), []);
});

// --- Task 11: `searchRangeIndex`'s `options.order` ---------------------

test("searchRangeIndex: with no options.order, truncation keeps the first maxGroups candidates in name order (today's behavior, unchanged)", async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const handle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });

  const rows = await searchRangeIndex(handle, 'sa', { maxGroups: 2 });
  assert.deepEqual(
    rows.map((r) => r.name).sort(),
    ['Sacramento', 'Salem', 'San Antonio', 'San Diego'],
    'only the first 2 (of 4) candidate groups, in name order, are ever read',
  );
  assert.equal(rows.truncated, true);
});

test('searchRangeIndex: options.order overrides membership and truncation, independent of maxGroups', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const handle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });

  // The caller (selectCandidateGroups, in real use) already decided to read
  // groups 2 and 0 -- and only those two -- even though maxGroups below
  // would otherwise allow 3.
  const rows = await searchRangeIndex(handle, 'sa', { maxGroups: 3, order: [2, 0] });
  assert.deepEqual(
    rows.map((r) => r.name).sort(),
    ['Sacramento', 'Salem', 'San Francisco', 'Santa Fe'],
  );
  assert.equal(rows.truncated, true, 'order.length (2) < allCandidates.length (4): still truncated, regardless of maxGroups');
});

test('searchRangeIndex: options.order naming every real candidate is NOT truncated, however small maxGroups was', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet();
  const handle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });

  const rows = await searchRangeIndex(handle, 'sa', { maxGroups: 1, order: [3, 2, 1, 0] });
  assert.deepEqual(
    rows.map((r) => r.name).sort(),
    ['Sacramento', 'Salem', 'San Antonio', 'San Diego', 'San Francisco', 'Santa Fe', 'Saratoga'],
  );
  assert.equal(rows.truncated, undefined, 'order names every real candidate group: not truncated, however small maxGroups was');
});

// --- Task 11: `footerLevelBounds` ---------------------------------------

/** `n` rows (single-letter, already ascending `name_norm`) with a `level`
 *  column -- `levels[i]` is row `i`'s level, grouped by `rowGroupSize`. */
function buildLevelFixtureParquet(levels, rowGroupSize = 2) {
  const letters = 'abcdefghijklmnopqrstuvwxyz'.split('').slice(0, levels.length);
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'name', data: letters, type: 'STRING', nullable: false },
      { name: 'name_norm', data: letters, type: 'STRING', nullable: false },
      { name: 'feature_id', data: letters.map((_, i) => `f${i}`), type: 'STRING', nullable: false },
      { name: 'level', data: levels, type: 'INT32', nullable: false },
    ],
    rowGroupSize,
    createdBy: '@cngeo/geocoder-core test',
  });
  return new Uint8Array(buffer);
}

test('footerLevelBounds: reads per-row-group level minimums straight off the footer hyparquet-writer already wrote', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildLevelFixtureParquet([0, 1, 2, 3, 1, 0]); // groups of 2: [0,1] [2,3] [1,0]
  const handle = await openRangeIndex('https://example.test/level.parquet', rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });
  assert.deepEqual(footerLevelBounds(handle), { minLevel: [0, 2, 0] });
});

test('footerLevelBounds: null when the footer has no level column at all', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet(); // no `level` column
  const handle = await openRangeIndex(PARQUET_URL, rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });
  assert.equal(footerLevelBounds(handle), null);
});

test('footerLevelBounds: null for a hand-built handle with no usable metadata, and for a missing handle', () => {
  assert.equal(footerLevelBounds({ metadata: { row_groups: [] }, groups: [{ min: 'a', max: 'b' }] }), null, 'length mismatch: 0 row groups, 1 group');
  assert.equal(footerLevelBounds({ groups: [{ min: 'a', max: 'b' }] }), null, 'no metadata at all');
  assert.equal(footerLevelBounds(undefined), null);
});

// --- Task 12: computed_statistics / geometry wired into footerLevelBounds --

test('footerLevelBounds: maxPopulation comes from handle.computedStatistics.population.max, with no footer counterpart to fall back to', () => {
  const handle = {
    groups: [{ min: 'a', max: 'b' }, { min: 'c', max: 'd' }],
    computedStatistics: { population: { min: [0, 200], max: [50_000, 9_000_000] } },
  };
  assert.deepEqual(footerLevelBounds(handle), { maxPopulation: [50_000, 9_000_000] });
});

test('footerLevelBounds: bbox comes from handle.geometry.bbox, whichever way it was produced', () => {
  const handle = {
    groups: [{ min: 'a', max: 'b' }, { min: 'c', max: 'd' }],
    geometry: { column: 'bbox', bbox: [[-10, -10, 0, 0], null], derived: 'data' },
  };
  assert.deepEqual(footerLevelBounds(handle), { bbox: [[-10, -10, 0, 0], null] });
});

test('footerLevelBounds: computed_statistics.level.min is PREFERRED over the footer\'s own level statistics', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildLevelFixtureParquet([0, 1, 2, 3, 1, 0]); // footer minLevel would be [0, 2, 0]
  const handle = await openRangeIndex('https://example.test/level.parquet', rangeFetch(bytes, []), 65_536, { byteLength: bytes.byteLength });
  // Graft a computed block on as if a sidecar had supplied it -- a
  // narrower unit test than the full openRangeIndex/planFromSidecar
  // round trip below, isolating just the "computed wins" rule.
  handle.computedStatistics = { level: { min: [9, 9, 9], max: [9, 9, 9] } };
  assert.deepEqual(footerLevelBounds(handle), { minLevel: [9, 9, 9] }, 'computed_statistics.level.min must override the footer statistics entirely, not merge with them');
});

test('footerLevelBounds: a computed block whose array length disagrees with the handle\'s groups is ignored, not trusted', () => {
  const handle = {
    groups: [{ min: 'a', max: 'b' }, { min: 'c', max: 'd' }, { min: 'e', max: 'f' }],
    computedStatistics: { level: { min: [0, 1], max: [0, 1] }, population: { min: [0], max: [10] } }, // both length 2, groups.length is 3
  };
  assert.equal(footerLevelBounds(handle), null, 'a length mismatch must never be silently trusted as a real bound');
});

test('footerLevelBounds: all three sources (minLevel, maxPopulation, bbox) combine onto one bounds object', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildLevelFixtureParquet([0, 1, 2, 3, 1, 0]); // groups of 2: [0,1] [2,3] [1,0] -> footer minLevel [0, 2, 0]
  // Built directly (not via `buildSidecar`, which only ever requests
  // `name_norm` statistics) so the sidecar's OWN re-encoded footer
  // statistics include `level` too -- this is what lets `minLevel` below
  // fall through to something real instead of `null`.
  const realMetadata = await hyparquet.parquetMetadataAsync(
    { byteLength: bytes.byteLength, slice: async (start, end) => bytes.slice(start, end).buffer },
    { geoparquet: false },
  );
  const sidecar = {
    ...indexFromMetadata(realMetadata, {
      file: { href: PARQUET_URL, byteLength: bytes.byteLength },
      stats: ['name_norm', 'level'],
      generator: '@cngeo/geocoder-core test',
    }),
    computed_statistics: { population: { min: [0, 100, 200], max: [50, 150, 250] } },
    geometry: { column: 'level', bbox: [[0, 0, 1, 1], [1, 1, 2, 2], [2, 2, 3, 3]], derived: 'data' },
  };

  const log = [];
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, sidecar, log), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });
  assert.equal(handle.planningSource, 'sidecar');

  // The sidecar document's computed_statistics/geometry are carried onto
  // the handle verbatim (the "decide where to carry it" seam this task adds).
  assert.deepEqual(handle.computedStatistics, { population: { min: [0, 100, 200], max: [50, 150, 250] } });
  assert.deepEqual(handle.geometry, { column: 'level', bbox: [[0, 0, 1, 1], [1, 1, 2, 2], [2, 2, 3, 3]], derived: 'data' });

  const bounds = footerLevelBounds(handle);
  // minLevel: no computed_statistics.level was declared, so this falls
  // through to the sidecar-rebuilt metadata's OWN level statistics --
  // identical to the plain footer path's, since the sidecar is built from
  // this exact footer.
  assert.deepEqual(bounds.minLevel, [0, 2, 0]);
  assert.deepEqual(bounds.maxPopulation, [50, 150, 250]);
  assert.deepEqual(bounds.bbox, [[0, 0, 1, 1], [1, 1, 2, 2], [2, 2, 3, 3]]);
});

test('footerLevelBounds: a sidecar handle with neither computed_statistics nor geometry, and no footer level statistics, is still null', async () => {
  setHyparquetModules({ hyparquet, compressors });
  const bytes = buildSearchFixtureParquet(); // no `level` column at all
  const sidecar = await buildSidecar(bytes);
  const log = [];
  const handle = await openRangeIndex(PARQUET_URL, sidecarFetch(bytes, sidecar, log), 65_536, {
    byteLength: bytes.byteLength,
    sidecar: { url: SIDECAR_URL, spec: 'cng-pqidx/1.0' },
  });
  assert.equal(handle.planningSource, 'sidecar');
  assert.equal(handle.computedStatistics, undefined);
  assert.equal(handle.geometry, undefined);
  assert.equal(footerLevelBounds(handle), null);
});

// Note for the task report, not a test: every OTHER fixture in this file
// (`buildSearchFixtureParquet`, the address fixtures, etc.) carries no
// `level` column with statistics, so `footerLevelBounds` returns `null`
// against every one of them -- `_searchRangeRowsFirstWave` wiring it in
// does not change a single existing `search()` result in this suite. That
// null-bounds path is `selectCandidateGroups`'s rule (c), covered above.
