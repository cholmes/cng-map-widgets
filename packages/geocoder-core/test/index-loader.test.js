import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { openRangeIndex, searchRangeIndex } from '../src/index-loader.js';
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
