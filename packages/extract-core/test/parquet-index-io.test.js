// The `openParquetFile` seam (design doc §16 step 4, §9.1/§9.4): `opts.index`
// makes a plan from a published index instead of the file's footer, and
// everything downstream of the handle is unchanged.
//
// The invariant these tests defend is the format's hard rule 4 -- "an index
// never changes an answer, only its cost". So the shape of almost every test
// here is: do it both ways, assert the answer is the same and only the
// requests differ.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { openParquetFile, readRows, isIndexStale, isFileChanged } from '../src/parquet-io.js';
import { createPlanCache } from '../src/plan-cache.js';
import { buildScenes, SCENES_URL } from './helpers/scenes-fixture.js';
import { indexDocFor, indexedHost, INDEX_URL } from './helpers/pqidx-fixture.js';

const ALL_COLUMNS = ['id', 'n', 'big', 'datetime', 'xmin', 'ymin', 'xmax', 'ymax', 'geometry'];

/** Every request the host saw, as `METHOD url bytes=a-b`. */
const requestLog = (host) => host.parquet.log.map((e) => `${e.method} ${e.url} ${e.start === null ? '(no range)' : `bytes=${e.start}-${e.end - 1}`}`);

test('an index is used instead of the footer: the parquet file is not touched at all to open it', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes));

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });

  assert.equal(handle.fromIndex, true);
  assert.equal(handle.indexUrl, INDEX_URL);
  assert.equal(host.state.indexRequests, 1, 'one request, for the index document');
  assert.deepEqual(requestLog(host), [], 'and NOT ONE request against the parquet file');
  assert.equal(handle.byteLength, bytes.byteLength, 'the declared byte_length stands in for the length probe');
  assert.deepEqual(handle.coverage.columns, ALL_COLUMNS);
  assert.equal(handle.coverage.complete, true);
});

test('the handle an index produces reduces to the SAME row groups as the footer does -- decodeRowGroups is untouched', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes));

  const viaFooter = await openParquetFile(SCENES_URL, host.fetch, {});
  const viaIndex = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });

  assert.equal(viaIndex.rowGroups.length, viaFooter.rowGroups.length);
  for (let g = 0; g < viaFooter.rowGroups.length; g++) {
    const a = viaFooter.rowGroups[g];
    const b = viaIndex.rowGroups[g];
    assert.equal(b.index, a.index);
    assert.equal(b.rowStart, a.rowStart);
    assert.equal(b.rowEnd, a.rowEnd);
    assert.equal(b.numRows, a.numRows);
    assert.deepEqual([...b.columns.keys()].sort(), [...a.columns.keys()].sort(), `row group ${g}: the same leaf paths`);
    for (const [path, col] of a.columns) {
      const got = b.columns.get(path);
      assert.equal(got.totalCompressedSize, col.totalCompressedSize, `row group ${g}, ${path}: compressed size`);
      assert.equal(got.totalUncompressedSize, col.totalUncompressedSize, `row group ${g}, ${path}: uncompressed size`);
    }
  }
});

test('rows read through an index handle are identical to rows read through a footer handle', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes));

  const viaFooter = await openParquetFile(SCENES_URL, host.fetch, {});
  const viaIndex = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  const read = (handle) => readRows(handle, { rowStart: 0, rowEnd: 12, columns: ['id', 'n', 'datetime', 'geometry'] });

  const [a, b] = [await read(viaFooter), await read(viaIndex)];
  assert.equal(b.length, a.length);
  for (let i = 0; i < a.length; i++) {
    assert.deepEqual(Object.keys(b[i]).sort(), Object.keys(a[i]).sort());
    assert.equal(b[i].id, a[i].id);
    assert.equal(b[i].datetime, a[i].datetime);
    assert.deepEqual(Array.from(b[i].geometry), Array.from(a[i].geometry), `row ${i} geometry bytes`);
  }
});

test('no index declared: the request log is byte-for-byte what it has always been', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes));
  const before = await openParquetFile(SCENES_URL, host.fetch, {});
  const baseline = requestLog(host);
  host.parquet.reset();

  // `index: null`/`index: undefined` must be exactly "no index", including
  // making no request of its own.
  const after = await openParquetFile(SCENES_URL, host.fetch, { index: null });
  assert.deepEqual(requestLog(host), baseline, 'the same requests, in the same order, with the same ranges');
  assert.equal(host.state.indexRequests, 0, 'no speculative request for an index that was not declared');
  assert.equal(after.fromIndex, false);
  assert.equal(after.coverage, null);
  assert.equal(before.rowGroups.length, after.rowGroups.length);
});

