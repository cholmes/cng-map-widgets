// The REAL worker body (src/opfs-worker-source.js), run in Node.
//
// It is ordinarily a blob worker in a browser, but its source is just
// text and its only real dependency -- sqlite-wasm -- arrives as a URL in
// a message. So the whole body can be evaluated here by importing the
// assembled source as a `data:` URL module, with `self`, `navigator` and
// `FileSystemFileHandle` installed as globals and `sqliteUrl` pointing at
// a fake sqlite-wasm module (test/helpers/fake-opfs.js).
//
// What that buys, which the host-side protocol test cannot reach: the
// chunked read of a real sahpool-shaped pool file (find the right file,
// trust its SQLite header, slice it, wait for each ack), the pause /
// unpause / removeVfs cleanup ordering, the sweep of a crashed session's
// leftovers, and the fallback to `exportFile()` when the layout is not
// what sah-file.js documents. What it cannot verify is that a real
// `opfs-sahpool` behaves the way this fake does -- that is
// test/browser/opfs-writer.verify.mjs, against a real browser.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { gpkgOpfsWorkerSource } from '../src/opfs-worker-source.js';
import { installFakeOpfs, uninstallFakeOpfs, fakeSqliteUrl, FakeDirectoryHandle } from './helpers/fake-opfs.js';

/**
 * Evaluates the worker source with a fake `self`, and returns a driver:
 * `send(msg)` posts into it, `next(t)` waits for a reply of that type.
 */
async function startWorker() {
  /** @type {any[]} */
  const outbox = [];
  /** @type {{ types: string[], resolve: (m: any) => void }|null} */
  let waiter = null;
  const deliver = (msg) => {
    outbox.push(msg);
    pump();
  };
  const pump = () => {
    if (!waiter) return;
    const i = outbox.findIndex((m) => waiter.types.includes(m.t) || m.t === 'error');
    if (i === -1) return;
    const w = waiter;
    waiter = null;
    w.resolve(outbox.splice(i, 1)[0]);
  };
  // One scope object per worker, installed as `self` only for the moment
  // the body is evaluated -- the body captures it (`const scope = self`),
  // so two workers can coexist here the way two dedicated workers would
  // in a page. Reading `self` per call made the first worker post into
  // whichever scope was installed last.
  const scope = {
    postMessage: (msg) => deliver(msg),
    onmessage: null,
  };
  globalThis.self = scope;

  // Unique per call: Node caches `data:` modules by URL, and the body
  // installs `scope.onmessage` on evaluation.
  const src = `${gpkgOpfsWorkerSource()}\n// ${Math.random()}`;
  await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));

  return {
    scope,
    send(msg) {
      scope.onmessage({ data: msg });
    },
    /** Resolves on the first queued message of any of `types` -- or on an
     *  `error`, always, so a failing worker shows up as a failing
     *  assertion rather than a hung test. ONE waiter at a time, on
     *  purpose: a `Promise.race` of two waiters leaves the loser behind to
     *  swallow a later message. */
    next(...types) {
      return new Promise((resolve) => {
        waiter = { types, resolve };
        pump();
      });
    },
    /** Drains chunk messages, acking each -- what the page does. */
    async collect() {
      const chunks = [];
      for (;;) {
        const msg = await this.next('chunk', 'finish');
        if (msg.t === 'error') throw new Error(msg.message);
        if (msg.t === 'finish') return { chunks, finish: msg };
        chunks.push(msg.bytes);
        this.send({ t: 'chunk-ack', seq: msg.seq });
      }
    },
  };
}

function openMessage(extra = {}) {
  return {
    t: 'open',
    sqliteUrl: fakeSqliteUrl(),
    vfsName: 'cng-gpkg-test1',
    dbPath: '/features.gpkg',
    sweepPrefix: '.cng-gpkg-',
    initialCapacity: 2,
    openPragmas: ['PRAGMA journal_mode = OFF'],
    setupSql: ['CREATE TABLE gpkg_contents (table_name TEXT)'],
    setupInserts: [['INSERT INTO gpkg_contents VALUES (?)', ['features']]],
    insertSql: 'INSERT INTO "features" (geom, "id") VALUES (?, ?)',
    ...extra,
  };
}

