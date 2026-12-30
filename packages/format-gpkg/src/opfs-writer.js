// @cngeo/format-gpkg -- the STREAMING `gpkg` FormatPlugin: SQLite on the
// `opfs-sahpool` VFS, in a dedicated worker (GitHub issue #3 step 2).
//
// What changes versus gpkg-writer.js's sql.js path. There, the whole
// database lives in the wasm heap and `close()` serializes it into one
// more `Uint8Array` for the sink -- two copies of the output alive at
// once, measured at 2.82x the output size in peak RSS, hence
// `memoryFactor: 3.0` and a ~341 MiB ceiling. Here SQLite writes its
// pages to real storage as it goes, so the working set is its page cache
// (a couple of MB) plus one batch in flight, whatever the output size,
// and `close()` copies the finished file to the sink `chunkBytes` at a
// time. The format therefore declares `streaming: true` /
// `memoryFactor: 0` and is bounded by the SINK -- unbounded on a
// filesystem sink, `blobBytes` on a blob one -- exactly like `geojson`
// (see extract-core's ceiling.js, and AGENTS.md "Ceilings are derived per
// format and sink").
//
// Division of labor between page and worker. Everything that needs this
// package's own modules stays on the page: `gpkgPlan` derives the SQL,
// `encodeBatch` turns an engine batch into GPKG geometry blobs and
// SQLite-bindable attribute values. The worker receives ready-made SQL
// and flat value arrays, so it never imports anything but sqlite-wasm --
// which is what lets it be a stringified blob (see
// opfs-worker-source.js). Geometry blobs are TRANSFERRED, not cloned, so
// a batch crosses the boundary without a copy; `encodeBatch` allocates
// each blob's buffer exactly, so a transfer never detaches bytes the
// engine still holds.
//
// Flow control. One batch is in flight at a time (`writeBatch` awaits its
// ack), and one output chunk is in flight at a time (the worker waits for
// `chunk-ack`, which the page sends only after `ctx.writer.write()`
// resolves). Without the second, a slow sink would let the worker queue
// the whole file in `postMessage` buffers -- the copy this path exists to
// remove, reintroduced one layer down.
//
// Cleanup. A SAHPool file left behind is a quota leak, so `abort()` and
// every failure path tell the worker to delete the database and remove
// its VFS directory, and `close()` does its own cleanup before reporting
// (extract-core calls `abort()` when the engine fails, but NOT when
// `close()` itself throws). A crashed session cannot run that cleanup at
// all, so each worker also sweeps leftover `.cng-gpkg-*` directories on
// `open()`; one belonging to a live writer is locked and therefore
// skipped.

import { CngError } from '@cngeo/spec';
import { gpkgPlan, encodeBatch, newGpkgState, gpkgFinishSql, estimateGpkgBytes } from './gpkg-schema.js';
import { gpkgOpfsWorkerSource } from './opfs-worker-source.js';
import { resolveSqliteUrl, resolveWorkerFactory } from './cdn.js';

/** Prefix of every VFS directory this writer creates, and what a later
 *  session's sweep looks for. The leading dot keeps it out of the way of
 *  an application's own OPFS files. */
export const VFS_DIR_PREFIX = '.cng-gpkg-';

/** Bytes per chunk of the finished database handed to the sink. Large
 *  enough that a 1 GB file is ~128 round trips, small enough that the
 *  working set stays flat. */
