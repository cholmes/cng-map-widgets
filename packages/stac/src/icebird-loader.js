// @cngeo/stac -- icebird, loaded when an Iceberg table is first opened.
//
// icebird (https://github.com/hyparam/icebird, MIT) is hyparam's Apache
// Iceberg client for JavaScript. It reads a table's metadata, its manifests
// and its Parquet data files over HTTP range requests, which is exactly the
// no-server shape every other @cngeo reader has. This package uses it for
// the Iceberg parts and does the geospatial parts itself.
//
// WHY esm.sh AND NOT jsdelivr's `+esm`, against the grain of
// extract-core/src/cdn.js and raster-core/src/cdn.js: this module needs four
// icebird modules, not one -- the package entry plus three deeper ones (see
// ICEBIRD_MODULES). jsdelivr's `+esm` endpoint rollup-bundles each entry
// separately, so four `+esm` URLs would be four copies of icebird's internals
// on one page. esm.sh serves each module on its own and rewrites every
// internal import to a shared, exactly pinned sibling URL, so the four
// entries share ONE icebird graph and ONE hyparquet.
//
// ONE HYPARQUET, honestly: that shared hyparquet is icebird's own pin
// (1.34.1), which is NOT the 1.33.0 that @cngeo/extract-core pins. A page
// that opens an Iceberg table *and* downloads GeoParquet through
// extract-core therefore runs two hyparquet copies -- about 90 KB gz the
// second time, with no identity problem (nothing crosses the boundary but
// plain rows and plain objects). The cure, for a page that minds, is the
// injection seam below: hand in an icebird built against the hyparquet the
// page already has, and nothing is fetched here at all.

import { CngError } from '@cngeo/spec';

/** icebird's version, pinned exactly. Bump it and re-run the patch check (src/icebird-patches/README.md). */
export const ICEBIRD_VERSION = '0.10.0';

const ESM = `https://esm.sh/icebird@${ICEBIRD_VERSION}`;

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

/** The exact URLs the browser path fetches. */
export const ICEBIRD_URLS = Object.freeze(Object.keys(ICEBIRD_MODULES).map((path) => (path ? `${ESM}/${path}` : ESM)));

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
    const paths = Object.keys(ICEBIRD_MODULES);
    const attempt = Promise.all(paths.map((path) => importer(path ? `${ESM}/${path}` : ESM)))
      .then((mods) => {
        /** @type {Record<string, any>} */
        const flat = {};
        paths.forEach((path, i) => {
          for (const name of ICEBIRD_MODULES[path]) flat[name] = mods[i]?.[name];
        });
        const missing = ICEBIRD_REQUIRED_EXPORTS.filter((name) => typeof flat[name] !== 'function');
        if (missing.length) {
          throw new CngError(`icebird@${ICEBIRD_VERSION} from ${ESM} has no ${missing.join(', ')}.`, 'ICEBERG_READER_UNAVAILABLE', {
            retryable: false,
            context: { missing, urls: ICEBIRD_URLS },
          });
        }
        return flat;
      })
      .catch((cause) => {
        if (cause instanceof CngError) throw cause;
        throw new CngError(`Couldn't load the Iceberg reader (icebird@${ICEBIRD_VERSION}) from ${ESM}.`, 'NETWORK', {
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