const finishMessage = (chunkSize = 4096) => ({
  t: 'finish',
  updates: [['UPDATE gpkg_geometry_columns SET geometry_type_name = ?', ['POINT']]],
  pragmas: ['PRAGMA application_id = 1196444487'],
  chunkSize,
});

afterEach(() => uninstallFakeOpfs());

test('the assembled source carries the sah-file helpers and nothing it cannot resolve', () => {
  const src = gpkgOpfsWorkerSource();
  assert.match(src, /const SAH_HEADER_OFFSET_DATA = 4096;/);
  for (const fn of ['function sahHeaderName', 'function isSqliteHeader', 'function sqliteDbSize', 'function gpkgOpfsWorkerBody']) {
    assert.ok(src.includes(fn), `missing ${fn}`);
  }
  assert.match(src, /gpkgOpfsWorkerBody\(\);\s*$/);
  // Self-containment: a static import or an export would make the blob
  // unloadable (or silently resolve to nothing).
  assert.equal(/^\s*(import|export)\s/m.test(src), false, 'the worker source must have no static imports or exports');
});

test('probe answers "no-opfs" where there is none, without loading any wasm', async () => {
  const worker = await startWorker();
  worker.send({ t: 'probe' });
  assert.deepEqual(await worker.next('probe'), { t: 'probe', ok: false, reason: 'no-opfs' });
});

test('probe answers ok where a sync access handle can be opened, and leaves no probe file', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send({ t: 'probe' });
  const reply = await worker.next('probe');
  assert.equal(reply.ok, true);
  assert.equal([...log.root.entries.keys()].length, 0, 'the probe file was removed');
});

test('open() installs the pool, runs the setup SQL and prepares the insert', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  const reply = await worker.next('open');

  assert.equal(reply.ok, true, reply.message);
  assert.equal(reply.sqliteVersion, '3.54.1-fake');
  assert.equal(log.pools.length, 1);
  assert.equal(log.pools[0].dbPath, '/features.gpkg');
  assert.deepEqual(log.sql, [
    'PRAGMA journal_mode = OFF',
    'CREATE TABLE gpkg_contents (table_name TEXT)',
    'INSERT INTO gpkg_contents VALUES (?)',
    'INSERT INTO "features" (geom, "id") VALUES (?, ?)',
  ]);
  assert.deepEqual(log.binds[0], ['features']);
});

/** A leftover VFS directory as a crashed session leaves it: a claim file
 *  nobody holds any more, and a pool slot. */
async function staleVfsDir(root, name, { withClaim = true } = {}) {
  const dir = await root.getDirectoryHandle(name, { create: true });
  if (withClaim) await dir.getFileHandle('.cng-claim', { create: true });
  const opaque = await dir.getDirectoryHandle('.opaque', { create: true });
  await opaque.getFileHandle('sahpool-slot-0', { create: true });
  return dir;
}

test('open() sweeps a crashed session’s leftover VFS directory but not a live one', async () => {
  const log = installFakeOpfs();
  // A crashed session's directory: its claim file is there and unheld.
  await staleVfsDir(log.root, '.cng-gpkg-crashed');
  // One belonging to a writer running right now, which holds its claim.
  const live = await staleVfsDir(log.root, '.cng-gpkg-live');
  const liveClaim = await (await live.getFileHandle('.cng-claim')).createSyncAccessHandle();
  // One with no claim file at all -- a writer between creating its
  // directory and claiming it, or a build older than this scheme. Not
  // worth risking a live download for, so it is skipped and REPORTED.
  await staleVfsDir(log.root, '.cng-gpkg-unclaimed', { withClaim: false });
  // And somebody else's directory entirely.
  await log.root.getDirectoryHandle('.other-app', { create: true });

  const worker = await startWorker();
  worker.send(openMessage());
  const reply = await worker.next('open');

  assert.deepEqual(reply.swept, ['.cng-gpkg-crashed'], reply.message);
  assert.equal(log.root.entries.has('.cng-gpkg-crashed'), false);
  assert.equal(log.root.entries.has('.cng-gpkg-live'), true, 'a live writer’s directory is left alone');
  assert.equal(log.root.entries.has('.cng-gpkg-unclaimed'), true, 'and so is one that has not claimed itself yet');
  assert.deepEqual(
    reply.skipped.slice().sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: '.cng-gpkg-live', reason: 'in-use' },
      { name: '.cng-gpkg-unclaimed', reason: 'no-claim' },
    ],
    'a leak that was left behind is visible, not silent',
  );
  assert.equal(log.root.entries.has('.other-app'), true);
  liveClaim.close();
});