// --- an index that cannot be used is a fallback, never an error (§9.4) ---

for (const [name, mutate, reason] of [
  ['404s', (host) => { host.state.indexStatus = 404; }, 'fetch-failed'],
  ['is not JSON', (host) => { host.state.indexBody = 'not json at all'; }, 'invalid'],
  ['declares another spec', (host) => { host.state.indexBody = { ...host.state.indexBody, spec: 'cng-pqidx/2.0' }; }, 'spec'],
  ['has a parallel array of the wrong length', (host) => {
    const doc = structuredClone(host.state.indexBody);
    doc.columns[0].offset = doc.columns[0].offset.slice(1);
    host.state.indexBody = doc;
  }, 'invalid'],
]) {
  test(`an index that ${name} falls back to the footer, and says why`, async () => {
    const bytes = buildScenes();
    const host = indexedHost(bytes, await indexDocFor(bytes));
    mutate(host);

    const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });

    assert.equal(handle.fromIndex, false, 'the footer was read instead');
    assert.equal(handle.rowGroups.length, 4, 'and the answer is the footer path\'s, unchanged');
    assert.deepEqual(handle.indexNote, { code: 'index-unusable', indexUrl: INDEX_URL, reason });
    assert.ok(requestLog(host).length > 0, 'the footer was read from the parquet file');
  });
}

test('a projection the index does not cover reads the footer and names the missing columns', async () => {
  const bytes = buildScenes();
  // A partial index: no geometry, no covering columns -- a search sidecar.
  const host = indexedHost(bytes, await indexDocFor(bytes, { columns: ['id', 'n', 'datetime'] }));

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL, indexColumns: ['id', 'geometry', 'xmin'] });

  assert.equal(handle.fromIndex, false);
  assert.deepEqual(handle.indexNote, { code: 'index-partial', indexUrl: INDEX_URL, missing: ['geometry', 'xmin'] });
  assert.equal(handle.rowGroups.length, 4);
});

test('a projection the index DOES cover uses it, and a projection of nothing is covered by anything', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes, { columns: ['id', 'n', 'datetime'] }));

  const fits = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL, indexColumns: ['id', 'datetime'] });
  assert.equal(fits.fromIndex, true);
  assert.equal(fits.indexNote, null);

  const none = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  assert.equal(none.fromIndex, true, 'no projection given: nothing is missing');
});

test("a published geometry.bbox_split reaches the pruning cascade as the row group's boxes", async () => {
  const bytes = buildScenes();
  const doc = await indexDocFor(bytes);
  // The fixture's geometry column is a plain WKB blob with no native
  // statistics, so this is the index telling us what the footer could not:
  // one group's extent as two boxes either side of the antimeridian.
  doc.geometry = {
    column: 'geometry',
    bbox: [[-180, -1, 180, 1], null, null, null],
    bbox_split: [[[174.2, -1, 180, 1], [-180, -1, -174.1, 1]], null, null, null],
  };
  const host = indexedHost(bytes, doc);

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  const stats = handle.rowGroups[0].columns.get('geometry').geoStats;
  assert.deepEqual([stats.xmin, stats.ymin, stats.xmax, stats.ymax], [-180, -1, 180, 1], 'the enclosing box, as a footer would give it');
  assert.deepEqual(stats.split, [[174.2, -1, 180, 1], [-180, -1, -174.1, 1]]);
  assert.equal(handle.rowGroups[1].columns.get('geometry').geoStats, undefined, 'a group with no published bbox has no statistics at all');
});

