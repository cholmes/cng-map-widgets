// @cngeo/format-shapefile -- scratch spools, the thing that lets a
// Shapefile download stop being memory-bound.
//
// THE SHAPE OF THE PROBLEM. A Shapefile is five sibling files and
// extract-core's Sink is one writable for one file, so this package emits
// a `.shp.zip`. Three of those five carry a header that is only knowable
// after the last row: .shp and .shx a total file length and an overall
// bounding box, .dbf a record count. Their *bodies*, though, are pure
// append -- every record's bytes are final the moment that row is seen.
//
// So the writer appends each body to a spool as it goes, keeps the few
// numbers it needs in variables, and at `close()` builds the three
// 32-to-100-byte headers, then streams header-then-body into the ZIP. The
// bodies never sit in the JS heap. `crc32Combine` (crc32.js) is what
// makes that a single pass: the ZIP local header needs the entry's CRC up
// front, and the body's running CRC plus the header's combine into it
// without re-reading a byte.
//
// Field widths are the fourth header unknown in principle, and are not
// one here: `dbfFieldSpec` derives a dBase type and width from the
// declared column type alone, never from the values, so the .dbf field
// descriptors are known at `open()`. (That is also why values that do not
// fit are clamped with the dBase '*' overflow marker and warned about,
// rather than widening a field retroactively.)
//
// THREE BACKENDS, one interface:
//
//   - `opfsSpool`    a browser's Origin Private File System. No worker and
//                    no `FileSystemSyncAccessHandle` is needed -- unlike
//                    @cngeo/format-gpkg's `opfs-sahpool` path, which needs
//                    synchronous reads because SQLite's VFS is synchronous,
//                    this writer is append-only and async, so a plain
//                    `createWritable()` on the main thread does. Available
//                    in every current Chromium, Firefox and Safari.
//   - `nodeSpool`    a temp file, for Node hosts and for this package's
//                    own tests (`node:fs` is imported dynamically, so a
//                    browser never sees the specifier).
//   - `memorySpool`  the honest fallback: chunks in the heap. Still far
//                    cheaper than what this package did before (one copy
//                    of the encoded bytes, rather than decoded geometry
//                    objects + per-row record buffers + an assembled
//                    .shp + an assembled .zip), but memory-bound, and the
//                    format declares itself buffering when it is in play.
//
// A spool is written, then sealed, then read once, then disposed. It is
// not a file system: no seeking, no re-reading, no second writer.

import { CngError } from '@cngeo/spec';
import { crc32Update, crc32Final } from './crc32.js';

/** Bytes buffered before a spool write actually goes out, and the size of
 *  each chunk read back. Small enough to be invisible in a memory
 *  measurement, large enough that a 500 MB .shp is ~500 writes. */
export const CHUNK_BYTES = 1024 * 1024;

/** The directory an OPFS spool creates under the origin's private root. */
export const SPOOL_DIR = '.cng-shapefile-spool';

/**
 * How old a leftover spool must be before `sweepOpfsSpools` will collect
 * it. This is the sweep's main interlock, and the reason this package
 * needs nothing like @cngeo/format-gpkg's claim file: a spool's name
 * begins with the `Date.now()` that created it, no download runs for a
 * day, and a leak that is collected a day late is still collected.
 *
 * The write lock `createWritable()` holds is the second interlock, for the
 * pathological case of a download that HAS run for a day.
 */
export const SPOOL_SWEEP_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Maps a spool-write failure onto @cngeo/spec's taxonomy, or returns it
 * unchanged.
 *
 * "Out of room" is the one failure a caller can act on -- offer another
 * format, as @cngeo/format-gpkg's README says for the same code -- and it
 * arrived here as a bare DOMException, which a consumer switching on
 * `err.code` (AGENTS.md: "the code is the API") matched as nothing at
 * all. PR #14 put `FORMAT_QUOTA_EXCEEDED` in the taxonomy for its own
 * OPFS path; this is the same condition reached through a different API.
 *
 * `err.name` is the dependable signal in a browser, for the reason
 * format-gpkg's worker documents at length: a DOMException from OPFS says
 * 'QuotaExceededError' there and may say nothing about quota in its
 * message, and its legacy numeric `code` is not one of ours. In Node the
 * signal is `errno`'s string form.
 *
 * @param {any} err
 * @param {'opfs'|'node'|'memory'} backend
 * @returns {any}
 */
