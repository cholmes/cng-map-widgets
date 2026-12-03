// The page half of the OPFS path (src/opfs-writer.js), driven against the
// fake worker in test/helpers/fake-opfs-worker.js. Node has no OPFS and
// no `Worker`, so what is covered here is everything that is NOT the VFS:
// the request/reply sequencing, one batch in flight, geometry crossing by
// TRANSFER rather than clone, chunk backpressure against a slow sink, the
// `via: 'export'` disclosure, and -- the one that leaks disk quota when it
// is wrong -- that every failure path tells the worker to delete its
// database. The real VFS, the real chunked read and the real GeoPackage
// are test/browser/opfs-writer.verify.mjs's job.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGpkgOpfsFormat, probeOpfsSahPool, OPFS_CAPABILITIES, VFS_DIR_PREFIX } from '../src/opfs-writer.js';
import { fakeWorkerFactory } from './helpers/fake-opfs-worker.js';
import { geojsonToWkb } from '../src/wkb.js';

const schema = [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }];

function makeCtx(options = {}) {
  const written = [];
  return {
    written,
    ctx: {
      writer: {
        write: async (buf) => {
          if (options.onWrite) await options.onWrite(buf);
          written.push(buf);
        },
        close: async () => {},
      },
      schema,
      geometryColumn: 'geometry',
      crs: options.crs ?? 'EPSG:4326',
      options: { layerName: options.layerName ?? 'features' },
      attribution: [],
    },
  };
}

function pointBatch(ids) {
  return {
    rows: ids.length,
    columns: { id: ids },
    geometry: ids.map((_, i) => geojsonToWkb({ type: 'Point', coordinates: [i, i] })),
  };
}

test('the plugin declares itself streaming and memory-free, so the ceiling is the sink’s', () => {
  const format = createGpkgOpfsFormat({ spawnWorker: () => null });
  assert.equal(format.id, 'gpkg');
  assert.equal(format.extension, 'gpkg');
  assert.equal(format.streaming, true);
  assert.equal(format.capabilities.memoryFactor, 0);
  assert.equal(OPFS_CAPABILITIES.memoryFactor, 0);
  assert.equal(typeof format.estimateBytes, 'function');
});

test('open() hands the worker ready-made SQL, a unique VFS name and the sweep prefix', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx({ layerName: 'parcels' });
  const writer = await createGpkgOpfsFormat({ spawnWorker, sqliteUrl: 'https://example.test/sqlite3.mjs' }).open(ctx);

  const m = worker.openMessage;
  assert.equal(m.sqliteUrl, 'https://example.test/sqlite3.mjs');
  assert.ok(m.vfsName.startsWith(VFS_DIR_PREFIX.slice(1)), `vfsName ${m.vfsName}`);
  assert.equal(m.sweepPrefix, VFS_DIR_PREFIX);
  assert.equal(m.dbPath, '/parcels.gpkg');
  assert.match(m.insertSql, /INSERT INTO "parcels" \(geom, "id"\) VALUES \(\?, \?\)/);
  assert.ok(m.setupSql.some((s) => s.includes('CREATE TABLE gpkg_contents')));
  assert.ok(m.setupSql.some((s) => s.includes('CREATE TABLE "parcels"')));
  assert.deepEqual(m.setupInserts[1][1], ['parcels', 'geom', 'GEOMETRY', 4326]);
  // journal_mode OFF: no journal file, no in-heap page copies (see
  // opfs-writer.js's OPEN_PRAGMAS).
  assert.ok(m.openPragmas.some((p) => /journal_mode\s*=\s*OFF/i.test(p)));

  await writer.abort();
});

test('two writers never share a VFS directory', async () => {
  const names = new Set();
  for (let i = 0; i < 5; i++) {
    const { worker, spawnWorker } = fakeWorkerFactory();
    const { ctx } = makeCtx();
    const w = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
    names.add(worker.openMessage.vfsName);
    await w.abort();
  }
  assert.equal(names.size, 5);
});

test('a non-4326 CRS is refused before a worker is ever asked to open anything', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx({ crs: 'EPSG:3857' });
  await assert.rejects(() => createGpkgOpfsFormat({ spawnWorker }).open(ctx), (err) => err.code === 'FORMAT_CAPABILITY');
  assert.equal(worker.received.length, 0);
});

