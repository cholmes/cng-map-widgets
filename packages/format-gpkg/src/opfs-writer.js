// @cngeo/format-gpkg -- the STREAMING `gpkg` FormatPlugin: SQLite on the
// `opfs-sahpool` VFS, in a dedicated worker (GitHub issue #3 step 2).
//
// What changes versus gpkg-writer.js's sql.js path. There, the whole
// database lives in the wasm heap and `close()` serializes it into one
// more `Uint8Array` for the sink -- two copies of the output alive at
// once, measured at 2.82x the output size in peak RSS, hence
// `memoryFactor: 2.9` and a ~353 MiB ceiling. Here SQLite writes its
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
import { CDN } from './cdn.js';

/** Prefix of every VFS directory this writer creates, and what a later
 *  session's sweep looks for. The leading dot keeps it out of the way of
 *  an application's own OPFS files. */
export const VFS_DIR_PREFIX = '.cng-gpkg-';

/** Bytes per chunk of the finished database handed to the sink. Large
 *  enough that a 1 GB file is ~128 round trips, small enough that the
 *  working set stays flat. */
export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;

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
          context: { step: m.for, workerMessage: m.message },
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
    terminate() {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    },
  };
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`@cngeo/format-gpkg: ${what} did not answer within ${ms}ms`)), ms);
    }),
  ]);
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
  // The environment checks are skipped when a caller supplies its own
  // worker factory: they exist to avoid spawning a blob worker that
  // cannot possibly work, and a host that brings its own worker (a
  // bundler-built one, or this package's fake in `node --test`) knows
  // better than they do. The worker's own answer is authoritative either
  // way -- it is the only context that can actually open a sync access
  // handle.
  if (!options.spawnWorker) {
    if (typeof Worker === 'undefined') return { ok: false, reason: 'no-worker' };
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return { ok: false, reason: 'no-blob-url' };
    if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.getDirectory) return { ok: false, reason: 'no-opfs' };
  }

  const spawn = options.spawnWorker ?? spawnBlobWorker;
  let worker;
  try {
    worker = spawn();
  } catch (err) {
    return { ok: false, reason: `worker-refused: ${err?.message ?? err}` };
  }
  const conn = link(worker);
  try {
    const reply = await withTimeout(conn.request({ t: 'probe' }), options.timeoutMs ?? 10_000, 'the OPFS probe worker');
    return { ok: !!reply.ok, reason: reply.reason ?? null };
  } catch (err) {
    return { ok: false, reason: `probe-failed: ${err?.message ?? err}` };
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
 * @param {{ spawnWorker?: () => Worker, sqliteUrl?: string, chunkBytes?: number, initialCapacity?: number, openTimeoutMs?: number, cleanupTimeoutMs?: number }} [options]
 * @returns {import('./types.js').FormatPlugin}
 */
export function createGpkgOpfsFormat(options = {}) {
  const spawn = options.spawnWorker ?? spawnBlobWorker;
  const sqliteUrl = options.sqliteUrl ?? CDN.sqliteWasm;
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  // Generous: `open()` includes fetching ~586KB of sqlite-wasm over a
  // possibly slow link. Lowered by this package's tests, which fetch
  // nothing.
  const openTimeoutMs = options.openTimeoutMs ?? 60_000;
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
          await withTimeout(conn.request({ t: 'abort' }), cleanupTimeoutMs, 'the OPFS worker cleanup');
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
        );
      } catch (err) {
        await teardown();
        throw err;
      }

      return {
        async writeBatch(batch) {
          const { values, transfers } = encodeBatch(batch, plan, state);
          try {
            await conn.request({ t: 'rows', seq: ++seq, values, rowWidth: plan.rowWidth }, transfers);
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
          conn.onChunk(async (m) => {
            try {
              await ctx.writer.write(m.bytes);
              bytes += m.bytes.byteLength;
            } catch (err) {
              // Remembered, not thrown: this runs from an event handler,
              // so there is nobody to throw to. The ack is still sent so
              // the worker finishes and cleans up, and the error is
              // raised below instead of hanging the download.
              sinkError = sinkError ?? err;
            }
            conn.send({ t: 'chunk-ack', seq: m.seq });
          });

          try {
            const reply = await conn.request({
              t: 'finish',
              updates: finish.updates,
              pragmas: finish.pragmas,
              chunkSize: chunkBytes,
            });
            if (sinkError) throw sinkError;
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
            return { rows: state.rows, bytes: reply.bytes, warnings };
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