export function spoolWriteError(err, backend) {
  const name = err?.name ? String(err.name) : '';
  const code = typeof err?.code === 'string' ? err.code : '';
  const outOfRoom =
    name === 'QuotaExceededError' ||
    code === 'ENOSPC' ||
    code === 'EDQUOT' ||
    /QuotaExceeded|No space available|no space left/i.test(String(err?.message ?? ''));
  if (!outOfRoom) return err;
  return new CngError(
    `@cngeo/format-shapefile: ran out of room while spooling this Shapefile's components (${backend}). A format that streams straight to the sink -- GeoJSON, GeoParquet, or the raw parquet passthrough -- does not need this scratch space.`,
    'FORMAT_QUOTA_EXCEEDED',
    // Not retryable: the same run would need the same room.
    { context: { backend }, retryable: false, cause: err },
  );
}

/**
 * @typedef {Object} Spool
 * @property {(bytes: Uint8Array) => Promise<void>} append
 * @property {() => Promise<void>} seal   no more appends; flush
 * @property {() => AsyncIterable<Uint8Array>} read  after `seal()`, once
 * @property {() => Promise<void>} dispose
 * @property {number} size   bytes appended so far
 * @property {number} crc    CRC-32 of everything appended (valid after `seal()`)
 * @property {string} backend
 */

/**
 * Buffering + CRC + bookkeeping, shared by all three backends. `sink`
 * does the actual storing; it never sees a write smaller than
 * `CHUNK_BYTES` except the final flush.
 *
 * @param {{ backend: string, write: (bytes: Uint8Array) => Promise<void>|void, finish?: () => Promise<void>|void, read: () => AsyncIterable<Uint8Array>, dispose: () => Promise<void>|void }} sink
 * @returns {Spool}
 */
function spoolOver(sink) {
  /** @type {Uint8Array[]} */
  let pending = [];
  let pendingBytes = 0;
  let size = 0;
  let crcState = 0xffffffff;
  let sealed = false;

  async function flush() {
    if (pendingBytes === 0) return;
    const joined = pending.length === 1 ? pending[0] : concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    await sink.write(joined);
  }

  return {
    backend: sink.backend,
    get size() {
      return size;
    },
    get crc() {
      return crc32Final(crcState);
    },
    async append(bytes) {
      if (sealed) throw new Error('@cngeo/format-shapefile: spool.append after seal()');
      if (bytes.length === 0) return;
      crcState = crc32Update(bytes, crcState);
      size += bytes.length;
      pending.push(bytes);
      pendingBytes += bytes.length;
      if (pendingBytes >= CHUNK_BYTES) await flush();
    },
    async seal() {
      if (sealed) return;
      await flush();
      sealed = true;
      await sink.finish?.();
    },
    read() {
      if (!sealed) throw new Error('@cngeo/format-shapefile: spool.read() before seal()');
      return sink.read();
    },
    async dispose() {
      pending = [];
      pendingBytes = 0;
      await sink.dispose();
    },
  };
}

/** @param {Uint8Array[]} parts @param {number} total */
function concat(parts, total) {
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** @returns {Spool} */
export function memorySpool() {
  /** @type {Uint8Array[]} */
  let chunks = [];
  return spoolOver({
    backend: 'memory',
    write(bytes) {
      chunks.push(bytes);
    },
    async *read() {
      // Hand each chunk over and drop this spool's reference to it, so a
      // sink that keeps the bytes does not transiently double them.
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        chunks[i] = EMPTY;
        yield chunk;
      }
      chunks = [];
    },
    dispose() {
      chunks = [];
    },
  });
}

