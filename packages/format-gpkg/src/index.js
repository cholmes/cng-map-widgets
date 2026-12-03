// @cngeo/format-gpkg -- public entry point.
//
// Two ways to use this package, matching extract-core's registry seam
// (design doc §3.4, amended for lazy loading):
//
//   // Lazy (recommended for a page that only sometimes needs GeoPackage):
//   import { registerLazyFormat } from '@cngeo/extract-core';
//   import { gpkgFormatDescriptor } from '@cngeo/format-gpkg';
//   registerLazyFormat(gpkgFormatDescriptor);
//   // The wasm fetches only once a `download()` for format: 'gpkg'
//   // actually runs -- not when this module is imported, and not when
//   // it's registered.
//
//   // Eager (already have sql.js loaded, or want it loaded up front):
//   import { registerFormat } from '@cngeo/extract-core';
//   import { createGpkgFormat } from '@cngeo/format-gpkg';
//   import initSqlJs from 'sql.js'; // or your own bundler-resolved import
//   registerFormat(createGpkgFormat(await initSqlJs()));
//
// TWO PATHS, one format id. `load()` probes for OPFS first (GitHub issue
// #3 step 2):
//
//   - OPFS available (a dedicated worker can open a
//     `FileSystemSyncAccessHandle` -- every current Chromium and Firefox,
//     with no COOP/COEP headers needed because the VFS is
//     `opfs-sahpool`): `opfs-writer.js`, where SQLite writes pages to
//     real storage as it goes. `streaming: true`, `memoryFactor: 0`:
//     bounded by the sink, not by memory.
//   - no OPFS (a private window, an older browser, Node): today's
//     `gpkg-writer.js` sql.js path, unchanged, `memoryFactor: 2.9`.
//
// WHY THE DESCRIPTOR STAYS CONSERVATIVE UNTIL PROBED. extract-core reads
// a format's `capabilities.memoryFactor` from whichever object it has:
// the loaded plugin once `resolveFormat()` has run, the lazy descriptor
// before that (`estimate.js`). The registry has no way to express
// "capabilities known only after an async probe", and the smallest
// correct answer is not to add one: the descriptor declares the FALLBACK
// path's numbers, which can only ever under-promise, and the loaded
// plugin -- the authority for every `download()` -- declares what the
// probe actually chose.
//
// A UI that shows an estimate BEFORE the first download would otherwise
// see the ~341 MiB sql.js ceiling even in a browser that can stream, so
// `probeGpkgPath()` is exported: call it once at startup (it costs one
// short-lived worker and no wasm at all) and it updates this descriptor
// in place -- `capabilities`, `streaming` and `approxBytes` -- so
// `formats()` and `estimate()` report the path that will really run.
// `load()` awaits the same cached probe, so calling it is an
// optimization, never a correctness requirement.

export const VERSION = '0.5.0';

export { createGpkgFormat, SQLJS_CAPABILITIES } from './gpkg-writer.js';
export { estimateGpkgBytes } from './gpkg-schema.js';
export {
  CDN,
  APPROX_BYTES,
  APPROX_BYTES_OPFS,
  APPROX_BYTES_UNPROBED,
  loadSqlJs,
  setSqlJsModule,
  clearSqlJsModule,
  setSqliteWasmModules,
  clearSqliteWasmModules,
  resolveSqliteUrl,
} from './cdn.js';
export { geojsonToWkb, gpkgGeometryBlob, wkbTypeName } from './wkb.js';
export {
  createGpkgOpfsFormat,
  probeOpfsSahPool,
  spawnBlobWorker,
  verifySqliteWasmLoads,
  OPFS_CAPABILITIES,
  VFS_DIR_PREFIX,
  DEFAULT_CHUNK_BYTES,
  EXPORT_FALLBACK_MAX_BYTES,
} from './opfs-writer.js';
export { gpkgOpfsWorkerSource } from './opfs-worker-source.js';
export { SAH_HEADER_OFFSET_DATA, SQLITE_HEADER_BYTES, sahHeaderName, isSqliteHeader, sqliteDbSize } from './sah-file.js';

import { createGpkgFormat, SQLJS_CAPABILITIES } from './gpkg-writer.js';
import { estimateGpkgBytes } from './gpkg-schema.js';
import { loadSqlJs, APPROX_BYTES, APPROX_BYTES_OPFS, APPROX_BYTES_UNPROBED } from './cdn.js';
import { createGpkgOpfsFormat, probeOpfsSahPool, verifySqliteWasmLoads, OPFS_CAPABILITIES } from './opfs-writer.js';

/** @type {Promise<{ path: 'opfs'|'sqljs', reason: string|null }>|null} */
let probePromise = null;

