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

let injected = null;
let loading = null;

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

/** Undo `setIcebergModules`. */
export function clearIcebergModules() {
  injected = null;
  loading = null;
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