test('a writer holds its claim from before the pool is installed until cleanup', async () => {
  // The window this closes: `installOpfsSAHPoolVfs()` creates the
  // directory and `.opaque` and only THEN acquires its handles, both
  // async. A sweep running in that window -- another tab, or a second
  // download in this page -- would delete a live writer's directory. So
  // the claim is taken before the pool is installed, and the directory
  // never exists unclaimed.
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');

  const dir = log.root.entries.get('.cng-gpkg-test1');
  const claimFile = dir.entries.get('.cng-claim');
  assert.ok(claimFile, 'the claim file exists');
  assert.equal(claimFile.locked, true, 'and is held');

  // Released by cleanup -- it must be, or `removeVfs()`'s recursive
  // delete would trip over it and leave the directory behind.
  worker.send({ t: 'abort' });
  await worker.next('abort');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false);
});

test('two writers in one page do not sweep each other', async () => {
  // The case the original PR listed as untested. Each gets its own VFS
  // name and directory; what makes that safe is the claim, since each
  // worker's `open()` sweeps everything matching the prefix.
  const log = installFakeOpfs();
  const first = await startWorker();
  first.send(openMessage({ vfsName: 'cng-gpkg-one', dbPath: '/one.gpkg' }));
  const firstOpen = await first.next('open');
  assert.equal(firstOpen.ok, true, firstOpen.message);

  const second = await startWorker();
  second.send(openMessage({ vfsName: 'cng-gpkg-two', dbPath: '/two.gpkg' }));
  const secondOpen = await second.next('open');
  assert.equal(secondOpen.ok, true, secondOpen.message);

  assert.deepEqual(secondOpen.swept, [], 'the second writer swept nothing');
  assert.deepEqual(secondOpen.skipped, [{ name: '.cng-gpkg-one', reason: 'in-use' }]);
  assert.equal(log.root.entries.has('.cng-gpkg-one'), true, 'the first writer’s directory survived');
  assert.equal(log.root.entries.has('.cng-gpkg-two'), true);

  // Both still work, and each finishes with its own database.
  first.send({ t: 'rows', seq: 1, rowWidth: 2, values: [new Uint8Array([1]), 'a'] });
  assert.deepEqual(await first.next('rows'), { t: 'rows', seq: 1 });
  second.send({ t: 'rows', seq: 1, rowWidth: 2, values: [new Uint8Array([2]), 'b'] });
  assert.deepEqual(await second.next('rows'), { t: 'rows', seq: 1 });

  first.send(finishMessage(64 * 1024));
  const firstFinish = await first.collect();
  assert.equal(firstFinish.finish.via, 'slice');
  // The first one leaving does not disturb the second.
  assert.equal(log.root.entries.has('.cng-gpkg-one'), false);
  assert.equal(log.root.entries.has('.cng-gpkg-two'), true);

  second.send(finishMessage(64 * 1024));
  const secondFinish = await second.collect();
  assert.equal(secondFinish.finish.via, 'slice');
  assert.equal(log.root.entries.has('.cng-gpkg-two'), false);
});

test('rows are bound one batch per transaction, straight from the flat array', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  log.sql.length = 0;
  log.binds.length = 0;

  const geom = new Uint8Array([0x47, 0x50, 0, 1]);
  worker.send({ t: 'rows', seq: 1, rowWidth: 2, values: [geom, 'a', null, 'b'] });
  assert.deepEqual(await worker.next('rows'), { t: 'rows', seq: 1 });

  assert.deepEqual(log.sql, ['BEGIN', 'COMMIT']);
  assert.equal(log.binds.length, 2);
  assert.deepEqual([...log.binds[0][0]], [0x47, 0x50, 0, 1]);
  assert.equal(log.binds[0][1], 'a');
  assert.equal(log.binds[1][0], null);
  assert.equal(log.binds[1][1], 'b');
});