test('writeBatch sends one batch at a time and the geometry crosses by transfer', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);

  const batch = pointBatch(['a', 'b', 'c']);
  const firstBuffer = batch.geometry[0].buffer;
  await writer.writeBatch(batch);
  await writer.writeBatch(pointBatch(['d']));

  const rowMessages = worker.received.filter((m) => m.t === 'rows');
  assert.equal(rowMessages.length, 2);
  assert.deepEqual(rowMessages.map((m) => m.seq), [1, 2]);
  assert.equal(rowMessages[0].rowWidth, 2);
  // 3 rows x (geometry blob + id)
  assert.equal(rowMessages[0].values.length, 6);
  assert.equal(rowMessages[0].values[1], 'a');
  // The GeoPackage blob header, so what crossed is a real GP geometry.
  assert.deepEqual([...rowMessages[0].values[0].slice(0, 4)], [0x47, 0x50, 0, 0x01]);
  // The engine's own WKB buffer is NOT what was transferred: `encodeBatch`
  // allocates a fresh, exactly-sized blob per row, so the engine can
  // reuse its batch after `writeBatch` resolves.
  assert.equal(firstBuffer.byteLength > 0, true, 'the source WKB buffer is still attached');

  await writer.abort();
});

test('close() streams every chunk to the sink, in order, acking each one', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ chunkCount: 3, chunkFill: 10 });
  const { ctx, written } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.writeBatch(pointBatch(['a', 'b']));
  const result = await writer.close();

  assert.equal(result.rows, 2);
  assert.equal(result.bytes, 48, 'three 16-byte chunks');
  assert.deepEqual(written.map((c) => c[0]), [10, 11, 12], 'chunks arrive in order');
  assert.deepEqual(worker.chunkAcks, [1, 2, 3]);
  assert.deepEqual(result.warnings, []);
  assert.equal(worker.terminated, true, 'the worker is stopped once the file is out');
  // The two metadata patches and the GeoPackage header pragmas.
  assert.equal(worker.finishMessage.updates.length, 2);
  assert.match(worker.finishMessage.updates[0][0], /UPDATE gpkg_geometry_columns/);
  assert.equal(worker.finishMessage.updates[0][1][0], 'POINT');
  assert.deepEqual(worker.finishMessage.updates[1][1].slice(0, 4), [0, 0, 1, 1]);
  assert.ok(worker.finishMessage.pragmas.some((p) => p.includes('application_id = 1196444487')));
});

test('a slow sink holds the next chunk back: one chunk is in flight at a time', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const { worker, spawnWorker } = fakeWorkerFactory({ chunkCount: 4 });
  const { ctx } = makeCtx({
    onWrite: async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    },
  });
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  const result = await writer.close();

  assert.equal(maxInFlight, 1, 'the worker never ran ahead of the sink');
  assert.equal(result.bytes, 64);
  assert.deepEqual(worker.chunkAcks, [1, 2, 3, 4]);
});

test('a whole-file export fallback is reported as a warning, not hidden', async () => {
  const { spawnWorker } = fakeWorkerFactory({ chunkCount: 1, via: 'export' });
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  const result = await writer.close();

  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, 'gpkg-opfs-whole-file-export');
  // Flat on the warning object, like every other warning code in this
  // system (AGENTS.md: `w.bytes`, never `w.context.bytes`).
  assert.equal(result.warnings[0].bytes, 16);
});

test('a sink that throws mid-stream fails the download and still cleans up', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ chunkCount: 8 });
  const { ctx, written } = makeCtx({
    onWrite: async (buf) => {
      if (buf[0] === 2) throw new Error('disk full');
    },
  });
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));

  await assert.rejects(() => writer.close(), /disk full/);
  assert.ok(worker.cleanupCount >= 1, 'the worker was told to delete its database');
  assert.equal(worker.terminated, true);
  // And it stopped THERE. Acking a chunk the sink refused would make the
  // worker read, allocate and transfer the remaining seven -- gigabytes of
  // pure waste on a real file -- before the error ever surfaced.
  assert.deepEqual(worker.chunkAborts, [2], 'the failing chunk was aborted, not acked');
  assert.deepEqual(worker.chunkAcks, [1], 'and no chunk after it was asked for');
  assert.equal(written.length, 1);
  assert.equal(worker.aborted, true);
});

