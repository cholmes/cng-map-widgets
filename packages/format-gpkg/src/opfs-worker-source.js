// @cngeo/format-gpkg -- the dedicated worker that owns the OPFS-backed
// SQLite database, as source text.
//
// Three constraints meet here, and together they explain the shape:
//
//  1. `opfs-sahpool` needs `FileSystemSyncAccessHandle`, which is exposed
//     only in a worker. So a worker there must be.
//  2. Design doc §4.4 rule 6: "a cross-origin script cannot be a
//     `new Worker(url)` target. The wasm plugins create their worker from
//     a Blob shim that `import()`s the absolute CDN URL." That is exactly
//     what this is -- when `@cngeo/format-gpkg` is served from jsDelivr or
//     GitHub Pages, `new Worker('https://cdn.jsdelivr.net/.../worker.js')`
//     is refused by the browser, so the worker is created from a
//     same-origin `blob:` URL instead.
//  3. Rule 4 forbids `new URL(..., import.meta.url)` for anything that
//     must be fetched, because the path then becomes part of the public
//     contract. A blob worker built from text sidesteps that: this
//     package publishes no worker file at all, so there is no path to
//     keep stable, and nothing resolves against `import.meta.url`.
//
// The worker body is nonetheless REAL CODE, not a template literal: it is
// a function here, stringified by `Function.prototype.toString()`, with
// the pure helpers from sah-file.js stringified in beside it. That keeps
// the helpers unit-testable in Node (test/gpkg-sah-file.test.js) while
// the worker still gets a self-contained source. The price is a rule the
// body must obey: **no references to anything outside its own body** --
// no imports, no module-scope constants -- because only the function
// texts cross into the blob. The assembled source is checked by
// test/gpkg-opfs-worker-source.test.js.
//
// Protocol (host in opfs-writer.js; `{ t }` discriminates both ways):
//
//   -> { t: 'probe' }                                 cheap, loads no wasm
//   <- { t: 'probe', ok, reason? }
//   -> { t: 'open', sqliteUrl, vfsName, dbPath, sweepPrefix,
//        openPragmas, setupSql, setupInserts, insertSql, initialCapacity }
//   <- { t: 'open', ok: true, swept, sqliteVersion }
//   -> { t: 'rows', seq, values, rowWidth }           geometry transferred
//   <- { t: 'rows', seq }                             one batch in flight
//   -> { t: 'finish', updates, pragmas, chunkSize }
//   <- { t: 'chunk', seq, bytes }                     transferred out
//   -> { t: 'chunk-ack', seq }                        backpressure
//   -> { t: 'chunk-abort', seq }                      the host's sink failed
//   <- { t: 'finish', bytes, via: 'slice'|'export', aborted? }  after cleanup
//   -> { t: 'abort' }
//   <- { t: 'abort', ok: true }
//   <- { t: 'error', for, seq, message, name, code }  any step may fail
//   <- { t: 'hello' }                                 once, on evaluation
//
// `chunk-abort` is `chunk-ack`'s twin: it releases the same wait, but the
// worker stops reading instead of continuing, so a failed sink does not
// make it slice and transfer every remaining chunk of a file nothing is
// writing. It still replies to `finish` (with `aborted: true`) so the host
// never hangs waiting for it.
//
// `code` is `'FORMAT_QUOTA_EXCEEDED'` when the failure was OPFS running
// out of room, and otherwise either a taxonomy code the failure already
// carried or `null`, which the host maps to `INTERNAL`. It is never a
// value from outside @cngeo/spec's taxonomy -- see the `catch` below for
// why that took saying.
//
// Every reply reuses the request's `t`, so the host can wait on one
// message type per request without a correlation table.

import { SAH_HEADER_OFFSET_DATA, SQLITE_HEADER_BYTES, sahHeaderName, isSqliteHeader, sqliteDbSize } from './sah-file.js';

/**
 * The worker body. Self-contained by necessity (see module doc); the
 * helpers it calls are declared ahead of it in the assembled source.
 */