export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * The largest database the whole-file `exportFile()` fallback will
 * attempt, when the chunked read cannot recognize the pool layout.
 *
 * It is the in-memory path's own ceiling -- `MEMORY_BUDGET_DEFAULT /
 * memoryFactor`, the 1 GiB budget over the sql.js writer's measured 3.0,
 * about 341 MiB -- because that fallback has exactly the sql.js path's
 * memory profile and so deserves exactly its limit. Above it the honest
 * answer is `FORMAT_CAPABILITY`, not gigabytes allocated in a worker on a
 * download the streaming ceiling waved through. Hard-coded rather than
 * imported: `@cngeo/format-gpkg` does not depend on `@cngeo/extract-core`
 * (the registry seam goes the other way), and the worker could not import
 * it in any case.
 */
export const EXPORT_FALLBACK_MAX_BYTES = Math.floor(1024 ** 3 / 3.0);

/** `capabilities` for the OPFS path: disk-bound, so no memory factor. */
export const OPFS_CAPABILITIES = { nestedColumns: false, mixedGeometryTypes: true, crs: ['OGC:CRS84', 'EPSG:4326'], memoryFactor: 0 };

/** Set on the database before anything else. `journal_mode = OFF`: there
 *  is nothing to recover -- a failed download deletes its file -- and a
 *  rollback journal would be either a second pool file or (in MEMORY
 *  mode) a heap copy of every page a batch touches, which is the cost
 *  this path exists to avoid. `synchronous = OFF` for the same reason:
 *  durability of a file that lives for the length of one download buys
 *  nothing. */
const OPEN_PRAGMAS = ['PRAGMA journal_mode = OFF', 'PRAGMA synchronous = OFF'];

function randomSuffix() {
  return Math.random().toString(36).slice(2, 10);
}

/**
 * A module worker from a same-origin `blob:` URL whose source is
 * `gpkgOpfsWorkerSource()` (design doc §4.4 rule 6 -- a cross-origin
 * worker script is refused, so the shim is created locally and
 * `import()`s the pinned CDN URL from inside).
 */
export function spawnBlobWorker() {
  const url = URL.createObjectURL(new Blob([gpkgOpfsWorkerSource()], { type: 'text/javascript' }));
  const worker = new Worker(url, { type: 'module', name: 'cngeo-gpkg-opfs' });
  // Revoked once the worker has started (its first message proves the
  // script was fetched), with a timer as a backstop so a worker that
  // never starts cannot leak the URL for the page's lifetime. Revoking
  // twice is a no-op.
  const revoke = () => URL.revokeObjectURL(url);
  worker.addEventListener('message', revoke, { once: true });
  setTimeout(revoke, 30_000);
  return worker;
}

/**
 * One-request-at-a-time link to a worker: `request(msg)` resolves on the
 * reply that carries the same `t`, and any `{ t: 'error' }` rejects
 * whatever is outstanding. Chunk messages bypass the waiter and go to
 * `onChunk`, because they arrive *during* the `finish` request.
 */
function link(worker) {
  /** @type {{ t: string, resolve: (m: any) => void, reject: (e: any) => void }|null} */
  let waiter = null;
  /** @type {((m: any) => void)|null} */
  let chunkHandler = null;
  /** @type {Error|null} */
  let failure = null;

  const fail = (err) => {
    failure = failure ?? err;
    const w = waiter;
    waiter = null;
    w?.reject(err);
  };

  worker.onmessage = (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'chunk') {
      chunkHandler?.(m);
      return;
    }
    if (m.t === 'error') {
      // A coded failure stays coded all the way to the caller --
      // `FORMAT_QUOTA_EXCEEDED` above all, since "OPFS is full" is the one
      // failure on this path a UI can actually act on (offer GeoJSON or
      // raw passthrough, or ask the user to free space). Anything else is
      // `INTERNAL`, which is what download() would have wrapped a bare
      // Error into anyway.
      fail(
        new CngError(`@cngeo/format-gpkg OPFS worker failed on "${m.for}": ${m.message}`, m.code || 'INTERNAL', {
          context: { step: m.for, workerMessage: m.message, workerErrorName: m.name ?? null },
        }),
      );
      return;
    }
    if (waiter && waiter.t === m.t) {
      const w = waiter;
      waiter = null;
      w.resolve(m);
    }
  };
  worker.onerror = (ev) => fail(new Error(`@cngeo/format-gpkg OPFS worker error: ${ev?.message ?? 'unknown'}`));
  worker.onmessageerror = () => fail(new Error('@cngeo/format-gpkg OPFS worker could not deserialize a message'));

  return {
    get failure() {
      return failure;
    },
    send(msg, transfer) {
      worker.postMessage(msg, transfer ?? []);
    },
    wait(t) {
      return new Promise((resolve, reject) => {
        if (failure) {
          reject(failure);
          return;
        }
        // One request at a time is the protocol (opfs-worker-source.js's
        // module doc). Overwriting a live waiter would drop a promise
        // nobody ever settles, so say so rather than hang.
        if (waiter) {
          reject(new Error(`@cngeo/format-gpkg: a "${waiter.t}" request is still outstanding; cannot send "${t}".`));
          return;
        }
        waiter = { t, resolve, reject };
      });
    },
    request(msg, transfer) {
      const reply = this.wait(msg.t);
      this.send(msg, transfer);
      return reply;
    },
    onChunk(fn) {
      chunkHandler = fn;
    },
    /** Drop the outstanding waiter without failing the link. Called when a
     *  request's deadline expires: leaving it in place would let a late
     *  reply resolve a promise nobody holds, or -- worse -- let one
     *  request's answer settle the next request's waiter. */
    abandon() {
      waiter = null;
    },
    terminate() {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      chunkHandler = null;
      worker.terminate();
    },
  };
}

/**
 * The error every expired deadline raises. `FORMAT_WORKER_TIMEOUT` is
 * retryable by default (`@cngeo/spec`'s taxonomy): a retry spawns a fresh
 * worker, which is exactly the thing that might work.
 *
 * @param {string} what
 * @param {number} ms
 * @param {string} step - the protocol message type, for `context.step`.
 */
function timeoutError(what, ms, step) {
  return new CngError(
    `@cngeo/format-gpkg: ${what} did not answer within ${ms}ms. The OPFS worker is gone or wedged; the GeoPackage was not written.`,
    'FORMAT_WORKER_TIMEOUT',
    { context: { step, timeoutMs: ms } },
  );
}

/**
 * `promise` under a deadline that `touch()` pushes forward.
 *
 * Why a *resettable* deadline and not a flat timeout: a browser that kills
 * a dedicated worker under memory pressure fires no `error` event in
 * Chromium, so a request can go unanswered forever with nothing to notice
 * it -- but a legitimate `finish` of a 1 GB database also takes far longer
 * than any per-message budget. Bounding the gap between signs of life
 * covers both: `close()` touches the deadline on every chunk that arrives,
 * so the stream may take as long as it likes provided it is still moving.
 *
 * `onExpire` runs before the rejection, to let the caller drop whatever it
 * had outstanding.
 *
 * @returns {{ promise: Promise<any>, touch: () => void }}
 */
function withDeadline(promise, ms, what, step, onExpire) {
  let timer = null;
  let settled = false;
  /** @type {(err: unknown) => void} */
  let fail = () => {};
  const expire = () => {
    if (settled) return;
    settled = true;
    onExpire?.();
    fail(timeoutError(what, ms, step));
  };
  const stop = () => {
    settled = true;
    clearTimeout(timer);
  };
  const guard = new Promise((_, reject) => {
    fail = reject;
    timer = setTimeout(expire, ms);
  });
  return {
    touch() {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(expire, ms);
    },
    promise: Promise.race([
      promise.then(
        (v) => {
          stop();
          return v;
        },
        (err) => {
          stop();
          throw err;
        },
      ),
      guard,
    ]),
  };
}

function withTimeout(promise, ms, what, step, onExpire) {
  return withDeadline(promise, ms, what, step, onExpire).promise;
}

/**
 * Can this page write a GeoPackage through OPFS? Spawns the worker shim
 * (which loads NO wasm for a probe) and asks it to create, open and
 * delete one `FileSystemSyncAccessHandle`.
 *
 * Never throws: a refusal is a `reason`, because the caller's answer to
 * every one of them is the same -- take the sql.js path.
 *
 * @param {{ spawnWorker?: () => Worker, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason: string|null }>}
 */
export async function probeOpfsSahPool(options = {}) {
  // The environment checks are skipped when a worker factory was supplied
  // -- as an argument, or through `setSqliteWasmModules` -- because they
  // exist to avoid spawning a blob worker that cannot possibly work, and
  // a host that brings its own worker (a bundler-built one, or this
  // package's fake in `node --test`) knows better than they do. The
  // worker's own answer is authoritative either way: it is the only
  // context that can actually open a sync access handle.
  const injected = options.spawnWorker ?? resolveWorkerFactory();
  if (!injected) {
    if (typeof Worker === 'undefined') return { ok: false, reason: 'no-worker' };
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return { ok: false, reason: 'no-blob-url' };
    if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.getDirectory) return { ok: false, reason: 'no-opfs' };
  }

  const spawn = injected ?? spawnBlobWorker;
  let worker;
  try {
    worker = spawn();
  } catch (err) {
    return { ok: false, reason: `worker-refused: ${err?.message ?? err}` };
  }
  const conn = link(worker);
  try {
    const reply = await withTimeout(conn.request({ t: 'probe' }), options.timeoutMs ?? 10_000, 'the OPFS probe worker', 'probe', () => conn.abandon());
    return { ok: !!reply.ok, reason: reply.reason ?? null };
  } catch (err) {
    return { ok: false, reason: `probe-failed: ${err?.message ?? err}` };
  } finally {
    conn.terminate();
  }
}

/**
 * Can a worker on this page actually LOAD sqlite-wasm? One short-lived
 * worker that `import()`s the module and checks it can host a SAHPool
 * VFS, then goes away.
 *
 * Separate from `probeOpfsSahPool` on purpose, and run after it: that
 * probe deliberately loads no wasm, because its answer is what decides
 * *which* wasm to fetch. The gap between the two is real -- a page whose
 * CSP allows `worker-src blob:` but blocks the CDN, or a CDN that is
 * simply down, passes the capability probe and fails the import -- and
 * `gpkgFormatDescriptor.load()` closes it by calling this before it
 * resolves the OPFS plugin. Falling back any later would be an
 * over-promise: extract-core reads the RESOLVED plugin's capabilities to
 * derive the ceiling, so a plugin that says `streaming: true` and then
 * throws at `open()` has already let a download past a gate that would
 * have refused it.
 *
 * The module it loads is not thrown away so much as warmed: the browser's
 * HTTP cache serves the real `open()`'s import of the same pinned URL.
 *
 * Never throws; a refusal is a `reason`.
 *
 * @param {{ sqliteUrl?: string, spawnWorker?: () => Worker, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason: string|null }>}
 */
export async function verifySqliteWasmLoads(options = {}) {
  const spawn = options.spawnWorker ?? resolveWorkerFactory() ?? spawnBlobWorker;
  let worker;
  try {
    worker = spawn();
  } catch (err) {
    return { ok: false, reason: `worker-refused: ${err?.message ?? err}` };
  }
  const conn = link(worker);
  try {
    const reply = await withTimeout(
      conn.request({ t: 'load', sqliteUrl: options.sqliteUrl ?? resolveSqliteUrl() }),
      options.timeoutMs ?? 60_000,
      'the OPFS worker (loading sqlite-wasm)',
      'load',
      () => conn.abandon(),
    );
    return { ok: !!reply.ok, reason: null };
  } catch (err) {
    return { ok: false, reason: `sqlite-wasm-load-failed: ${err?.message ?? err}` };
  } finally {
    conn.terminate();
  }
}

/**
 * The streaming `gpkg` plugin. `options.spawnWorker` is the test seam
 * (a fake worker speaking the protocol in opfs-worker-source.js's module
 * doc); `options.sqliteUrl` overrides the pinned CDN URL for a host that
 * self-hosts sqlite-wasm.
 *
 * @param {{ spawnWorker?: () => Worker, sqliteUrl?: string, chunkBytes?: number, initialCapacity?: number, maxExportBytes?: number, openTimeoutMs?: number, batchTimeoutMs?: number, finishTimeoutMs?: number, cleanupTimeoutMs?: number }} [options]
 * @returns {import('@cngeo/extract-core').FormatPlugin}
 */
export function createGpkgOpfsFormat(options = {}) {
  const spawn = options.spawnWorker ?? resolveWorkerFactory() ?? spawnBlobWorker;
  const sqliteUrl = options.sqliteUrl ?? resolveSqliteUrl();
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const maxExportBytes = options.maxExportBytes ?? EXPORT_FALLBACK_MAX_BYTES;
  // Generous: `open()` includes fetching ~586KB of sqlite-wasm over a
  // possibly slow link. Lowered by this package's tests, which fetch
  // nothing.
  const openTimeoutMs = options.openTimeoutMs ?? 60_000;
  // Every request has a deadline, because a worker the browser kills under
  // memory pressure fires no `error` event in Chromium and an outstanding
  // request would otherwise never settle -- and `download()` awaits
  // `writeBatch` inside the engine's `onBatch`, so a `handle.cancel()`
  // cannot reach it. One batch is one transaction over one row group, so
  // the budget is per batch, not per row.
  const batchTimeoutMs = options.batchTimeoutMs ?? 120_000;
  // The finish deadline bounds the gap between signs of life, not the
  // whole stream: `close()` pushes it forward on every chunk, so a 1 GB
  // database may take as long as it needs provided it is still moving.
  const finishTimeoutMs = options.finishTimeoutMs ?? 120_000;
  // A wedged worker must not hold a download's teardown (or the page's
  // beforeunload) open indefinitely; its directory is swept by the next
  // download instead.
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 10_000;

  return {
    id: 'gpkg',
    extension: 'gpkg',
    mediaType: 'application/geopackage+sqlite3',
    streaming: true,
    capabilities: OPFS_CAPABILITIES,
    estimateBytes: estimateGpkgBytes,
    async open(ctx) {
      const plan = await gpkgPlan(ctx);
      const state = newGpkgState();
      const vfsName = `${VFS_DIR_PREFIX.slice(1)}${randomSuffix()}`;
      const dbPath = `/${plan.layerName || 'features'}.gpkg`;

      const conn = link(spawn());
      let finished = false;
      let seq = 0;

      /** Tell the worker to delete the database, then stop it. Safe to
       *  call more than once and never throws -- it runs on the failure
       *  paths of every other method. */
      const teardown = async () => {
        if (finished) return;
        finished = true;
        try {
          await withTimeout(conn.request({ t: 'abort' }), cleanupTimeoutMs, 'the OPFS worker cleanup', 'abort', () => conn.abandon());
        } catch {
          // The worker is wedged or already gone. Its OPFS directory is
          // then swept by the next download's `open()` -- which is the
          // reason that sweep exists.
        }
        conn.terminate();
      };

      try {
        await withTimeout(
          conn.request({
            t: 'open',
            sqliteUrl,
            vfsName,
            dbPath,
            sweepPrefix: VFS_DIR_PREFIX,
            initialCapacity: options.initialCapacity ?? 2,
            openPragmas: OPEN_PRAGMAS,
            setupSql: plan.setupSql,
            setupInserts: plan.setupInserts,
            insertSql: plan.insertSql,
          }),
          openTimeoutMs,
          'the OPFS worker (loading sqlite-wasm)',
          'open',
          () => conn.abandon(),
        );
      } catch (err) {
        await teardown();
        throw err;
      }

      return {
        async writeBatch(batch) {
          const { values, transfers } = encodeBatch(batch, plan, state);
          try {
            await withTimeout(
              conn.request({ t: 'rows', seq: ++seq, values, rowWidth: plan.rowWidth }, transfers),
              batchTimeoutMs,
              'the OPFS worker (inserting a batch)',
              'rows',
              () => conn.abandon(),
            );
          } catch (err) {
            await teardown();
            throw err;
          }
        },
        async close() {
          const finish = gpkgFinishSql(plan, state);
          let bytes = 0;
          /** @type {Error|null} */
          let sinkError = null;
          /** Pushed forward by every chunk; assigned once the request below
           *  exists, so a chunk that somehow precedes it is harmless. */
          let touchDeadline = () => {};
          conn.onChunk((m) => {
            // Each chunk is a sign of life, so it resets the finish
            // deadline rather than counting against it.
            touchDeadline();
            // Not awaited by anyone, so it must not be allowed to reject:
            // an unhandled rejection here would surface as a page error
            // with no connection to the download.
            void (async () => {
              let aborting = false;
              try {
                await ctx.writer.write(m.bytes);
                bytes += m.bytes.byteLength;
              } catch (err) {
                // Remembered, not thrown: this runs from an event handler,
                // so there is nobody to throw to. The error is raised below
                // instead of hanging the download.
                sinkError = sinkError ?? err;
                aborting = true;
              }
              try {
                // `chunk-abort` rather than an ack once the sink has
                // failed: acking would make the worker read, allocate and
                // transfer every remaining chunk of a file nothing is
                // writing -- gigabytes of pure waste before the error
                // surfaces. The worker stops its loop and cleans up, and
                // still answers `finish`, so nothing hangs.
                conn.send({ t: aborting ? 'chunk-abort' : 'chunk-ack', seq: m.seq });
              } catch {
                // The worker is already gone; the deadline below settles it.
              }
            })();
          });

          try {
            const guarded = withDeadline(
              conn.request({
                t: 'finish',
                updates: finish.updates,
                pragmas: finish.pragmas,
                chunkSize: chunkBytes,
                maxExportBytes,
              }),
              finishTimeoutMs,
              'the OPFS worker (finishing the GeoPackage)',
              'finish',
              () => conn.abandon(),
            );
            touchDeadline = guarded.touch;
            const reply = await guarded.promise;
            if (sinkError) throw sinkError;
            // The worker says how many bytes it read out of OPFS; `bytes`
            // is how many the sink took. A disagreement means a chunk was
            // dropped somewhere between them, which would be a corrupt
            // GeoPackage reported as a success -- so it fails instead of
            // trusting either number.
            if (reply.bytes !== bytes) {
              throw new CngError(
                `@cngeo/format-gpkg: the OPFS worker reported ${reply.bytes} bytes but the sink received ${bytes}.`,
                'INTERNAL',
                { context: { workerBytes: reply.bytes, sinkBytes: bytes, via: reply.via } },
              );
            }
            finished = true;
            conn.terminate();
            /** @type {{ code: string, [k: string]: unknown }[]} */
            const warnings = [];
            if (reply.via === 'export') {
              // The chunked read could not identify the pool file, so the
              // whole database was copied in one piece after all. Said out
              // loud rather than quietly: on this path the memory profile
              // is the sql.js path's, and the ceiling the plugin declared
              // (streaming, sink-bound) no longer describes what happened.
              warnings.push({
                code: 'gpkg-opfs-whole-file-export',
                message:
                  'The finished GeoPackage was copied out of OPFS in one piece (the SAHPool file layout was not recognized), so peak memory was about one more copy of the output.',
                bytes: reply.bytes,
              });
            }
            return { rows: state.rows, bytes, warnings };
          } catch (err) {
            // extract-core calls `abort()` when the ENGINE fails, but not
            // when `close()` does, so this is the only chance to not leak
            // the file.
            await teardown();
            throw err;
          }
        },
        async abort() {
          await teardown();
        },
        /** Test-only probe (not part of the FormatPlugin contract). */
        _opfs: { vfsName, dbPath },
      };
    },
  };
}