test('finish() patches the metadata, then streams the pool file in chunks and cleans up', async () => {
  const log = installFakeOpfs({ pageCount: 3 }); // 12,288 bytes
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send({ t: 'rows', seq: 1, rowWidth: 2, values: [new Uint8Array([1]), 'a'] });
  await worker.next('rows');
  log.sql.length = 0;

  worker.send(finishMessage(4096));
  const { chunks, finish } = await worker.collect();

  assert.deepEqual(log.sql, [
    'UPDATE gpkg_geometry_columns SET geometry_type_name = ?',
    'PRAGMA application_id = 1196444487',
    // Asked while the handle is still open, so the `exportFile()` fallback
    // can be refused on size rather than attempted.
    'PRAGMA page_count',
    'PRAGMA page_size',
  ]);
  assert.equal(log.dbClosed, 1, 'the database is closed before the VFS is paused');
  assert.equal(finish.via, 'slice', 'the chunked read found the pool file');
  assert.equal(finish.bytes, 12_288);
  assert.deepEqual(chunks.map((c) => c.byteLength), [4096, 4096, 4096]);
  // The bytes handed over are the DATABASE, not the pool header: the
  // SQLite magic has to be the first thing the sink sees.
  assert.equal(new TextDecoder().decode(chunks[0].subarray(0, 15)), 'SQLite format 3');
  assert.equal(log.exported, 0, 'no whole-file copy was made');
  // Nothing of ours is left in OPFS.
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false);
});

test('a chunk size larger than the database sends exactly one chunk', async () => {
  installFakeOpfs({ pageCount: 2 });
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send(finishMessage(64 * 1024));
  const { chunks, finish } = await worker.collect();
  assert.equal(chunks.length, 1);
  assert.equal(finish.bytes, 8192);
});

test('a stale in-header size does NOT truncate the file: the pool file’s own size wins', async () => {
  // The hazard: the SQLite file format says the in-header page count is
  // only valid when the change counter (offset 24) matches the
  // version-valid-for number (offset 92). `staleHeader` makes them
  // disagree while the count claims 1 page of a 4-page database. Trusting
  // it would hand the sink 4,096 of 16,384 bytes and report success --
  // a silently truncated GeoPackage.
  const log = installFakeOpfs({ pageCount: 4, staleHeader: true });
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send(finishMessage(64 * 1024));
  const { chunks, finish } = await worker.collect();

  assert.equal(finish.via, 'slice', 'still the chunked path, not a whole-file copy');
  assert.equal(finish.bytes, 16_384, 'every byte of the database, not the 4,096 the header claimed');
  assert.equal(chunks[0].byteLength, 16_384);
  assert.equal(log.exported, 0);
});

test('an unrecognizable pool layout falls back to exportFile and says so', async () => {
  // `breakLayout` writes the database under a different name, so the
  // worker's name+magic check finds nothing it can trust.
  const log = installFakeOpfs({ breakLayout: true, pageCount: 2 });
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send(finishMessage(4096));
  const { chunks, finish } = await worker.collect();

  assert.equal(finish.via, 'export');
  assert.equal(log.exported, 1);
  assert.equal(finish.bytes, 8192);
  assert.equal(chunks.length, 1, 'the whole file goes over as one chunk');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false, 'cleaned up either way');
});

