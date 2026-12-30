// @cngeo/maplibre -- `@cngeo/stac`'s Iceberg reader, loaded when the first
// Iceberg layer is added.
//
// Same shape, and the same reason, as `timeline-loader.js`: a static import
// would make every page that uses this package -- for a search box, a layer
// panel -- resolve `@cngeo/stac` (and `@cngeo/extract-core`, which it imports)
// or fail to load at all, for a widget it does not show. So the `iceberg`
// renderer and `IcebergControl` ask for it here, and only a page that shows
// an Iceberg table has to be able to resolve it.
//
// It is a first-party package, so the specifier is bare: the page's import
// map (or a bundler) resolves it. A host can hand it in instead -- and a
// bundled host should, since `import('@cngeo/stac')` is one module graph it
// probably already has.
//
// What is NOT lazy about it: icebird. `@cngeo/stac` loads that itself, from
// its own pinned URL, the first time a table is opened (see
// `packages/stac/src/icebird-loader.js`). Importing `@cngeo/stac` fetches no
// Iceberg code at all.

import { CngError } from '@cngeo/spec';

/** What this package uses of `@cngeo/stac`'s Iceberg half. */
export const ICEBERG_REQUIRED_EXPORTS = Object.freeze(['openIcebergTable', 'openIcebergTableWith', 'resolveIcebergInput']);

/**
 * What a WORKING-COPY layer (`source.copy`) additionally needs, and where
 * each part comes from. Two modules, because a copy is half format and half
 * engine: `@cngeo/stac` knows how to read an Iceberg table into batches, and
 * `@cngeo/extract-core` is where a copy is held, queried and accounted for.
 *
 * DEVIATION from the brief, deliberate: these are NOT added to
 * `ICEBERG_REQUIRED_EXPORTS`. That list is what `setIcebergModules()`
 * *demands*, and a page (or a test) that draws an ordinary Iceberg layer and
 * never asks for a copy would then be refused a module set that is perfectly
 * sufficient for what it does. A copy layer fails instead at the moment it is
 * added, named and coded, which is the same arrangement every other lazy part
 * of this package has.
 */
export const ICEBERG_COPY_EXPORTS = Object.freeze(['icebergCopySource']);

/** What this package uses of `@cngeo/extract-core`'s `working-copy.js`. */
export const COPY_ENGINE_EXPORTS = Object.freeze([
  'fillWorkingCopy',
  'queryCopy',
  'coversBbox',
  'createCopyDefinition',
  'copyRowAt',
  'copyGeometryAt',
]);

let injected = null;
let loading = null;
let injectedEngine = null;
let loadingEngine = null;

/**
 * Supply `@cngeo/stac` instead of having it imported: `import * as stac from
 * '@cngeo/stac'; setIcebergModules(stac)`.
 * @param {object} mod
 */
export function setIcebergModules(mod) {
  const missing = ICEBERG_REQUIRED_EXPORTS.filter((name) => typeof mod?.[name] !== 'function');
  if (missing.length) {
    throw new CngError(`setIcebergModules() was not given @cngeo/stac: it has no ${missing.join(', ')}.`, 'ICEBERG_READER_UNAVAILABLE', {
      retryable: false,
      context: { missing },
    });
  }
  injected = mod;
}

/**
 * Supply `@cngeo/extract-core` instead of having it imported. A bundled host
 * that already has the package should: `import * as core from
 * '@cngeo/extract-core'; setCopyEngineModules(core)`.
 * @param {object} mod
 */
export function setCopyEngineModules(mod) {
  const missing = COPY_ENGINE_EXPORTS.filter((name) => typeof mod?.[name] !== 'function');
  if (missing.length) {
    throw new CngError(`setCopyEngineModules() was not given @cngeo/extract-core: it has no ${missing.join(', ')}.`, 'ICEBERG_READER_UNAVAILABLE', {
      retryable: false,
      context: { missing },
    });
  }
  injectedEngine = mod;
}

/** Undo `setIcebergModules` and `setCopyEngineModules`. */
export function clearIcebergModules() {
  injected = null;
  loading = null;
  injectedEngine = null;
  loadingEngine = null;
}

/**
 * `@cngeo/stac`'s exports. Concurrent callers share one import; a failure is
 * not remembered, so the next add tries again. A page with no `@cngeo/stac`
 * in its import map fails HERE, when the layer is added -- not at load, and
 * not on a page with no Iceberg layer.
 * @returns {Promise<object>}
 */
export function loadIcebergReader() {
  if (injected) return Promise.resolve(injected);
  if (!loading) {
    const attempt = import(/* @vite-ignore */ '@cngeo/stac').catch((cause) => {
      throw new CngError(
        'An Iceberg layer is read by @cngeo/stac, which could not be loaded. A page with one needs "@cngeo/stac" (and the packages it imports) in its import map, or setIcebergModules().',
        'ICEBERG_READER_UNAVAILABLE',
        { cause, context: { module: '@cngeo/stac' } },
      );
    });
    loading = attempt;
    attempt.catch(() => {
      if (loading === attempt) loading = null;
    });
  }
  return loading;
}

/**
 * `@cngeo/extract-core`'s exports, for the copy engine. Same arrangement as
 * `loadIcebergReader`: concurrent callers share one import, and a failure is
 * not remembered.
 * @returns {Promise<object>}
 */
export function loadCopyEngine() {
  if (injectedEngine) return Promise.resolve(injectedEngine);
  if (!loadingEngine) {
    const attempt = import(/* @vite-ignore */ '@cngeo/extract-core').catch((cause) => {
      throw new CngError(
        'An Iceberg layer with a working copy holds its rows through @cngeo/extract-core, which could not be loaded. A page with one needs "@cngeo/extract-core" in its import map, or setCopyEngineModules().',
        'ICEBERG_READER_UNAVAILABLE',
        { cause, context: { module: '@cngeo/extract-core' } },
      );
    });
    loadingEngine = attempt;
    attempt.catch(() => {
      if (loadingEngine === attempt) loadingEngine = null;
    });
  }
  return loadingEngine;
}

/**
 * Everything a working-copy Iceberg layer needs, from both modules, as one
 * object: `icebergCopySource` from `@cngeo/stac` and the copy engine from
 * `@cngeo/extract-core`.
 *
 * Fails when either half is missing, at the moment a copy layer is added --
 * not at page load, and not on a page whose Iceberg layers take the ordinary
 * read-per-view path.
 * @returns {Promise<object>}
 */
export async function loadIcebergCopy() {
  const [stac, engine] = await Promise.all([loadIcebergReader(), loadCopyEngine()]);
  const missing = ICEBERG_COPY_EXPORTS.filter((name) => typeof stac?.[name] !== 'function');
  if (missing.length) {
    throw new CngError(
      `This build of @cngeo/stac cannot take a working copy of an Iceberg table: it has no ${missing.join(', ')}.`,
      'ICEBERG_READER_UNAVAILABLE',
      { retryable: false, context: { missing, module: '@cngeo/stac' } },
    );
  }
  return { ...engine, ...stac };
}