// Reviewer finding 10: a split box that is not CONTAINED in the row
// group's own enclosing bbox is not a narrower answer, it is a wrong one --
// a split split() cannot drop a row the enclosing box would have kept, but
// a split box reaching OUTSIDE the enclosing box can make a query miss a
// row that really is in range. Drop the whole split and fall back to the
// enclosing box instead of trusting a malformed one.
test('geometry.bbox_split is dropped (falls back to the enclosing box) when any of its boxes reaches outside the row group\'s own bbox', async () => {
  const bytes = buildScenes();
  const doc = await indexDocFor(bytes);
  doc.geometry = {
    column: 'geometry',
    bbox: [[-180, -1, 180, 1], null, null, null],
    // The second box reaches to -175.1, OUTSIDE the enclosing box's xmax of 180 -- wait,
    // make it unambiguous: a box whose xmax (190) exceeds the enclosing box's xmax (180).
    bbox_split: [[[174.2, -1, 180, 1], [-180, -1, 190, 1]], null, null, null],
  };
  const host = indexedHost(bytes, doc);

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  const stats = handle.rowGroups[0].columns.get('geometry').geoStats;
  assert.deepEqual([stats.xmin, stats.ymin, stats.xmax, stats.ymax], [-180, -1, 180, 1], 'the enclosing box is still reported');
  assert.equal(stats.split, undefined, 'the malformed split is dropped entirely, not trusted in part');
});

// --- staleness: the binding checked for free, on every read (§6.2, §9.4) ---

test('an index whose byte_length is not the file\'s size fails the first row read as retryable index-stale, before anything is decoded', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes, { byteLength: bytes.byteLength + 4096 }));

  // Opening is fine: nothing has been read from the file yet.
  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  assert.equal(handle.fromIndex, true);

  await assert.rejects(readRows(handle, { rowStart: 0, rowEnd: 3, columns: ['id'] }), (err) => {
    assert.equal(err.code, 'DATASET_UNRESOLVED');
    assert.equal(err.retryable, true);
    assert.equal(err.context.reason, 'index-stale');
    assert.equal(err.context.indexUrl, INDEX_URL);
    assert.equal(err.context.plannedBytes, bytes.byteLength + 4096);
    assert.equal(err.context.actualBytes, bytes.byteLength);
    assert.ok(isIndexStale(err));
    assert.ok(isFileChanged(err), 'and it is still the same "this file is not the one that was planned" error');
    return true;
  });
});

test('an index whose last_modified no longer matches fails the same way', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes, { lastModified: 'Sat, 03 Oct 2026 15:39:04 GMT' }));
  host.state.lastModified = 'Fri, 27 Nov 2026 04:56:00 GMT';

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  await assert.rejects(readRows(handle, { rowStart: 0, rowEnd: 3, columns: ['id'] }), (err) => {
    assert.equal(err.context.reason, 'index-stale');
    assert.equal(err.context.plannedLastModified, 'Sat, 03 Oct 2026 15:39:04 GMT');
    assert.equal(err.context.lastModified, 'Fri, 27 Nov 2026 04:56:00 GMT');
    return true;
  });
});

test('an index whose last_modified DOES match is not mistaken for a stale one', async () => {
  const bytes = buildScenes();
  const stamp = 'Sat, 03 Oct 2026 15:39:04 GMT';
  const host = indexedHost(bytes, await indexDocFor(bytes, { lastModified: stamp }));
  host.state.lastModified = stamp;

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL });
  const rows = await readRows(handle, { rowStart: 0, rowEnd: 3, columns: ['id'] });
  assert.deepEqual(rows.map((r) => r.id), ['g0-r0', 'g0-r1', 'g0-r2']);
});

test('after an index-stale failure, the SAME cache serves the footer -- the stale index is not picked up again', async () => {
  const bytes = buildScenes();
  const host = indexedHost(bytes, await indexDocFor(bytes, { byteLength: bytes.byteLength + 4096 }));
  const cache = createPlanCache();

  const first = await openParquetFile(SCENES_URL, host.fetch, { cache, index: INDEX_URL });
  assert.equal(first.fromIndex, true);
  await assert.rejects(readRows(first, { rowStart: 0, rowEnd: 3, columns: ['id'] }), (err) => err.context.reason === 'index-stale');
  assert.equal(cache.stats().footers, 0, 'the plan the stale index produced is gone');

  // The retry a caller makes after a retryable failure.
  const second = await openParquetFile(SCENES_URL, host.fetch, { cache, index: INDEX_URL });
  assert.equal(second.fromIndex, false, 'the footer path, not the index again');
  assert.deepEqual(second.indexNote, { code: 'index-unusable', indexUrl: INDEX_URL, reason: 'stale' });
  assert.equal(host.state.indexRequests, 1, 'and the index document was not even fetched a second time');
  const rows = await readRows(second, { rowStart: 0, rowEnd: 3, columns: ['id'] });
  assert.deepEqual(rows.map((r) => r.id), ['g0-r0', 'g0-r1', 'g0-r2']);
});