test('a worker failure during a batch rejects writeBatch and deletes the database', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ failOn: 'rows', failMessage: 'disk quota' });
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);

  await assert.rejects(() => writer.writeBatch(pointBatch(['a'])), /disk quota/);
  assert.ok(worker.cleanupCount >= 1);
  assert.equal(worker.terminated, true);
});

test('a worker failure at finish rejects close() and deletes the database', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ failOn: 'finish' });
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));

  await assert.rejects(() => writer.close(), /finish failed/);
  assert.ok(worker.cleanupCount >= 1);
  assert.equal(worker.terminated, true);
});

test('a coded worker failure reaches the caller with its code intact', async () => {
  const { spawnWorker } = fakeWorkerFactory({ failOn: 'rows', failMessage: 'no space', failCode: 'FORMAT_QUOTA_EXCEEDED' });
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await assert.rejects(
    () => writer.writeBatch(pointBatch(['a'])),
    (err) => {
      // The one failure on this path a UI can act on: offer another
      // format, or ask the user to free space.
      assert.equal(err.code, 'FORMAT_QUOTA_EXCEEDED');
      assert.equal(err.context.step, 'rows');
      return true;
    },
  );
});

test('an uncoded worker failure becomes INTERNAL, not an uncoded Error', async () => {
  const { spawnWorker } = fakeWorkerFactory({ failOn: 'rows', failMessage: 'something odd' });
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await assert.rejects(() => writer.writeBatch(pointBatch(['a'])), (err) => err.code === 'INTERNAL');
});

test('a worker that cannot load sqlite-wasm fails open() and leaves nothing running', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ failOn: 'open', failMessage: 'network error' });
  const { ctx } = makeCtx();
  await assert.rejects(() => createGpkgOpfsFormat({ spawnWorker }).open(ctx), /network error/);
  assert.equal(worker.terminated, true);
});

test('abort() is idempotent and abort-after-close does not re-ask a stopped worker', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ chunkCount: 1 });
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  await writer.close();
  const cleanupsAfterClose = worker.cleanupCount;
  await writer.abort();
  await writer.abort();
  assert.equal(worker.cleanupCount, cleanupsAfterClose, 'close() already cleaned up');
});

test('abort() before any batch still tells the worker to remove its VFS', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker }).open(ctx);
  await writer.abort();
  assert.equal(worker.cleanupCount, 1);
  assert.equal(worker.terminated, true);
});

// --- a worker that stops answering -------------------------------------
//
// A dedicated worker killed by the browser under memory pressure fires NO
// `error` event in Chromium, so nothing marks the link as failed and an
// outstanding request would never settle. `download()` awaits
// `writeBatch` inside the engine's `onBatch`, so `handle.cancel()` cannot
// interrupt it either: the whole download hangs with no state change and
// no error. Every request therefore has a deadline.

/** Wedges the worker the writer is already talking to. */
function goSilent(worker) {
  worker.postMessage = () => {};
}

test('writeBatch gives up on a worker that stops answering, with a coded error', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker, batchTimeoutMs: 60, cleanupTimeoutMs: 30 }).open(ctx);
  goSilent(worker);

  const t0 = Date.now();
  await assert.rejects(
    () => writer.writeBatch(pointBatch(['a'])),
    (err) => {
      assert.equal(err.code, 'FORMAT_WORKER_TIMEOUT');
      assert.equal(err.retryable, true, 'a retry spawns a fresh worker, so it is worth offering');
      assert.equal(err.context.step, 'rows');
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 5_000, `writeBatch took ${Date.now() - t0}ms`);
  assert.equal(worker.terminated, true, 'and the worker is stopped rather than left running');
});

test('close() gives up on a worker that stops answering, with a coded error', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker, finishTimeoutMs: 60, cleanupTimeoutMs: 30 }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  goSilent(worker);

  const t0 = Date.now();
  await assert.rejects(
    () => writer.close(),
    (err) => {
      assert.equal(err.code, 'FORMAT_WORKER_TIMEOUT');
      assert.equal(err.context.step, 'finish');
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 5_000, `close() took ${Date.now() - t0}ms`);
  assert.equal(worker.terminated, true);
});

