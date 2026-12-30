// @cngeo/stac -- icebird, loaded when an Iceberg table is first opened.
//
// icebird (https://github.com/hyparam/icebird, MIT) is hyparam's Apache
// Iceberg client for JavaScript. It reads a table's metadata, its manifests
// and its Parquet data files over HTTP range requests, which is exactly the
// no-server shape every other @cngeo reader has. This package uses it for
// the Iceberg parts and does the geospatial parts itself.
//
// WHY A COMMITTED BUNDLE, against the grain of extract-core/src/cdn.js and
// raster-core/src/cdn.js (which load from pinned CDN URLs): this module
// needs five icebird modules, not one -- the package entry plus four deeper
// ones (see ICEBIRD_MODULES) -- and loading those as separate CDN modules
// meant 40 requests and a third-party CDN on the load path of every page
// that opens a table. `../vendor/icebird.js` is those five modules as ONE
// ES module, built by tools/build-icebird-bundle.mjs (the same arrangement
// as @cngeo/maplibre's deck.gl bundle), committed, and served from wherever
// this package is served. `npm run check:icebird` holds it to a fresh build.
//
// ONE HYPARQUET: the bundle does NOT contain hyparquet. It imports it (and
// hyparquet-compressors) from the exact jsdelivr URLs @cngeo/extract-core
// pins in its src/cdn.js, so a page that opens an Iceberg table *and* reads
// GeoParquet through extract-core shares one hyparquet module instance --
// the browser's module cache sees the same absolute URLs from both. The
// build FAILS on a version mismatch between icebird's hyparquet and
// extract-core's pin, which is what keeps them in step. The injection seam
// below remains for Node (no network imports) and for a bundled host that
// already carries its own icebird.

import { CngError } from '@cngeo/spec';

/** icebird's version, pinned exactly (the bundle is built from it). Bump it,
 * rebuild (`npm run build:icebird`) and re-run the patch check
 * (src/icebird-patches/README.md). */
export const ICEBIRD_VERSION = '0.10.0';

/** The one URL the browser path imports: the committed icebird bundle. */
export const ICEBIRD_BUNDLE_URL = new URL('../vendor/icebird.js', import.meta.url).href;

/**
 * The icebird modules this package imports, and what it takes from each.
 *
 * `icebergMetadata`, `icebergManifests` and `urlResolver` are icebird's
 * public API. The other three are deeper -- `icebird/src/*.js` is in
 * icebird's own `exports` map, so they are reachable, but they are not the
 * documented surface. They are what makes a bbox-pruned, row-limited read
 * possible at all: `readDataFile` reads ONE data file (with Iceberg field-id
 * mapping, row-group selection and delete handling), so this package can
 * choose which files to open from the manifests' geometry bounds. The
 * documented alternative, `icebergDataSource` + `icebergQuery`, has no way to
 * be told "these files only" -- measured 2026-12-03, a `SELECT geometry FROM t
 * LIMIT 10` over the 20,000-row hilbert_sorted fixture read all 495 KB of the
 * table, where the per-file path reads 58 KB of one file for 500 features.
 */
export const ICEBIRD_MODULES = Object.freeze({
  // In the bundle these five are flattened onto one module; the keys here
  // are icebird's own module paths, which is what the bundle's entry
  // (tools/build-icebird-bundle.mjs) imports and what `setIcebirdModules`'s
  // Node example below imports. Keep the three lists in step.
  '': ['icebergMetadata', 'icebergManifests', 'urlResolver'],
  'src/read.js': ['readDataFile'],
  // Iceberg writes a 64-bit snapshot id as a bare JSON number, and
  // `JSON.parse` turns 7026158470797148354 into 7026158470797148000 -- a
  // snapshot that does not exist. icebird's own parser keeps such a literal
  // as a BigInt, and `openIcebergTableWith` uses it for a dropped file.
  'src/json.js': ['parseIcebergJson'],
  'src/manifest.js': ['splitManifestEntries'],
  // `readParquetMetadata` is what makes a bbox read affordable on a big
  // table: the footer carries a per-ROW-GROUP geometry bbox (native Parquet
  // GeospatialStatistics), so a view can be narrowed inside a file and not
  // only between files. Measured on the 58-million-row FIRMS testbed table:
  // a Bay Area box went from 17.8 MB to 1.2 MB.
  'src/fetch.js': ['fetchDeleteMaps', 'readParquetMetadata'],
});

