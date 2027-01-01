import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { openRangeIndex } from '../src/index-loader.js';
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