function gpkgOpfsWorkerBody() {
  /** @type {any} */ let sqlite3 = null;
  /** @type {any} */ let poolUtil = null;
  /** @type {any} */ let db = null;
  /** @type {any} */ let stmt = null;
  let dbPath = '';
  let vfsDir = '';
  let chunkSeq = 0;
  const chunkAcks = new Map();

  const post = (msg, transfer) => self.postMessage(msg, transfer || []);

  /**
   * Can this environment host an `opfs-sahpool` VFS? Deliberately does
   * NOT load sqlite-wasm: the answer decides WHICH of two wasm payloads
   * the format loads, so asking must be cheaper than either.
   *
   * The async-`close()` check mirrors sqlite-wasm's own
   * `apiVersionCheck()`: an older OPFS implementation whose
   * `FileSystemSyncAccessHandle.close()` returns a promise is refused by
   * `installOpfsSAHPoolVfs()`, and a probe that said "ok" there would
   * hand the caller a format that then fails at `open()`.
   */
  async function probe() {
    if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.getDirectory) {
      return { ok: false, reason: 'no-opfs' };
    }
    if (typeof FileSystemFileHandle === 'undefined' || !FileSystemFileHandle.prototype.createSyncAccessHandle) {
      return { ok: false, reason: 'no-sync-access-handle' };
    }
    const root = await navigator.storage.getDirectory();
    const name = '.cng-gpkg-probe-' + Math.random().toString(36).slice(2);
    try {
      const handle = await root.getFileHandle(name, { create: true });
      const sah = await handle.createSyncAccessHandle();
      const closed = sah.close();
      if (closed && typeof closed.then === 'function') {
        await closed;
        return { ok: false, reason: 'async-sah-close' };
      }
    } catch (err) {
      return { ok: false, reason: 'sah-failed: ' + String((err && err.name) || err) };
    } finally {
      try {
        await root.removeEntry(name);
      } catch {
        /* best effort */
      }
    }
    return { ok: true, reason: null };
  }

  /**
   * Removes VFS directories a crashed or closed earlier session left in
   * OPFS. Each download uses a fresh, unique VFS name, so a leftover is
   * pure quota leak -- but one belonging to a download running right now
   * in another tab (or another writer in this page) is still locked by
   * its sync access handles, and `removeEntry` then throws. That throw is
   * the interlock: swept only if removable.
   */
  async function sweep(prefix) {
    const removed = [];
    if (!prefix) return removed;
    try {
      const root = await navigator.storage.getDirectory();
      for await (const entry of root.values()) {
        if (entry.kind !== 'directory' || !entry.name.startsWith(prefix)) continue;
        try {
          await root.removeEntry(entry.name, { recursive: true });
          removed.push(entry.name);
        } catch {
          /* in use by a live writer, or not ours to take: leave it */
        }
      }
    } catch {
      /* no OPFS, or no permission to enumerate: nothing to sweep */
    }
    return removed;
  }

  /**
   * Loads sqlite-wasm and checks it can host a SAHPool VFS, WITHOUT
   * touching OPFS. This is what `gpkgFormatDescriptor.load()` runs before
   * it resolves the OPFS plugin: the capability probe deliberately loads
   * no wasm (the answer decides which wasm to fetch), so a page where the
   * probe passes but the module cannot be imported -- a CSP that allows
   * `worker-src blob:` and blocks the CDN, or simply a failed fetch --
   * would otherwise get a plugin that promises streaming and then throws
   * at `open()`, with no route back to the sql.js writer.
   */
  async function loadSqlite(url) {
    const mod = await import(url);
    const init = mod.default || mod.sqlite3InitModule;
    if (typeof init !== 'function') throw new Error('this sqlite-wasm module exports no init function');
    const s3 = await init();
    if (!s3.installOpfsSAHPoolVfs) throw new Error('this sqlite-wasm build has no installOpfsSAHPoolVfs');
    return s3;
  }

  async function open(m) {
    sqlite3 = await loadSqlite(m.sqliteUrl);
    const swept = await sweep(m.sweepPrefix);
    poolUtil = await sqlite3.installOpfsSAHPoolVfs({
      name: m.vfsName,
      initialCapacity: m.initialCapacity || 2,
      clearOnInit: true,
    });
    // sqlite-wasm's own default when `directory` is not given.
    vfsDir = '.' + m.vfsName;
    dbPath = m.dbPath;
    db = new poolUtil.OpfsSAHPoolDb(dbPath);
    for (const sql of m.openPragmas || []) db.exec(sql);
    for (const sql of m.setupSql) db.exec(sql);
    for (const pair of m.setupInserts) db.exec({ sql: pair[0], bind: pair[1] });
    stmt = db.prepare(m.insertSql);
    return { swept, sqliteVersion: (sqlite3.version && sqlite3.version.libVersion) || null };
  }

  /** One batch, one transaction, bound straight from the flat array the
   *  host encoded -- no per-row array is materialized beyond `row`, which
   *  is reused. */
  function insertRows(values, rowWidth) {
    db.exec('BEGIN');
    const row = new Array(rowWidth);
    for (let at = 0; at < values.length; at += rowWidth) {
      for (let c = 0; c < rowWidth; c++) row[c] = values[at + c];
      stmt.bind(row).stepReset();
    }
    db.exec('COMMIT');
    // No ROLLBACK on failure: `journal_mode = OFF` (see openPragmas)
    // means there is no journal to roll back with, and a failed insert
    // fails the whole download -- whose file is then deleted by abort().
    // Pretending to roll back would be the only dishonest option here.
  }

  /**
   * Finds the pool file holding `dbPath`, for a chunked read. Requires
   * the VFS to be paused (its sync access handles released), or OPFS
   * refuses to hand out a `File`.
   *
   * Returns null for exactly one thing: **the layout is not what
   * sah-file.js documents** -- the `.opaque` directory is not where
   * sahpool has always put it, or no file in it carries this database's
   * name header followed by SQLite's magic. That is the signal to fall
   * back to `exportFile()`.
   *
   * An OPFS error is NOT that, and is rethrown. This used to be one
   * catch-all returning null, which made a transient failure -- or our own
   * VFS directory having gone missing -- indistinguishable from a
   * sqlite-wasm layout change, and silently turned a streaming download
   * into a whole-file copy at the very last step, after all the work.
   */
  async function findPoolFile() {
    const root = await navigator.storage.getDirectory();
    let dir = root;
    for (const part of vfsDir.split('/')) if (part) dir = await dir.getDirectoryHandle(part);
    let opaque;
    try {
      opaque = await dir.getDirectoryHandle('.opaque');
    } catch (err) {
      if (err && err.name === 'NotFoundError') return null; // a layout change
      throw err;
    }
    for await (const entry of opaque.values()) {
      if (entry.kind !== 'file') continue;
      let file;
      try {
        file = await entry.getFile();
      } catch {
        continue; // not readable: not a candidate, but not a failure either
      }
      if (file.size <= SAH_HEADER_OFFSET_DATA) continue;
      const head = new Uint8Array(await file.slice(0, SAH_HEADER_OFFSET_DATA + SQLITE_HEADER_BYTES).arrayBuffer());
      if (sahHeaderName(head) !== dbPath) continue;
      const dbHead = head.subarray(SAH_HEADER_OFFSET_DATA);
      if (!isSqliteHeader(dbHead)) continue;
      const available = file.size - SAH_HEADER_OFFSET_DATA;
      const declared = sqliteDbSize(dbHead);
      return { file, size: declared > 0 && declared <= available ? declared : available };
    }
    return null; // no candidate matched: a layout change
  }

  /** Resolves to true when the host acked, false when it said to stop
   *  (its sink failed; see `chunk-abort` in the protocol table). */
  function sendChunk(bytes, buffer) {
    const seq = ++chunkSeq;
    const acked = new Promise((resolve) => chunkAcks.set(seq, resolve));
    post({ t: 'chunk', seq, bytes }, [buffer]);
    return acked;
  }

  /** The database's size from SQLite itself, while it is still open --
   *  `page_count * page_size`, both ordinary pragmas. Needed before the
   *  handle closes, so the `exportFile()` fallback can be refused on size
   *  rather than attempted and OOM'd. Null when the build does not offer
   *  `selectValue`. */
  function dbSizeNow() {
    try {
      if (typeof db.selectValue !== 'function') return null;
      const pages = Number(db.selectValue('PRAGMA page_count'));
      const pageSize = Number(db.selectValue('PRAGMA page_size'));
      if (pages > 0 && pageSize > 0) return pages * pageSize;
    } catch {
      /* fall through */
    }
    return null;
  }

  async function finish(m) {
    for (const pair of m.updates) db.exec({ sql: pair[0], bind: pair[1] });
    try {
      for (const sql of m.pragmas) db.exec(sql);
    } catch {
      // A build that refuses these still produces a readable GeoPackage
      // (GDAL reads the gpkg_* tables, not just the header magic).
    }
    const dbBytes = dbSizeNow();
    stmt.finalize();
    stmt = null;
    db.close();
    db = null;
    // Throws if any file is still open -- hence the close above.
    poolUtil.pauseVfs();

    const target = await findPoolFile();
    if (target) {
      let sent = 0;
      while (sent < target.size) {
        const end = Math.min(sent + m.chunkSize, target.size);
        const buf = await target.file
          .slice(SAH_HEADER_OFFSET_DATA + sent, SAH_HEADER_OFFSET_DATA + end)
          .arrayBuffer();
        sent += buf.byteLength;
        if (buf.byteLength === 0) break;
        // `false` means the host's sink failed: stop reading rather than
        // slicing, allocating and transferring the rest of a file nothing
        // is writing. The host raises its own sink error; this reply is
        // only here so nothing hangs waiting for it.
        if ((await sendChunk(new Uint8Array(buf), buf)) === false) {
          return { bytes: sent, via: 'slice', aborted: true };
        }
      }
      return { bytes: sent, via: 'slice' };
    }

    // Fallback: one whole-file copy. Correct, and the memory profile the
    // sql.js path already had -- never silent, since `via` says which
    // path ran and the host turns it into a warning.
    //
    // But only up to a point. This plugin told extract-core it was
    // streaming, so the ceiling let a download through that no in-memory
    // writer would have been allowed to attempt; materializing it as one
    // `Uint8Array` here would be an over-promise collected at the worst
    // possible moment -- after every row has already been written. Above
    // the size the in-memory path's own ceiling would have refused
    // (`maxExportBytes`, which the host derives from exactly that), the
    // honest answer is a coded failure rather than gigabytes allocated on
    // a hope.
    if (typeof m.maxExportBytes === 'number' && m.maxExportBytes > 0 && dbBytes !== null && dbBytes > m.maxExportBytes) {
      const err = new Error(
        'The SAHPool file layout was not recognized, so the finished GeoPackage could only be copied out whole -- and at ' +
          dbBytes +
          ' bytes that exceeds the ' +
          m.maxExportBytes +
          '-byte limit for a single in-memory copy. Write GeoJSON or GeoParquet instead, or use a browser whose sqlite-wasm this build can read incrementally.',
      );
      err.code = 'FORMAT_CAPABILITY';
      throw err;
    }
    await poolUtil.unpauseVfs();
    const whole = poolUtil.exportFile(dbPath);
    if (whole.byteLength) await sendChunk(whole, whole.buffer);
    return { bytes: whole.byteLength, via: 'export' };
  }

  /** Idempotent, and every step independently best-effort: the one thing
   *  that must not happen is leaving a SAHPool file (quota) behind. */
  async function cleanup() {
    try {
      if (stmt) stmt.finalize();
    } catch {
      /* ignore */
    }
    stmt = null;
    try {
      if (db) db.close();
    } catch {
      /* ignore */
    }
    db = null;
    if (!poolUtil) return;
    const pool = poolUtil;
    poolUtil = null;
    try {
      if (pool.isPaused()) await pool.unpauseVfs();
    } catch {
      /* ignore */
    }
    try {
      pool.unlink(dbPath);
    } catch {
      /* ignore */
    }
    try {
      await pool.removeVfs();
    } catch {
      /* ignore */
    }
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(vfsDir, { recursive: true });
    } catch {
      /* removeVfs() usually got there first */
    }
  }

  self.onmessage = async (ev) => {
    const m = ev.data;
    try {
      if (m.t === 'probe') {
        post(Object.assign({ t: 'probe' }, await probe()));
      } else if (m.t === 'load') {
        const s3 = await loadSqlite(m.sqliteUrl);
        post({ t: 'load', ok: true, sqliteVersion: (s3.version && s3.version.libVersion) || null });
      } else if (m.t === 'open') {
        post(Object.assign({ t: 'open', ok: true }, await open(m)));
      } else if (m.t === 'rows') {
        insertRows(m.values, m.rowWidth);
        post({ t: 'rows', seq: m.seq });
      } else if (m.t === 'chunk-ack' || m.t === 'chunk-abort') {
        const resolve = chunkAcks.get(m.seq);
        chunkAcks.delete(m.seq);
        if (resolve) resolve(m.t === 'chunk-ack');
      } else if (m.t === 'finish') {
        const res = await finish(m);
        await cleanup();
        post(Object.assign({ t: 'finish' }, res));
      } else if (m.t === 'abort') {
        await cleanup();
        post({ t: 'abort', ok: true });
      }
    } catch (err) {
      const message = String((err && err.message) || err);
      const name = err && err.name ? String(err.name) : null;
      // Three ways to recognize "out of room", in order of reliability.
      //
      //  1. `err.name`. A DOMException thrown by OPFS itself -- growing
      //     the pool inside `open()`, creating a file -- says
      //     'QuotaExceededError' there and may say nothing about quota in
      //     its MESSAGE, which is why matching on wording alone missed
      //     exactly the case this code exists for.
      //  2. the message, for a wrapper that kept the words but not the name.
      //  3. a bare `SQLITE_IOERR`, which is how SQLite reports a failed
      //     OPFS *write* whatever the cause, inferred from how little room
      //     is left. Asked BEFORE cleanup, which frees the very space
      //     being measured.
      //
      // `err.code` is deliberately NOT trusted: a DOMException's legacy
      // `code` is a NUMBER (QUOTA_EXCEEDED_ERR is 22), and passing it
      // through produced `code: '22'` -- not in @cngeo/spec's taxonomy, so
      // a consumer switching on `code` matched neither it nor INTERNAL.
      // Only a code that IS one of ours survives; anything else becomes
      // null, which the host maps to INTERNAL. `name` goes over the wire
      // separately, since it is the useful diagnostic.
      let code = null;
      if (err && typeof err.code === 'string' && /^(FORMAT|SINK|NETWORK|INTERNAL)/.test(err.code)) {
        code = err.code;
      }
      if (name === 'QuotaExceededError' || /QuotaExceeded|No space available/i.test(message)) {
        code = 'FORMAT_QUOTA_EXCEEDED';
      } else if (code === null && /SQLITE_IOERR/i.test(message)) {
        try {
          const est = await navigator.storage.estimate();
          if (typeof est.quota === 'number' && typeof est.usage === 'number' && est.quota - est.usage < 64 * 1024 * 1024) {
            code = 'FORMAT_QUOTA_EXCEEDED';
          }
        } catch {
          /* no estimate: leave the code as it was */
        }
      }
      try {
        if (m.t === 'finish' || m.t === 'rows' || m.t === 'open') await cleanup();
      } catch {
        /* ignore */
      }
      post({ t: 'error', for: m && m.t, seq: m && m.seq !== undefined ? m.seq : null, message, name, code });
    }
  };

  post({ t: 'hello' });
}

/**
 * The worker's source text: the pure sah-file.js helpers plus the body,
 * each stringified, with the body invoked. `SAH_HEADER_OFFSET_DATA` and
 * `SQLITE_HEADER_BYTES` are inlined as `const`s because they are values,
 * not functions.
 */
export function gpkgOpfsWorkerSource() {
  return [
    `const SAH_HEADER_OFFSET_DATA = ${SAH_HEADER_OFFSET_DATA};`,
    `const SQLITE_HEADER_BYTES = ${SQLITE_HEADER_BYTES};`,
    sahHeaderName.toString(),
    isSqliteHeader.toString(),
    sqliteDbSize.toString(),
    gpkgOpfsWorkerBody.toString(),
    'gpkgOpfsWorkerBody();',
  ].join('\n');
}