const EMPTY = new Uint8Array(0);

/**
 * A temp file under `os.tmpdir()`. Node only; the `node:` specifiers are
 * dynamic so bundling or serving this module to a browser never resolves
 * them.
 * @param {string} name
 * @returns {Promise<Spool>}
 */
export async function nodeSpool(name) {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cng-shp-spool-'));
  const file = path.join(dir, name);
  let handle = await fs.open(file, 'w+');
  let disposed = false;

  return spoolOver({
    backend: 'node',
    async write(bytes) {
      try {
        await handle.write(bytes);
      } catch (err) {
        throw spoolWriteError(err, 'node');
      }
    },
    async *read() {
      let position = 0;
      for (;;) {
        // A fresh buffer per chunk: whoever consumes it (a ZIP stream
        // feeding a memorySink, say) may keep it.
        const buf = Buffer.allocUnsafe(CHUNK_BYTES);
        const { bytesRead } = await handle.read(buf, 0, CHUNK_BYTES, position);
        if (bytesRead === 0) return;
        position += bytesRead;
        yield new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await handle.close();
      } catch {
        /* already closed */
      }
      handle = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  });
}

/**
 * A file in the origin's private file system. Written through one
 * `FileSystemWritableFileStream` kept open for the run, read back through
 * `getFile()` slices.
 * @param {string} name
 * @param {{ root?: FileSystemDirectoryHandle }} [options]
 * @returns {Promise<Spool>}
 */
export async function opfsSpool(name, options = {}) {
  const root = options.root ?? (await navigator.storage.getDirectory());
  const dir = await root.getDirectoryHandle(SPOOL_DIR, { create: true });
  // A per-run unique name: two concurrent downloads on one page must not
  // share a spool, and a crashed earlier run must not be read as this one.
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${name}`;
  const handle = await dir.getFileHandle(unique, { create: true });
  let writable = await handle.createWritable();
  let disposed = false;

  return spoolOver({
    backend: 'opfs',
    async write(bytes) {
      try {
        await writable.write(bytes);
      } catch (err) {
        throw spoolWriteError(err, 'opfs');
      }
    },
    async finish() {
      // `createWritable()` commits on close, so this is where a quota
      // failure surfaces in some engines rather than at the write.
      const stream = writable;
      try {
        await stream.close();
        writable = null;
      } catch (err) {
        // Release the write lock before giving up, or `dispose()` cannot
        // remove the entry and the failed run leaks the very space it ran
        // out of.
        await stream.abort?.().catch?.(() => {});
        writable = null;
        throw spoolWriteError(err, 'opfs');
      }
    },
    async *read() {
      const file = await handle.getFile();
      for (let at = 0; at < file.size; at += CHUNK_BYTES) {
        yield new Uint8Array(await file.slice(at, Math.min(at + CHUNK_BYTES, file.size)).arrayBuffer());
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (writable) {
        await writable.abort?.().catch?.(() => {});
        writable = null;
      }
      await dir.removeEntry(unique).catch(() => {});
    },
  });
}

/** @type {Promise<{ removed: number, kept: number, skipped: number }>|null} */
let sweepPromise = null;

/**
 * Collects spool files no download owns any more, once per session.
 *
 * A page closed, reloaded or crashed mid-download leaves its spools in
 * OPFS, and nothing else ever collects them: `dispose()` runs on success,
 * on `abort()` and on a failure, but not on a navigation. Left alone that
 * is an unbounded storage leak which eventually becomes
 * `FORMAT_QUOTA_EXCEEDED` for every format on the origin.
 *
 * @cngeo/format-gpkg's sweep interlocks on a `.cng-claim` file held by a
 * `FileSystemSyncAccessHandle`, because a VFS directory's name says
 * nothing about when it was made and SQLite may hold one open
 * indefinitely. Neither is true here, so the interlock is simpler and
 * needs no worker:
 *
 *   1. AGE. A spool's name begins with the `Date.now()` that created it.
 *      Nothing under `SPOOL_SWEEP_MIN_AGE_MS` is touched, and no download
 *      runs for a day. This alone makes the sweep safe beside a
 *      concurrent download -- its spool is minutes old.
 *   2. THE WRITE LOCK. `createWritable()` holds one for the life of the
 *      spool, and OPFS refuses to `removeEntry` a file that has one. So
 *      even a download that HAS run for a day is skipped, by the storage
 *      layer itself rather than by a convention.
 *
 * Only names this module's own `opfsSpool` would have produced are
 * considered; anything else in the directory is counted as `skipped` and
 * left where it is.
 *
 * Never rejects, and never fails a download: housekeeping that cannot run
 * is housekeeping that did not run.
 *
 * @param {{ force?: boolean, root?: FileSystemDirectoryHandle, minAgeMs?: number, now?: number }} [options]
 * @returns {Promise<{ removed: number, kept: number, skipped: number }>}
 */
export function sweepOpfsSpools(options = {}) {
  if (options.force) sweepPromise = null;
  if (sweepPromise) return sweepPromise;
  const minAgeMs = options.minAgeMs ?? SPOOL_SWEEP_MIN_AGE_MS;
  const now = options.now ?? Date.now();
  sweepPromise = (async () => {
    const tally = { removed: 0, kept: 0, skipped: 0 };
    try {
      const root = options.root ?? (await navigator.storage.getDirectory());
      const dir = await root.getDirectoryHandle(SPOOL_DIR);
      /** @type {string[]} */
      const names = [];
      for await (const name of dir.keys()) names.push(name);
      for (const name of names) {
        const created = createdAtOf(name);
        if (created === null) {
          tally.skipped += 1;
          continue;
        }
        if (now - created < minAgeMs) {
          tally.kept += 1;
          continue;
        }
        try {
          await dir.removeEntry(name);
          tally.removed += 1;
        } catch {
          // A live writable, most likely -- interlock 2 above. Either way,
          // not ours to force.
          tally.kept += 1;
        }
      }
    } catch {
      /* no OPFS, no spool directory, or no permission to enumerate it */
    }
    return tally;
  })();
  return sweepPromise;
}

/** The component names `opfsSpool` is ever asked for -- the three bodies
 *  the writer spools, and the probe's own round trip. */
const SPOOL_BODY_NAMES = new Set(['body.shp', 'body.shx', 'body.dbf', 'probe']);

/** The `Date.now()` encoded in a spool's name by `opfsSpool`, or `null`
 *  for a name this module did not write.
 *
 *  The body name has to be one of ours, not merely "something after two
 *  dashes": `something-else-entirely.txt` parses as a base-36 timestamp
 *  perfectly well, and a sweep should not be guessing about a file it did
 *  not create.
 *
 *  `.crswap` is Chromium's own doing and has to be collected too.
 *  `createWritable()` there writes into a sibling swap file named
 *  `<file>.crswap` and renames it over the target at `close()`, so an
 *  interrupted download leaves BOTH the empty spool file and a `.crswap`
 *  holding every byte it had written -- which is the larger of the two
 *  leaks. Found by running the sweep against real OPFS rather than the
 *  unit tests' fake, which has no such file. */
function createdAtOf(name) {
  const match = /^([0-9a-z]+)-([0-9a-z]+)-(.+)$/.exec(name);
  if (!match) return null;
  const body = match[3].endsWith('.crswap') ? match[3].slice(0, -'.crswap'.length) : match[3];
  if (!SPOOL_BODY_NAMES.has(body)) return null;
  const created = parseInt(match[1], 36);
  // A plausible millisecond timestamp: after 2001 and not absurdly future.
  if (!Number.isFinite(created) || created < 1e12 || created > 1e14) return null;
  return created;
}

/** @type {Promise<{ ok: boolean, reason: string|null }>|null} */
let opfsProbe = null;

/**
 * Can this environment spool to OPFS? One create-write-read-delete round
 * trip, cached. Never rejects: a refusal is `{ ok: false, reason }`.
 *
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, reason: string|null }>}
 */
export function probeOpfs(options = {}) {
  if (options.force) opfsProbe = null;
  if (opfsProbe) return opfsProbe;
  opfsProbe = (async () => {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return { ok: false, reason: 'no-opfs' };
    let spool = null;
    try {
      spool = await opfsSpool('probe');
      await spool.append(new Uint8Array([1, 2, 3, 4]));
      await spool.seal();
      let seen = 0;
      for await (const chunk of spool.read()) seen += chunk.length;
      if (seen !== 4) return { ok: false, reason: 'read-back-mismatch' };
      // The one place per session that is known to have a usable OPFS, so
      // the one place to collect spools an earlier page left behind.
      // Deliberately NOT awaited: a download must never wait on
      // housekeeping, and `sweepOpfsSpools()` never rejects.
      void sweepOpfsSpools();
      return { ok: true, reason: null };
    } catch (err) {
      return { ok: false, reason: err?.name === 'SecurityError' ? 'opfs-blocked' : 'opfs-unusable' };
    } finally {
      await spool?.dispose().catch(() => {});
    }
  })();
  return opfsProbe;
}

/** @type {Promise<{ ok: boolean, reason: string|null }>|null} */
let nodeProbe = null;

/**
 * Can this environment spool to a temp file? Looks like a Node runtime
 * AND actually manages one round trip -- a bundler's `process` shim can
 * claim `versions.node` in a browser, where `import('node:fs/promises')`
 * then fails, and finding that out at download time rather than at probe
 * time would mean a failed download instead of a heap fallback.
 *
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, reason: string|null }>}
 */
export function probeNodeFs(options = {}) {
  if (options.force) nodeProbe = null;
  if (nodeProbe) return nodeProbe;
  nodeProbe = (async () => {
    if (typeof process === 'undefined' || !process.versions?.node) return { ok: false, reason: 'no-node-fs' };
    let spool = null;
    try {
      spool = await nodeSpool('probe');
      await spool.append(new Uint8Array([1, 2, 3, 4]));
      await spool.seal();
      let seen = 0;
      for await (const chunk of spool.read()) seen += chunk.length;
      return seen === 4 ? { ok: true, reason: null } : { ok: false, reason: 'read-back-mismatch' };
    } catch {
      return { ok: false, reason: 'node-fs-unusable' };
    } finally {
      await spool?.dispose().catch(() => {});
    }
  })();
  return nodeProbe;
}

/**
 * Which backend this environment gets, probed once. A temp file (Node)
 * first, then OPFS (a browser), then the heap.
 *
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ backend: 'opfs'|'node'|'memory', reason: string|null }>}
 */
export async function probeSpoolBackend(options = {}) {
  const node = await probeNodeFs(options);
  if (node.ok) return { backend: 'node', reason: null };
  const opfs = await probeOpfs(options);
  if (opfs.ok) return { backend: 'opfs', reason: null };
  // Both reasons matter when neither worked; the one that explains the
  // environment is whichever probe got furthest than "not here at all".
  return { backend: 'memory', reason: opfs.reason === 'no-opfs' && node.reason !== 'no-node-fs' ? node.reason : opfs.reason };
}

/**
 * @param {'opfs'|'node'|'memory'} backend
 * @returns {(name: string) => Promise<Spool>}
 */
export function spoolFactory(backend) {
  if (backend === 'opfs') return (name) => opfsSpool(name);
  if (backend === 'node') return (name) => nodeSpool(name);
  return async () => memorySpool(); // the heap has nothing to name

}
