// @cngeo/format-gpkg -- pinned sql.js CDN URL + a test-injection seam, the
// same pattern extract-core/src/cdn.js uses for hyparquet-writer (design
// doc §4.2). sql.js's `dist/sql-wasm.js` is a UMD/Emscripten factory, not
// native ESM, but jsdelivr's `+esm` endpoint wraps it into one (measured:
// `export { Module, default }`, the factory as `default` -- see
// experiments/e10-heavy-formats/RESULTS.md). `locateFile` below then
// points the factory at the *same* pinned version's `dist/` so it fetches
// the matching `.wasm` binary, exactly sql.js's documented browser usage.
//
// DEVIATION (documented, same reason as extract-core/src/cdn.js): plain
// Node ESM cannot `import()` an absolute https: URL, so this package's
// tests inject the npm-installed `sql.js` (a devDependency) via
// `setSqlJsModule` instead of exercising this CDN path directly.
export const CDN = {
  sqlJs: 'https://cdn.jsdelivr.net/npm/sql.js@1.13.0/+esm',
  sqlJsWasmBase: 'https://cdn.jsdelivr.net/npm/sql.js@1.13.0/dist/',
  // The OPFS path (GitHub issue #3 step 2). Imported by the worker shim,
  // not by this module: `opfs-worker-source.js` builds a same-origin blob
  // worker that `import()`s this exact URL, because a cross-origin script
  // cannot be a `new Worker(url)` target (design doc §4.4 rule 6). The
  // `.wasm` beside it is fetched by sqlite-wasm itself, as
  // `new URL('sqlite3.wasm', import.meta.url)` -- i.e. from this same
  // pinned version's `dist/`, so the JS and the wasm can never be
  // mismatched.
  sqliteWasm: 'https://cdn.jsdelivr.net/npm/@sqlite.org/sqlite-wasm@3.54.1-build1/dist/index.mjs',
};

/** Measured (experiments/e10-heavy-formats/RESULTS.md): sql-wasm.wasm
 *  659,806 bytes raw / 321,893 gzip -9; sql-wasm.js glue 48,788 / 17,352.
 *  Rounded for the UI label. This is the FALLBACK path's weight -- see
 *  `APPROX_BYTES_OPFS` and `APPROX_BYTES_UNPROBED`. */
export const APPROX_BYTES = { min: 330_000, max: 345_000, estimate: 339_000 };

/** Measured 2026-11-30, same method (`gzip -9` of the published files):
 *  `@sqlite.org/sqlite-wasm@3.54.1-build1`'s `dist/sqlite3.wasm` 879,084
 *  bytes raw / 406,595 gzip, `dist/index.mjs` 656,872 / 178,587 -- 585,182
 *  min+gz together, plus this plugin's own few KB. About 1.7x the sql.js
 *  path, which is the price of flat memory. Rounded for the UI label. */
export const APPROX_BYTES_OPFS = { min: 580_000, max: 600_000, estimate: 586_000 };

/** What the lazy descriptor advertises BEFORE `probeGpkgPath()` has run
 *  and settled which payload will be fetched: the sql.js figure as the
 *  floor, the sqlite-wasm figure as both the ceiling and the estimate
 *  (OPFS is available in every current Chromium and Firefox, so it is
 *  the common case). */
export const APPROX_BYTES_UNPROBED = { min: APPROX_BYTES.min, max: APPROX_BYTES_OPFS.max, estimate: APPROX_BYTES_OPFS.estimate };

/** @type {{ sqliteUrl?: string, spawnWorker?: (() => Worker)|null }} */
let opfsOverrides = {};

/**
 * Point the OPFS path at your own sqlite-wasm, or at your own worker.
 *
 * The seam every other lazily-loaded dependency in this repo has (design
 * doc §4.2; `setSqlJsModule` below, extract-core's `setHyparquetModules`,
 * `@cngeo/stac`'s `setMinisearchModules`, `@cngeo/maplibre`'s
 * `setDeckModules`/`setPmtilesModules`). Without it the OPFS path's CDN
 * URL was reachable only by constructing `createGpkgOpfsFormat({
 * sqliteUrl })` by hand and registering it eagerly -- so a host that
 * self-hosts sqlite-wasm, or a page whose CSP allows only same-origin
 * scripts, could not use the lazy descriptor at all.
 *
 * It cannot take a *module* the way `setSqlJsModule` does: sqlite-wasm
 * has to be instantiated inside the worker that owns the sync access
 * handles, and a module object cannot cross `postMessage`. A URL the
 * worker will `import()` is the closest equivalent; `spawnWorker`
 * replaces the blob shim outright, for a host that builds its own worker.
 *
 * Call it before the first `probeGpkgPath()`/`load()`. Both honour it, as
 * does `createGpkgOpfsFormat()`'s own default.
 *
 * @param {{ sqliteUrl?: string, spawnWorker?: (() => Worker)|null }} [modules]
 */
export function setSqliteWasmModules(modules = {}) {
  opfsOverrides = { ...opfsOverrides, ...modules };
}

export function clearSqliteWasmModules() {
  opfsOverrides = {};
}

/** The sqlite-wasm URL the OPFS worker should import: an injected one, or
 *  the pinned CDN default. */
export function resolveSqliteUrl() {
  return opfsOverrides.sqliteUrl ?? CDN.sqliteWasm;
}

/** An injected worker factory, or null to use the blob shim. */
export function resolveWorkerFactory() {
  return opfsOverrides.spawnWorker ?? null;
}

/** @type {any} */
let testOverride = null;

/** Supply an already-initialized sql.js module ({ Database }) in place of
 *  the dynamic CDN import -- used by this package's own tests and
 *  available to a host that already loads sql.js for its own reasons. */
export function setSqlJsModule(mod) {
  testOverride = mod;
}

export function clearSqlJsModule() {
  testOverride = null;
}

let sqlJsPromise = null;
/** Lazily loads and initializes sql.js, returning `{ Database }`. */
export async function loadSqlJs() {
  if (testOverride) return testOverride;
  if (!sqlJsPromise) {
    sqlJsPromise = import(/* @vite-ignore */ CDN.sqlJs).then((mod) => {
      const initSqlJs = mod.default ?? mod;
      return initSqlJs({ locateFile: (file) => CDN.sqlJsWasmBase + file });
    });
  }
  return sqlJsPromise;
}