/** Every name `loadIcebird()` resolves, flattened -- what `setIcebirdModules` must supply. */
export const ICEBIRD_REQUIRED_EXPORTS = Object.freeze(Object.values(ICEBIRD_MODULES).flat());

/** The exact URLs the browser path fetches: the bundle, nothing else. */
export const ICEBIRD_URLS = Object.freeze([ICEBIRD_BUNDLE_URL]);

/** @type {Record<string, any>|null} */
let injected = null;
let loading = null;

/**
 * Supply icebird instead of having it fetched -- a bundled host that already
 * has it (and its hyparquet), or Node, which has no network imports:
 *
 * ```js
 * import * as icebird from 'icebird';
 * import { readDataFile } from 'icebird/src/read.js';
 * import { splitManifestEntries } from 'icebird/src/manifest.js';
 * import { fetchDeleteMaps, readParquetMetadata } from 'icebird/src/fetch.js';
 * import { parseIcebergJson } from 'icebird/src/json.js';
 * setIcebirdModules({ ...icebird, readDataFile, splitManifestEntries, fetchDeleteMaps, readParquetMetadata, parseIcebergJson });
 * ```
 *
 * All of `ICEBIRD_REQUIRED_EXPORTS` has to be in there. `parseIcebergJson`
 * and `readParquetMetadata` are NOT re-exported from the `icebird` package
 * root, so the spread alone does not supply them and a call missing either
 * throws before the first table is opened.
 *
 * Call it once, before the first `openIcebergTable()`.
 * @param {Record<string, any>} mods
 */
export function setIcebirdModules(mods) {
  const missing = ICEBIRD_REQUIRED_EXPORTS.filter((name) => typeof mods?.[name] !== 'function');
  if (missing.length) {
    throw new CngError(`setIcebirdModules() was not given icebird: it has no ${missing.join(', ')}.`, 'ICEBERG_READER_UNAVAILABLE', {
      retryable: false,
      context: { missing },
    });
  }
  injected = mods;
}

/** Undo `setIcebirdModules`. */
export function clearIcebirdModules() {
  injected = null;
  loading = null;
}

const importModule = (url) => import(/* @vite-ignore */ url);

/**
 * icebird's functions, as one flat object. Concurrent callers share one load;
 * a failure is not remembered, so the next call tries again.
 * @param {{ importer?: (url: string) => Promise<any> }} [options] `importer` is a test seam:
 *   plain Node ESM cannot `import()` an absolute https URL.
 * @returns {Promise<Record<string, any>>}
 */
export function loadIcebird(options = {}) {
  if (injected) return Promise.resolve(injected);
  if (!loading) {
    const importer = options.importer ?? importModule;
    const attempt = importer(ICEBIRD_BUNDLE_URL)
      .then((mod) => {
        /** @type {Record<string, any>} */
        const flat = {};
        for (const name of ICEBIRD_REQUIRED_EXPORTS) flat[name] = mod?.[name];
        const missing = ICEBIRD_REQUIRED_EXPORTS.filter((name) => typeof flat[name] !== 'function');
        if (missing.length) {
          throw new CngError(
            `The icebird bundle at ${ICEBIRD_BUNDLE_URL} has no ${missing.join(', ')} -- rebuild it with \`npm run build:icebird\`.`,
            'ICEBERG_READER_UNAVAILABLE',
            {
              retryable: false,
              context: { missing, urls: ICEBIRD_URLS },
            },
          );
        }
        return flat;
      })
      .catch((cause) => {
        if (cause instanceof CngError) throw cause;
        throw new CngError(`Couldn't load the Iceberg reader (icebird@${ICEBIRD_VERSION}) from ${ICEBIRD_BUNDLE_URL}.`, 'NETWORK', {
          cause,
          context: { urls: ICEBIRD_URLS },
        });
      });
    loading = attempt;
    attempt.catch(() => {
      if (loading === attempt) loading = null;
    });
  }
  return loading;
}