/**
 * Which of the two paths this environment will use, probed once and
 * cached. Updates `gpkgFormatDescriptor` in place as a side effect, so a
 * format picker and `estimate()` see the real numbers.
 *
 * Never rejects: every refusal is a `reason` beside `path: 'sqljs'`.
 *
 * @param {{ force?: boolean, spawnWorker?: () => Worker, timeoutMs?: number }} [options]
 * @returns {Promise<{ path: 'opfs'|'sqljs', reason: string|null }>}
 */
export function probeGpkgPath(options = {}) {
  if (options.force) probePromise = null;
  if (!probePromise) {
    // Captured so a probe superseded by `force: true` cannot write its
    // (stale) answer onto the descriptor after the newer one landed.
    const mine = probeOpfsSahPool(options).then((res) => {
      const decided = res.ok ? { path: /** @type {const} */ ('opfs'), reason: null } : { path: /** @type {const} */ ('sqljs'), reason: res.reason };
      if (probePromise === mine) applyProbe(decided);
      return decided;
    });
    probePromise = mine;
  }
  return probePromise;
}

/** @param {{ path: 'opfs'|'sqljs', reason: string|null }} decided */
function applyProbe(decided) {
  const opfs = decided.path === 'opfs';
  gpkgFormatDescriptor.streaming = opfs;
  gpkgFormatDescriptor.capabilities = opfs ? OPFS_CAPABILITIES : SQLJS_CAPABILITIES;
  gpkgFormatDescriptor.approxBytes = opfs ? APPROX_BYTES_OPFS : APPROX_BYTES;
  gpkgFormatDescriptor.path = decided.path;
  gpkgFormatDescriptor.pathReason = decided.reason;
}

/**
 * A ready-made `LazyFormatDescriptor` (extract-core's
 * `registerLazyFormat` shape) for the `gpkg` format id. `load()` resolves
 * to a `FormatPlugin` for whichever path `probeGpkgPath()` chose -- the
 * OPFS worker where it can, sql.js otherwise (from the pinned CDN URL in
 * cdn.js, or from `setSqlJsModule`'s injection, for this package's own
 * tests).
 *
 * `streaming`, `capabilities` and `approxBytes` are *mutable* and
 * describe the conservative sql.js path until the probe settles -- see
 * this module's doc comment for why that is the smallest correct way to
 * express a capability known only after an async probe. `path` is
 * `'unprobed'` until then.
 */
export const gpkgFormatDescriptor = {
  id: 'gpkg',
  label: 'GeoPackage',
  extension: 'gpkg',
  mediaType: 'application/geopackage+sqlite3',
  streaming: false,
  capabilities: SQLJS_CAPABILITIES,
  approxBytes: APPROX_BYTES_UNPROBED,
  /** `'unprobed'` | `'opfs'` | `'sqljs'` -- not part of extract-core's
   *  descriptor contract; read it to show a user which path is in play. */
  path: 'unprobed',
  /** Why the sql.js path was chosen, when it was (`'no-opfs'`,
   *  `'no-sync-access-handle'`, `'async-sah-close'`, ...). */
  pathReason: null,
  // Shared with both plugins, so the descriptor's estimate and the loaded
  // plugin's can never disagree -- and still pure JS (no wasm needed to
  // model bytes-per-row), as `LazyFormatDescriptor.estimateBytes` requires.
  estimateBytes: estimateGpkgBytes,
  async load() {
    const decided = await probeGpkgPath();
    if (decided.path === 'opfs') {
      // The capability probe loads no wasm -- its answer is what decides
      // which wasm to fetch -- so "a worker can open a sync access
      // handle" and "a worker can import sqlite-wasm" are two different
      // questions, and a page can answer yes to the first and no to the
      // second: a CSP that allows `worker-src blob:` while blocking the
      // CDN, or a CDN that is down.
      //
      // That gap has to close HERE rather than at `open()`. extract-core
      // derives the ceiling from the capabilities of the plugin `load()`
      // resolved (download.js: `resolveFormat` first, `effectiveCeiling`
      // after), so returning the streaming plugin and failing later would
      // let a download past a gate that would have refused it -- an
      // over-promise collected at the worst moment. Falling back before
      // returning cannot: whatever this resolves is what the gate reads.
      const loadable = await verifySqliteWasmLoads();
      if (loadable.ok) return createGpkgOpfsFormat();
      // Record the demotion on the descriptor too, so a UI that showed
      // the streaming ceiling stops doing so.
      applyProbe({ path: 'sqljs', reason: loadable.reason });
      probePromise = Promise.resolve({ path: 'sqljs', reason: loadable.reason });
    }
    const SQL = await loadSqlJs();
    return createGpkgFormat(SQL);
  },
};