test('an unrecognizable layout TOO BIG to copy whole is refused, not materialized', async () => {
  // The fallback has exactly the in-memory path's memory profile, so it
  // deserves exactly its limit. Above that, materializing the database as
  // one `Uint8Array` would collect an over-promise at the worst possible
  // moment -- this plugin told extract-core it was streaming, so the
  // ceiling let through a download no in-memory writer would have been
  // allowed to attempt.
  const log = installFakeOpfs({ breakLayout: true, pageCount: 4 }); // 16,384 bytes
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send({ ...finishMessage(4096), maxExportBytes: 8192 });
  const reply = await worker.next('finish');

  assert.equal(reply.t, 'error');
  assert.equal(reply.code, 'FORMAT_CAPABILITY');
  assert.match(reply.message, /16384 bytes that exceeds the 8192-byte limit/);
  assert.equal(log.exported, 0, 'nothing was copied out');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false, 'and the database is still deleted');
});

test('an unrecognizable layout UNDER the limit still falls back and copies', async () => {
  const log = installFakeOpfs({ breakLayout: true, pageCount: 2 }); // 8,192 bytes
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send({ ...finishMessage(4096), maxExportBytes: 64 * 1024 });
  const { finish } = await worker.collect();
  assert.equal(finish.via, 'export');
  assert.equal(log.exported, 1);
});

test('an OPFS failure during the chunked read is a failure, not a quiet whole-file copy', async () => {
  // These were one catch-all returning null, so a transient OPFS error --
  // or our own VFS directory having gone missing -- was indistinguishable
  // from a sqlite-wasm layout change, and silently turned a streaming
  // download into a whole-file copy at the very last step.
  const log = installFakeOpfs({ pageCount: 2 });
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  // The VFS directory itself cannot be walked any more.
  const realGetDir = log.root.getDirectoryHandle.bind(log.root);
  log.root.getDirectoryHandle = async (name, opts) => {
    if (name === '.cng-gpkg-test1') {
      const err = new Error('OPFS is unavailable');
      err.name = 'InvalidStateError';
      throw err;
    }
    return realGetDir(name, opts);
  };
  worker.send(finishMessage(4096));
  const reply = await worker.next('finish');

  assert.equal(reply.t, 'error', 'reported, not papered over with exportFile()');
  assert.match(reply.message, /OPFS is unavailable/);
  assert.equal(log.exported, 0);
});

test('a failure inside finish() reports an error AND still removes the VFS directory', async () => {
  const log = installFakeOpfs({ failOnPause: true });
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send(finishMessage());
  const reply = await worker.next('finish');

  assert.equal(reply.t, 'error');
  assert.equal(reply.for, 'finish');
  assert.match(reply.message, /cannot pause/);
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false, 'no quota leak on the failure path');
});

test('a quota failure is reported as FORMAT_QUOTA_EXCEEDED, not a bare I/O error', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  // SQLite surfaces a failed OPFS write as a bare SQLITE_IOERR, so the
  // worker has to infer "out of room" -- here from how little the fake
  // storage estimate says is left.
  navigator.storage.estimate = async () => ({ quota: 1_000_000_000, usage: 999_000_000 });
  log.pools[0].OpfsSAHPoolDb.prototype.exec = () => {
    throw new Error('SQLITE_IOERR: sqlite3 result code 10: disk I/O error');
  };
  worker.send({ t: 'rows', seq: 1, rowWidth: 1, values: [new Uint8Array([1])] });
  const reply = await worker.next('rows');
  assert.equal(reply.t, 'error');
  assert.equal(reply.code, 'FORMAT_QUOTA_EXCEEDED');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false, 'and the half-written database is still deleted');
});

test('a DOMException-shaped quota failure is recognized by its NAME, not its wording', async () => {
  // This is the shape the platform actually throws, and the shape the
  // original inference missed on both counts: OPFS calls OUTSIDE SQLite's
  // write path (growing the pool inside `open()`, creating the probe file)
  // reject with a real DOMException whose `name` is 'QuotaExceededError'
  // and whose message says nothing about "QuotaExceeded" -- and whose
  // legacy `code` is the NUMBER 22, which used to be passed through as if
  // it were a taxonomy code.
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  // A roomy quota, so only the name can be the reason it is recognized.
  navigator.storage.estimate = async () => ({ quota: 10_000_000_000, usage: 1_000 });
  log.pools[0].OpfsSAHPoolDb.prototype.exec = () => {
    const err = new Error('The operation failed because it would cause the application to exceed its storage quota.');
    err.name = 'QuotaExceededError';
    err.code = 22;
    throw err;
  };
  worker.send({ t: 'rows', seq: 1, rowWidth: 1, values: [new Uint8Array([1])] });
  const reply = await worker.next('rows');
  assert.equal(reply.t, 'error');
  assert.equal(reply.code, 'FORMAT_QUOTA_EXCEEDED');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false);
});