test('the finish deadline resets on every chunk, so a slow stream is not a timeout', async () => {
  // Eight chunks, 40ms apart: ~320ms of streaming under a 120ms budget.
  // A deadline that bounded the whole `finish` would fail this; one that
  // resets per chunk must not.
  const { spawnWorker } = fakeWorkerFactory({ chunkCount: 8, chunkDelayMs: 40 });
  const { ctx, written } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker, finishTimeoutMs: 120 }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  const result = await writer.close();
  assert.equal(written.length, 8);
  assert.equal(result.bytes, 128);
});

test('a worker that goes silent PART WAY through the chunk stream still times out', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory({ chunkCount: 5, chunkDelayMs: 10 });
  const { ctx } = makeCtx({ onWrite: (buf) => { if (buf[0] === 3) goSilent(worker); } });
  const writer = await createGpkgOpfsFormat({ spawnWorker, finishTimeoutMs: 80, cleanupTimeoutMs: 30 }).open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  await assert.rejects(() => writer.close(), (err) => err.code === 'FORMAT_WORKER_TIMEOUT');
});

test('a timeout clears the waiter, so a late reply cannot resolve a dead request', async () => {
  const { worker, spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx();
  const writer = await createGpkgOpfsFormat({ spawnWorker, batchTimeoutMs: 50, cleanupTimeoutMs: 20 }).open(ctx);
  // Hold the reply back past the deadline, then deliver it anyway.
  const real = worker.postMessage.bind(worker);
  worker.postMessage = (msg, transfer) => {
    if (msg.t === 'rows') setTimeout(() => real(msg, transfer), 150);
    else real(msg, transfer);
  };
  await assert.rejects(() => writer.writeBatch(pointBatch(['a'])), (err) => err.code === 'FORMAT_WORKER_TIMEOUT');
  // The late `rows` reply now arrives. Nothing is waiting for it, and the
  // process must not be left with an unsettled promise or a stray
  // resolution -- a dropped waiter is how one request's answer resolves
  // the next one's.
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(worker.terminated, true);
});

test('abort() does not hang when the worker never answers', async () => {
  const { spawnWorker } = fakeWorkerFactory();
  const { ctx } = makeCtx();
  const format = createGpkgOpfsFormat({ spawnWorker, cleanupTimeoutMs: 50 });
  const writer = await format.open(ctx);
  // A wedged worker: swallow everything from here on.
  const worker = spawnWorker();
  worker.postMessage = () => {};
  const t0 = Date.now();
  await writer.abort();
  assert.ok(Date.now() - t0 < 5_000, `abort() took ${Date.now() - t0}ms`);
});

// --- the probe ------------------------------------------------------------

test('probeOpfsSahPool reports the worker’s answer and stops it either way', async () => {
  const yes = fakeWorkerFactory({ probeOk: true });
  assert.deepEqual(await probeOpfsSahPool({ spawnWorker: yes.spawnWorker }), { ok: true, reason: null });
  assert.equal(yes.worker.terminated, true);

  const no = fakeWorkerFactory({ probeOk: false, probeReason: 'no-sync-access-handle' });
  assert.deepEqual(await probeOpfsSahPool({ spawnWorker: no.spawnWorker }), { ok: false, reason: 'no-sync-access-handle' });
  assert.equal(no.worker.terminated, true);
});

test('probeOpfsSahPool never throws: in Node it just says there is no Worker', async () => {
  assert.deepEqual(await probeOpfsSahPool(), { ok: false, reason: 'no-worker' });
});

test('probeOpfsSahPool turns a worker that cannot even be spawned into a reason', async () => {
  const res = await probeOpfsSahPool({
    spawnWorker: () => {
      throw new Error('blocked by CSP');
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.reason, /worker-refused: blocked by CSP/);
});

test('probeOpfsSahPool gives up on a silent worker rather than hanging the page', async () => {
  const silent = { postMessage() {}, addEventListener() {}, terminate() {}, onmessage: null };
  const res = await probeOpfsSahPool({ spawnWorker: () => silent, timeoutMs: 50 });
  assert.equal(res.ok, false);
  assert.match(res.reason, /probe-failed/);
});