test('a numeric or unknown err.code is never passed off as a taxonomy code', async () => {
  // `code` is the API -- a consumer switches on it. A DOMException's
  // legacy numeric `code`, or any string a dependency happens to carry,
  // is not one of ours, so it must not leave the worker as one.
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  log.pools[0].OpfsSAHPoolDb.prototype.exec = () => {
    const err = new Error('something went sideways');
    err.name = 'NotFoundError';
    err.code = 8;
    throw err;
  };
  worker.send({ t: 'rows', seq: 1, rowWidth: 1, values: [new Uint8Array([1])] });
  const reply = await worker.next('rows');
  assert.equal(reply.t, 'error');
  assert.equal(reply.code, null, 'no code at all beats a wrong one; the host maps null to INTERNAL');
  assert.match(reply.message, /something went sideways/);
  // The name is still reported, since it is the useful diagnostic.
  assert.equal(reply.name, 'NotFoundError');
});

test('a FORMAT_* code the worker itself raises is kept', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  log.pools[0].OpfsSAHPoolDb.prototype.exec = () => {
    const err = new Error('out of room');
    err.code = 'FORMAT_QUOTA_EXCEEDED';
    throw err;
  };
  worker.send({ t: 'rows', seq: 1, rowWidth: 1, values: [new Uint8Array([1])] });
  assert.equal((await worker.next('rows')).code, 'FORMAT_QUOTA_EXCEEDED');
});

test('an I/O error with room to spare is NOT blamed on quota', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  navigator.storage.estimate = async () => ({ quota: 10_000_000_000, usage: 1_000 });
  log.pools[0].OpfsSAHPoolDb.prototype.exec = () => {
    throw new Error('SQLITE_IOERR: sqlite3 result code 10: disk I/O error');
  };
  worker.send({ t: 'rows', seq: 1, rowWidth: 1, values: [new Uint8Array([1])] });
  const reply = await worker.next('rows');
  assert.equal(reply.t, 'error');
  assert.equal(reply.code, null);
});

test('abort() removes the database and the VFS directory', async () => {
  const log = installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), true);

  worker.send({ t: 'abort' });
  assert.deepEqual(await worker.next('abort'), { t: 'abort', ok: true });
  assert.equal(log.pools[0].unlinked, '/features.gpkg');
  assert.equal(log.root.entries.has('.cng-gpkg-test1'), false);
});

test('abort() twice is harmless', async () => {
  installFakeOpfs();
  const worker = await startWorker();
  worker.send(openMessage());
  await worker.next('open');
  worker.send({ t: 'abort' });
  await worker.next('abort');
  worker.send({ t: 'abort' });
  assert.deepEqual(await worker.next('abort'), { t: 'abort', ok: true });
});

test('a sqlite-wasm build with no SAHPool support fails open() clearly', async () => {
  installFakeOpfs();
  delete globalThis.__fakeSqlite3.installOpfsSAHPoolVfs;
  const worker = await startWorker();
  worker.send(openMessage());
  const reply = await worker.next('open');
  assert.equal(reply.t, 'error');
  assert.match(reply.message, /installOpfsSAHPoolVfs/);
});

test('the fake OPFS directory handle is the shape the worker walks', async () => {
  // Guards the helper itself: if `values()` or `getDirectoryHandle`
  // drifted from the real API, every test above would pass for the wrong
  // reason.
  const dir = new FakeDirectoryHandle();
  await dir.getDirectoryHandle('a', { create: true });
  const names = [];
  for await (const e of dir.values()) names.push([e.name, e.kind]);
  assert.deepEqual(names, [['a', 'directory']]);
  await assert.rejects(() => dir.getDirectoryHandle('missing'), (e) => e.name === 'NotFoundError');
});
