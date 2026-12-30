// @cngeo/stac -- an Apache Iceberg table, read in the browser.
//
// One class, `IcebergTable`, over icebird (MIT, hyparam). It answers the four
// questions a map widget has about a published table, in the order they cost
// money:
//
//   1. `snapshots` / `schema()` / `rowCount()` -- ONE read of metadata.json
//      (~10 KB). Time travel, column names and types, row and file counts per
//      commit: all of it is in that file.
//   2. `files()` -- the manifests (a few tens of KB). Each data file with its
//      row count, byte size and, for the geometry column, the BOUNDING BOX
//      Iceberg v3 writers put in the manifest. No data file is opened.
//   3. `features()` -- the data files that the view's bbox cannot rule out,
//      read in order, stopped at `limit`. A file whose manifest bbox misses
//      the view is never opened at all.
//   4. ...and it says so: `complete` is false, with `reason`, whenever what
//      came back is a sample rather than the answer. A widget that prints
//      "4,183 features" when the table holds 11 million is lying, and the
//      only thing this reader can do about it is refuse to let the caller
//      not know.
//
// WHY A TABLE IS NEVER READ WHOLE: measured against the 20,000-row
// `hilbert_sorted` fixture on 2026-12-03, icebird's documented query path
// (`icebergDataSource` + `icebergQuery`, `SELECT geometry FROM t LIMIT 10`)
// read all 495 KB of the table -- it has no way to be told which files to
// open. This class drives `readDataFile` per file instead: 500 features from
// the same table cost one request and 58 KB.
//
// Not here: writing, catalogs (REST, Glue, S3 Tables), row-level SQL. A
// browser map reads static files; `icebird` itself has the rest if you need it.

import { CngError } from '@cngeo/spec';
// The WKB decoder `@cngeo/extract-core` already uses for GeoParquet, rather
// than `@cngeo/spec`'s, which is polygons only. It covers Point, MultiPoint,
// Polygon and MultiPolygon; a pre-v3 table whose binary column holds a
// LINESTRING is refused (below) rather than half-drawn.
import { decodeWkbGeometry } from '@cngeo/extract-core';
import { loadIcebird } from './icebird-loader.js';
import { locationPrefix, patchedResolver } from './icebird-patches/index.js';
import { bboxToCrs, crsOfGeoType, lonLatTransform, projectBox, reprojectGeometry, unwrapViewBbox } from './iceberg-crs.js';

/** Features one `features()` call returns when the caller names no limit. */
export const DEFAULT_FEATURE_LIMIT = 5000;

/**
 * Compressed bytes one `features()` call will pull from the columns it reads,
 * before it stops and says it stopped.
 *
 * A row limit is NOT a byte limit, and on some real tables it is no
 * protection at all. The Portolan testbed's `unosat-pakistan-flood-2025` is
 * 45 rows in 554 MB: every row group holds ONE row of 14.6 MB. Asking it for
 * 20 features asks for 20 row groups -- about 292 MB compressed, several
 * times that once decoded into GeoJSON -- and measured on 2026-12-03 that
 * killed Node with `Reached heap limit` after 100 s, which in a browser is
 * the tab. The budget is what makes such a table openable: it reads what it
 * can afford, draws that, and says so.
 *
 * 32 MiB is about what a map view may reasonably cost over a network a user
 * is waiting on. Raise it with `features({ maxBytes })` or an `iceberg`
 * LayerSpec's `source.maxBytes`; `Infinity` turns it off.
 */
export const DEFAULT_BYTE_BUDGET = 32 * 1024 * 1024;

/**
 * How long a snapshot's SPLIT manifest entries stay cached.
 *
 * This is a memory bound, not a freshness one, and it cannot reveal a new
 * commit: `icebergManifests` is called with `this.metadata`, the document read
 * once when the table was opened, so an expiry here re-walks the same
 * manifest-list of the same snapshots. The bytes do not even move -- the
 * resolver caches every `.avro`/`.json` range for the table's lifetime -- so
 * what an expiry repeats is the parse. An open table is a view of one metadata
 * document by design; a commit made since is seen by opening it again, which
 * is what `close()` says too.
 */
export const CACHE_TTL_MS = 2 * 60 * 1000;

const digits = /^\d+$/;

function invalid(message, context) {
  return new CngError(message, 'ICEBERG_INVALID_URL', { retryable: false, context });
}

/**
 * Split a metadata.json URL into the table root and the file name. icebird
 * addresses a table that way, joining them as `<table>/metadata/<file>`.
 * Returns null for a URL that is not in that layout -- which every Iceberg
 * writer produces.
 * @param {unknown} url
 * @returns {{ tableUrl: string, metadataFileName: string }|null}
 */
export function splitMetadataUrl(url) {
  if (typeof url !== 'string' || !url || url.includes('?') || url.includes('#')) return null;
  const match = url.match(/^(https?:\/\/.+)\/metadata\/([^/]+\.metadata\.json(?:\.gz)?)$/i);
  if (!match) return null;
  return { tableUrl: match[1], metadataFileName: match[2] };
}

/** A number from a snapshot summary, or null when the writer left it out. */
function summaryCount(summary, key) {
  const value = Number(summary?.[key]);
  return summary?.[key] != null && Number.isFinite(value) ? value : null;
}

const asNumber = (v) => (typeof v === 'bigint' ? Number(v) : Number(v));

/**
 * Column names a pre-v3 table keeps its geometry in. Iceberg gained a native
 * `geometry` type in format-version 3; before that a geometry column is a
 * `binary` column holding WKB, by a convention the table cannot state. So a
 * binary column with one of these names -- or the one a STAC document's
 * `table:primary_geometry` names, which is the only authority there is -- is
 * read as WKB rather than refused. It is a guess, and `schema().geometry`
 * says so: `encoding: 'wkb'`, against `'native'` for a real geo type.
 */
export const WKB_COLUMN_NAMES = Object.freeze(['geometry', 'geom', 'wkb_geometry', 'the_geom', 'geography', 'shape']);

/** A column's Iceberg type as text; a struct/list/map is an object, so its kind stands in. */
function typeLabel(type) {
  return typeof type === 'string' ? type : (type?.type ?? '');
}

/**
 * The bounding box of a GeoJSON geometry, in the geometry's own coordinates.
 * @param {any} geometry
 * @returns {[number, number, number, number]|null}
 */
export function geometryBbox(geometry) {
  if (!geometry) return null;
  if (Array.isArray(geometry.geometries)) {
    return geometry.geometries.reduce((box, member) => {
      const next = geometryBbox(member);
      if (!next) return box;
      if (!box) return next;
      return [Math.min(box[0], next[0]), Math.min(box[1], next[1]), Math.max(box[2], next[2]), Math.max(box[3], next[3])];
    }, null);
  }
  if (!Array.isArray(geometry.coordinates)) return null;
  let xmin = Infinity;
  let ymin = Infinity;
  let xmax = -Infinity;
  let ymax = -Infinity;
  const visit = (coords) => {
    if (typeof coords[0] === 'number') {
      xmin = Math.min(xmin, coords[0]);
      xmax = Math.max(xmax, coords[0]);
      ymin = Math.min(ymin, coords[1]);
      ymax = Math.max(ymax, coords[1]);
      return;
    }
    for (const part of coords) visit(part);
  };
  visit(geometry.coordinates);
  return xmin === Infinity ? null : [xmin, ymin, xmax, ymax];
}

/**
 * The first `rows` rows of a list of row ranges.
 * @param {Array<[number, number]>} ranges
 * @param {number} rows
 * @returns {Array<[number, number]>}
 */
export function clipRanges(ranges, rows) {
  if (!Number.isFinite(rows) || rows <= 0) return ranges;
  const out = [];
  let left = rows;
  for (const [from, to] of ranges) {
    if (left <= 0) break;
    const take = Math.min(to - from, left);
    out.push([from, from + take]);
    left -= take;
  }
  return out;
}

/** Do two `[xmin, ymin, xmax, ymax]` boxes touch? */
export function boxesIntersect(a, b) {
  return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3]);
}

/**
 * An Iceberg geometry bound from a manifest entry's `lower_bounds` /
 * `upper_bounds`: a point, serialised as little-endian float64 x, y (then z, m
 * when the column has them). Returns null when the writer published none, or
 * published something this cannot read -- in which case the file is kept, the
 * way every conservative pruning rule in these packages keeps what it cannot
 * rule out.
 * @param {Array<{key: number, value: Uint8Array}>|undefined} bounds
 * @param {number} fieldId
 */
export function decodeGeoBound(bounds, fieldId) {
  const found = (bounds ?? []).find((entry) => Number(entry?.key) === fieldId);
  const value = found?.value;
  if (!(value instanceof Uint8Array) || value.byteLength < 16) return null;
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  const x = view.getFloat64(0, true);
  const y = view.getFloat64(8, true);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}


/**
 * A manifest entry's lower/upper geometry bound as an `[xmin, ymin, xmax,
 * ymax]` box, or null when there is nothing prunable there.
 *
 * `lower.x > upper.x` does NOT mean a writer swapped them: Iceberg v3 defines
 * it as a bound that WRAPS THE ANTIMERIDIAN (a file holding features at both
 * 179°E and 179°W). `Math.min`/`Math.max` would turn that into its
 * complement -- a box covering everything BUT the file's data -- and prune
 * away exactly the files a view of Fiji or Chukotka needs. So the x extent is
 * unprunable there and the whole box is dropped, which keeps the file.
 * Latitude never wraps, so y is still normalised.
 * @param {[number, number]|null} lower
 * @param {[number, number]|null} upper
 */
export function boundsToBox(lower, upper) {
  if (!lower || !upper) return null;
  if (lower[0] > upper[0]) return null;
  return [lower[0], Math.min(lower[1], upper[1]), upper[0], Math.max(lower[1], upper[1])];
}

/**
 * The row ranges of a data file whose geometry could be inside `bbox`, from
 * the file footer's native Parquet GeospatialStatistics -- a per-row-group
 * bounding box that DuckDB and every other GeoParquet 2.0 writer publishes
 * for a `GEOMETRY` column. Adjacent surviving groups are merged, so a
 * clustered file becomes one or two ranges.
 *
 * Returns null when there is nothing to prune by (no statistics, or no
 * column that carries them), which means "read the whole file" -- the same
 * conservative answer every other pruning step here gives when it cannot
 * rule something out.
 *
 * @param {any} metadata A parquet `FileMetaData`.
 * @param {string} column The geometry column's name, as the TABLE names it.
 * @param {[number, number, number, number]} bbox In the table's own CRS.
 * @param {{ maxBytes?: number, columns?: string[], allowOverBudget?: boolean,
 *   maxRows?: number }} [options] `maxRows` is for a read with NO bbox, where
 *   the rows wanted are the first ones: the walk stops once that many are
 *   planned, so groups past it are neither charged for nor reported as the
 *   budget stopping the read.
 * @returns {{ ranges: Array<[number, number]>, groups: number, groupsTotal: number, bytes: number, budgetStopped: boolean }|null}
 */
export function rowRangesForBbox(metadata, column, bbox, options = {}) {
  const groups = metadata?.row_groups;
  if (!Array.isArray(groups) || !groups.length) return null;
  const budget = Number.isFinite(options.maxBytes) ? options.maxBytes : Infinity;
  // "Always take the first group, however big" is about the READ, not about
  // each file: a 13-file table whose every group is 14.6 MB would otherwise
  // be allowed 13 of them (measured: 80 MB against a 48 MB budget).
  const allowOverBudget = options.allowOverBudget !== false;
  const wanted = Array.isArray(options.columns) && options.columns.length ? new Set(options.columns) : null;
  // The parquet column that carries geometry statistics. Prefer one whose
  // name is the table's -- a rename since the file was written would make
  // the names differ -- and otherwise take the one that has them, since a
  // file with two geometry columns and a rename is beyond what a bounding
  // box should guess at.
  const pathOf = (col) => (col?.meta_data?.path_in_schema ?? []).join('.');
  const statsOf = (col) => col?.meta_data?.geospatial_statistics?.bbox;
  const withStats = (groups[0].columns ?? []).filter((col) => statsOf(col));
  const chosen = withStats.find((col) => pathOf(col) === column) ?? (withStats.length === 1 ? withStats[0] : null);
  // With no statistics there is nothing to prune BY, but there is still a
  // budget to keep: the groups are then all of them, in order.
  if (!chosen && budget === Infinity) return null;
  const path = chosen ? pathOf(chosen) : null;
  /** Compressed bytes of the columns this read will actually fetch. */
  const bytesOf = (group) =>
    (group.columns ?? []).reduce((sum, col) => {
      const top = (col?.meta_data?.path_in_schema ?? [])[0];
      if (wanted && !wanted.has(top)) return sum;
      return sum + Number(col?.meta_data?.total_compressed_size ?? 0);
    }, 0);

  // With no bbox the rows wanted are the FIRST ones, so planning stops as
  // soon as enough row groups are covered. Without this the plan charged the
  // budget for groups `clipRanges` then threw away, and a read bounded by its
  // ROW limit reported `budgetStopped: true` and a bytes reason.
  const maxRows = Number.isFinite(options.maxRows) && options.maxRows > 0 ? options.maxRows : Infinity;

  /** @type {Array<[number, number]>} */
  const ranges = [];
  let rowStart = 0;
  let kept = 0;
  let keptRows = 0;
  let bytes = 0;
  let budgetStopped = false;
  for (const group of groups) {
    const rows = Number(group.num_rows) || 0;
    const rowEnd = rowStart + rows;
    const box = path ? statsOf((group.columns ?? []).find((col) => pathOf(col) === path)) : null;
    const usable =
      box &&
      [box.xmin, box.ymin, box.xmax, box.ymax].every((v) => typeof v === 'number' && Number.isFinite(v)) &&
      // xmin > xmax is an ANTIMERIDIAN-WRAPPED bound, not a broken one (the
      // same convention as a manifest's, see `boundsToBox`). Comparing it as
      // an ordinary box reads it as its own complement and drops a group that
      // really is in view, so it is treated as unprunable and kept.
      box.xmin <= box.xmax;
    // A group with no usable statistics cannot be ruled out, so it is kept.
    const inView = !bbox || !usable || boxesIntersect([box.xmin, box.ymin, box.xmax, box.ymax], bbox);
    if (inView) {
      const cost = bytesOf(group);
      // Always take the first one, however big: a table whose every row
      // group is bigger than the budget should still show a feature, with
      // the truth beside it. After that, stop at the budget.
      if ((kept > 0 || !allowOverBudget) && bytes + cost > budget) {
        budgetStopped = true;
        break;
      }
      bytes += cost;
      kept += 1;
      keptRows += rows;
      const last = ranges[ranges.length - 1];
      if (last && last[1] === rowStart) last[1] = rowEnd;
      else ranges.push([rowStart, rowEnd]);
      // Enough rows for the caller's limit: stop PLANNING, so nothing beyond
      // it is charged to the budget. Not a budget stop -- the limit bound it.
      if (keptRows >= maxRows) {
        rowStart = rowEnd;
        break;
      }
    }
    rowStart = rowEnd;
  }
  return { ranges, groups: kept, groupsTotal: groups.length, bytes, budgetStopped };
}

/** A declared Iceberg type that cannot become a feature property. */
const NESTED_TYPE = /^(map|struct|list)\b/i;

/**
 * Only scalars become feature properties: a struct or a list would bloat the
 * GeoJSON source and MapLibre cannot match on one anyway. A BigInt is kept as
 * one here; `settleIntegers` decides what the whole column becomes.
 */
function toPropertyValue(value) {
  if (value === null || value === undefined) return undefined;
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'bigint') return value;
  if (type === 'number') return Number.isFinite(value) ? value : undefined;
  if (value instanceof Date) return value.toISOString();
  return undefined;
}

/**
 * Turn each column's BigInts into numbers -- unless one value in the column is
 * past the safe integer range, in which case every value in it becomes a
 * string, so no id is silently rounded and the column has one type for a
 * MapLibre expression. (AGENTS.md pitfall 5: one BigInt anywhere also makes
 * `JSON.stringify` throw, which a GeoJSON source would hit -- and MapLibre's
 * own worker serializer throws "can't serialize object of type bigint",
 * which is how the progressive draw below was caught handing it raw rows.)
 *
 * `unsafeColumns` is a Set shared across the batches of ONE read: a column
 * found unsafe in the third batch must make the first batch's values strings
 * too, or the column has two types in one source.
 * @param {any[]} features
 * @param {string[]} columns
 * @param {Set<string>} [unsafeColumns]
 */
export function settleIntegers(features, columns, unsafeColumns) {
  const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
  for (const name of columns) {
    const unsafe =
      unsafeColumns?.has(name) ||
      features.some(({ properties }) => {
        const value = properties[name];
        return typeof value === 'bigint' && (value > MAX_SAFE || value < -MAX_SAFE);
      });
    if (unsafe) unsafeColumns?.add(name);
    for (const { properties } of features) {
      const value = properties[name];
      if (typeof value === 'bigint') properties[name] = unsafe ? String(value) : Number(value);
      else if (unsafe && typeof value === 'number' && Number.isInteger(value)) properties[name] = String(value);
    }
  }
}

/**
 * How much of the END of a data file counts as "the footer" for caching. A
 * parquet footer is the last few KB, but hyparquet asks for a generous tail
 * (and then the page index beside it), and icebird's `readDataFile` re-reads
 * that tail on EVERY call -- once per row range, per file, per read. One MiB
 * is well past any real footer and far short of a data page.
 */
const TAIL_CACHE_BYTES = 1024 * 1024;

/**
 * A resolver that counts requests and bytes, and caches what is worth caching.
 *
 * Two kinds of read are held:
 *   - a whole `.avro`/`.json` file (the manifest list, the manifests, the
 *     metadata): small, read repeatedly, and immutable for a commit;
 *   - the TAIL of any other file -- a data file's parquet footer. Both this
 *     class and icebird re-read it, so without this a follow-view pan pays
 *     for every selected file's footer again on every read.
 *
 * Data pages are never cached: they are the bytes the budget exists to bound.
 *
 * A SHORT read -- fewer bytes back than the range asked for -- is never
 * cached. `icebird-patches/short-reads.js` retries exactly that case, and a
 * cache that answered the retry with the same short slice would make the
 * retry pointless.
 *
 * The caches are handed in rather than closed over so the table can drop
 * them: see `close()` and the manifest TTL in `_loadManifests`.
 * @param {{ sources: Map<string, Promise<any>>, slices: Map<string, Promise<ArrayBuffer>> }} caches
 */
function instrumentedResolver(base, stats, caches = { sources: new Map(), slices: new Map() }) {
  const { sources, slices } = caches;
  const whole = (path) => /\.(avro|json)(\.gz)?(\?|$)/i.test(path);
  return {
    ...base,
    reader(path, byteLength) {
      const open = async () => {
        const source = await base.reader(path, byteLength);
        const size = Number(source.byteLength ?? byteLength);
        /**
         * Is this range worth holding on to? Keyed by PATH as well as range,
         * because the cache outlives the reader: one `features()` call opens
         * a reader per file and icebird opens its own beside it.
         */
        const tailFrom = size - TAIL_CACHE_BYTES;
        const holdable = (start, end) =>
          whole(path) ||
          // `size > TAIL_CACHE_BYTES` matters: without it every byte of a file
          // smaller than the window counts as its tail, and the cache would
          // hold DATA PAGES -- the bytes the budget exists to bound -- and
          // answer a second read of a small file from memory.
          (Number.isFinite(size) && size > TAIL_CACHE_BYTES && Number(start) >= tailFrom && (end == null || Number(end) >= tailFrom));
        return {
          ...source,
          slice(start, end) {
            const key = `${path}#${start}:${end ?? ''}`;
            const keep = holdable(start, end);
            const held = keep ? slices.get(key) : undefined;
            if (held) return held;
            const read = Promise.resolve(source.slice(start, end)).then((buffer) => {
              stats.requests += 1;
              stats.bytes += buffer.byteLength ?? 0;
              // A short answer is the one `short-reads.js` retries. Holding it
              // would hand the retry the same short bytes for ever.
              if (keep && end != null && (buffer.byteLength ?? 0) < Number(end) - Number(start) && slices.get(key) === read) slices.delete(key);
              return buffer;
            });
            if (keep) {
              slices.set(key, read);
              read.catch(() => {
                if (slices.get(key) === read) slices.delete(key);
              });
            }
            return read;
          },
        };
      };
      // Only the small immutable files share a READER; a data file's reader is
      // opened per call, because the byte length a caller passes differs
      // between them and a stale one would read the footer in the wrong place.
      if (!whole(path)) return open();
      let opened = sources.get(path);
      if (!opened) {
        opened = open();
        sources.set(path, opened);
        opened.catch(() => {
          if (sources.get(path) === opened) sources.delete(path);
        });
      }
      return opened;
    },
  };
}

/**
 * Open an Iceberg table for reading. One HTTP request: its metadata.json.
 *
 * @param {string} url The table's `metadata.json`, e.g.
 *   `https://host/path/table/metadata/v4.metadata.json`. It must sit in a
 *   `metadata/` folder under the table root, which is the layout every
 *   Iceberg writer produces and the one icebird addresses.
 * @param {Object} [options]
 * @param {Record<string, string>} [options.crsDefinitions] proj4 definitions by EPSG code, for a
 *   projected table (see `iceberg-crs.js`). @cngeo/maplibre passes the UTM families it already has.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<IcebergTable>}
 */
export async function openIcebergTable(url, options = {}) {
  const split = splitMetadataUrl(url);
  if (!split) {
    throw invalid(`An Iceberg table is opened from its metadata.json: an http(s) URL ending in /metadata/<file>.metadata.json. Got ${JSON.stringify(url)}`, { url });
  }
  const icebird = await loadIcebird();
  const stats = { requests: 0, bytes: 0 };
  const caches = { sources: new Map(), slices: new Map() };
  const { resolver, rebase } = patchedResolver(instrumentedResolver(icebird.urlResolver(), stats, caches), split.tableUrl);
  let metadata;
  try {
    metadata = await icebird.icebergMetadata({ tableUrl: split.tableUrl, metadataFileName: split.metadataFileName, resolver });
  } catch (cause) {
    // icebird reports a failed fetch as a bare "fail", which tells a user
    // nothing about a catalog whose documents are published ahead of its
    // tables -- the commonest state of a catalog being built. One ranged GET
    // on the FAILURE path only turns that into the actual reason.
    throw new CngError(`The Iceberg table metadata at ${url} could not be read: ${await explainFetchFailure(url, cause, options)}`, 'ICEBERG_READ_FAILED', {
      cause,
      context: { url },
    });
  }
  // Only now is `location` known, which is what the rebase patch needs.
  rebase.from = locationPrefix(metadata);
  return new IcebergTable({ url, ...split, metadata, icebird, resolver, stats, caches, options });
}

/**
 * An `IcebergTable` over metadata and a resolver the caller already has --
 * the dropped-file path. `iceberg-local.js` builds both from the `File`
 * objects a user dropped, so a table folder on someone's disk reads with no
 * upload and no server; a dropped metadata.json whose `location` is an
 * http(s) URL reads its manifests and data files from there.
 *
 * The local patches are applied here too, around the resolver given, so a
 * table whose recorded `location` is `s3://…` still maps onto `tableUrl`.
 * `metadataText` is preferred over `metadata` when both are given, and it is
 * what `localIcebergSource` returns: a metadata document that went through
 * `JSON.parse` has already lost its 64-bit snapshot ids to double precision
 * (`7026158470797148354` -> `...148000`, a snapshot the table does not
 * have), so the text is re-parsed here with icebird's own BigInt-preserving
 * parser.
 * @param {{ metadata?: Record<string, any>, metadataText?: string|null, tableUrl: string, resolver: any, url?: string }} parts
 * @param {Object} [options] As `openIcebergTable`.
 */
export async function openIcebergTableWith({ metadata, metadataText, tableUrl, resolver: given, url }, options = {}) {
  const icebirdModules = await loadIcebird();
  if (typeof metadataText === 'string' && metadataText) {
    try {
      metadata = icebirdModules.parseIcebergJson(metadataText);
    } catch (cause) {
      throw invalid(`That Iceberg metadata document could not be parsed: ${cause?.message ?? cause}`, { url });
    }
  }
  if (!metadata || typeof metadata !== 'object' || !metadata['format-version']) {
    throw invalid('openIcebergTableWith() needs parsed Iceberg table metadata (a metadata.json document).', { url });
  }
  const icebird = icebirdModules;
  const stats = { requests: 0, bytes: 0 };
  const caches = { sources: new Map(), slices: new Map() };
  const { resolver, rebase } = patchedResolver(instrumentedResolver(given, stats, caches), tableUrl);
  rebase.from = locationPrefix(metadata);
  return new IcebergTable({
    url: url ?? `${tableUrl}/metadata/(dropped)`,
    tableUrl,
    metadataFileName: null,
    metadata,
    icebird,
    resolver,
    stats,
    caches,
    options,
  });
}

/**
 * Why a read of `url` failed, in words: the HTTP status when the server
 * answered, "blocked by the browser (CORS, or the host is unreachable)" when
 * fetch itself threw, and the original message when the request succeeded
 * and something else went wrong.
 * @param {string} url
 * @param {unknown} cause
 * @param {{ fetch?: typeof fetch, signal?: AbortSignal }} [options]
 */
async function explainFetchFailure(url, cause, options = {}) {
  const doFetch = options.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') return String(cause?.message ?? cause);
  try {
    const response = await doFetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: options.signal });
    const detail = String(cause?.message ?? cause);
    if (response.status === 404) return `the server answered 404 — the catalog may list a table whose files are not published yet (${detail})`;
    if (!response.ok) return `the server answered ${response.status} (${detail})`;
    return detail;
  } catch {
    return `the request was blocked or the host could not be reached — a CORS header or a network failure, not an Iceberg problem (${String(cause?.message ?? cause)})`;
  }
}

export class IcebergTable {
  /** @param {any} parts Built by `openIcebergTable`; not a public constructor. */
  constructor({ url, tableUrl, metadataFileName, metadata, icebird, resolver, stats, caches, options }) {
    /** The metadata.json URL it was opened from. */
    this.url = url;
    /** The table root URL. */
    this.tableUrl = tableUrl;
    this.metadataFileName = metadataFileName;
    /** The raw table metadata, for anything this class does not expose. */
    this.metadata = metadata;
    this.formatVersion = Number(metadata['format-version']) || null;
    this.location = typeof metadata.location === 'string' ? metadata.location : null;
    this._icebird = icebird;
    this._resolver = resolver;
    this._stats = stats;
    /** The resolver's own read caches, so `close()` can let go of them. */
    this._caches = caches ?? { sources: new Map(), slices: new Map() };
    this._options = options ?? {};
    /** @type {Map<string, Promise<any>>} snapshot id (or '') -> manifests */
    this._manifests = new Map();
    /** @type {Map<string, Promise<any>>} data file path -> its parquet footer */
    this._footers = new Map();
    /** @type {Map<string, any>} */
    this._transforms = new Map();
    /** @type {Array<any>|null} `snapshots`, built once: the metadata never changes. */
    this._snapshotList = null;
    this._closed = false;
  }

  /** True once `close()` has been called. Reads still work; they pay again. */
  get closed() {
    return this._closed;
  }

  /**
   * The table's current snapshot id, as a decimal string, or null.
   *
   * A NEGATIVE id is null: the Iceberg spec writes `current-snapshot-id: -1`
   * for a table that has no snapshot at all (an empty v1 table), and carrying
   * that through would ask the manifests for snapshot `-1n`.
   */
  get currentSnapshotId() {
    const id = this.metadata['current-snapshot-id'];
    if (id === null || id === undefined) return null;
    const text = String(id);
    return digits.test(text) ? text : null;
  }

  /**
   * Every snapshot, newest first: what a time-travel picker shows. All of it
   * comes from metadata.json, so this costs nothing beyond `open()`.
   *
   * `rows` is the LIVE row count: a merge-on-read writer hides rows with
   * position deletes and leaves them in `total-records`, so the live count is
   * `total-records` minus `total-position-deletes`. An equality delete hides
   * rows by value and the summary cannot say how many, so `total-records`
   * stands in there. Each count is null when the writer published no summary.
   * @returns {Array<{id: string, timestamp: string|null, operation: string|null, rows: number|null, files: number|null, current: boolean, schemaId: number|null, sequence: number}>}
   */
  get snapshots() {
    // Built once and kept: a panel reads this getter on every render, and
    // `rowCount()`/`features()` read it per call, over metadata that cannot
    // change for the life of the table.
    if (this._snapshotList) return this._snapshotList;
    const current = this.currentSnapshotId;
    const list = (this.metadata.snapshots ?? []).map((snapshot) => {
      const total = summaryCount(snapshot.summary, 'total-records');
      const positionDeletes = summaryCount(snapshot.summary, 'total-position-deletes') ?? 0;
      const equalityDeletes = summaryCount(snapshot.summary, 'total-equality-deletes') ?? 0;
      const committed = Number(snapshot['timestamp-ms']);
      return {
        id: String(snapshot['snapshot-id']),
        timestamp: Number.isFinite(committed) ? new Date(committed).toISOString() : null,
        operation: snapshot.summary?.operation ?? null,
        rows: total !== null && equalityDeletes === 0 ? total - positionDeletes : total,
        files: summaryCount(snapshot.summary, 'total-data-files'),
        current: current !== null && String(snapshot['snapshot-id']) === current,
        schemaId: snapshot['schema-id'] ?? null,
        sequence: Number(snapshot['sequence-number']) || 0,
      };
    });
    this._snapshotList = list.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? '') || b.sequence - a.sequence);
    return this._snapshotList;
  }

  /**
   * The snapshot id a read will use: the one asked for when the table still
   * has it, else the current one. A stale pin -- a STAC document naming a
   * snapshot a re-upload dropped -- must not turn a readable table into an
   * error, so it is ignored rather than refused.
   * @param {string|number|bigint|null|undefined} wanted
   * @returns {string|null}
   */
  resolveSnapshotId(wanted) {
    if (wanted === null || wanted === undefined || wanted === '') return this.currentSnapshotId;
    const id = String(wanted);
    if (!digits.test(id)) return this.currentSnapshotId;
    const known = (this.metadata.snapshots ?? []).some((s) => String(s['snapshot-id']) === id);
    return known ? id : this.currentSnapshotId;
  }

  /**
   * The schema a snapshot was written with -- a table can change its columns,
   * and each snapshot names its own schema by id. A snapshot that names none,
   * a format-v1 table, and an id the table does not have all give the current
   * schema.
   * @param {string|number|null} [snapshotId]
   */
  rawSchema(snapshotId) {
    const id = this.resolveSnapshotId(snapshotId);
    if (id !== null) {
      const snapshot = (this.metadata.snapshots ?? []).find((s) => String(s['snapshot-id']) === id);
      const schemaId = snapshot?.['schema-id'];
      const found = schemaId === undefined || schemaId === null ? null : (this.metadata.schemas ?? []).find((s) => s['schema-id'] === schemaId);
      if (found) return found;
    }
    const currentId = this.metadata['current-schema-id'];
    return (this.metadata.schemas ?? []).find((s) => s['schema-id'] === currentId) ?? this.metadata.schema ?? { fields: [] };
  }

  /**
   * What a snapshot's columns are, and which of them is geometry.
   *
   * `geometry` is the primary geometry column: the one named in
   * `options.geometryColumn` when the snapshot has it, else the first
   * `geometry`/`geography` column in schema order. `crs` is what the type
   * declares, normalised, with an Iceberg type that names none read as
   * `OGC:CRS84` -- which is what the spec says it means.
   * @param {Object} [options]
   * @param {string|number|null} [options.snapshotId]
   * @param {string} [options.geometryColumn]
   */
  schema(options = {}) {
    const raw = this.rawSchema(options.snapshotId);
    const fields = (raw.fields ?? []).map((field) => ({
      id: field.id ?? null,
      name: field.name,
      type: typeLabel(field.type),
      required: Boolean(field.required),
      crs: crsOfGeoType(typeLabel(field.type)),
    }));
    const geometries = fields.filter((f) => f.crs !== null).map((f) => ({ ...f, encoding: 'native' }));
    // Only when the table declares no geo type at all: a v3 table that has
    // one is never second-guessed, and a stray `binary` column named `shape`
    // beside a real geometry column stays an ordinary column.
    const wkb = geometries.length
      ? []
      : fields
          .filter((f) => /^(binary|fixed)/i.test(f.type) && (f.name === options.geometryColumn || WKB_COLUMN_NAMES.includes(f.name.toLowerCase())))
          .map((f) => ({ ...f, crs: 'OGC:CRS84', encoding: 'wkb' }));
    const candidates = [...geometries, ...wkb];
    const geometry = candidates.find((f) => f.name === options.geometryColumn) ?? candidates[0] ?? null;
    return {
      schemaId: raw['schema-id'] ?? null,
      fields,
      geometry,
      geometryColumns: candidates.map((f) => f.name),
    };
  }

  /** The row count of a snapshot from its summary, or null. A table with deletes may hold fewer. */
  rowCount(snapshotId) {
    const id = this.resolveSnapshotId(snapshotId);
    return this.snapshots.find((s) => s.id === id)?.rows ?? null;
  }

  /** Requests and bytes this table has pulled from object storage so far. */
  get stats() {
    return { requests: this._stats.requests, bytes: this._stats.bytes };
  }

  /** Forget the manifest-list and manifest bytes the resolver is holding. */
  _dropManifestCaches() {
    for (const map of [this._caches.sources, this._caches.slices]) {
      for (const key of [...map.keys()]) if (/\.avro(\.gz)?(#|\?|$)/i.test(key)) map.delete(key);
    }
  }

  async _loadManifests(snapshotId) {
    const key = snapshotId ?? '';
    let held = this._manifests.get(key);
    if (held && Date.now() - held.at > CACHE_TTL_MS) {
      this._manifests.delete(key);
      held = undefined;
      // The resolver's own cache has to go with it, or the TTL buys nothing:
      // re-decoding the SAME avro bytes can never reveal a new commit. Only
      // the manifest files are dropped; a data file's footer is immutable
      // (its path names one written file) and is kept.
      this._dropManifestCaches();
    }
    if (!held) {
      const promise = (async () => {
        const manifests = await this._icebird.icebergManifests({
          metadata: this.metadata,
          resolver: this._resolver,
          ...(snapshotId ? { snapshotId: BigInt(snapshotId) } : {}),
        });
        return this._icebird.splitManifestEntries(manifests);
      })();
      held = { at: Date.now(), promise };
      this._manifests.set(key, held);
      promise.catch(() => {
        if (this._manifests.get(key) === held) this._manifests.delete(key);
      });
    }
    try {
      return await held.promise;
    } catch (cause) {
      if (cause instanceof CngError) throw cause;
      throw new CngError(`The manifests of ${this.url} could not be read: ${cause?.message ?? cause}`, 'ICEBERG_READ_FAILED', { cause, context: { url: this.url } });
    }
  }

  /**
   * The data files of a snapshot, in manifest (= scan) order, each with what
   * the manifest says about it. The manifests are read; no data file is
   * opened.
   *
   * `bbox` is the geometry column's bounding box IN THE TABLE'S OWN CRS, from
   * the manifest's `lower_bounds`/`upper_bounds`, or null when the writer
   * published none -- in which case the file can never be pruned and is
   * always read.
   * @param {Object} [options]
   * @param {string|number|null} [options.snapshotId]
   * @param {string} [options.geometryColumn]
   * @returns {Promise<{ files: Array<{url: string, rows: number, bytes: number, bbox: [number,number,number,number]|null}>, rows: number, hasDeletes: boolean }>}
   */
  async files(options = {}) {
    const snapshotId = this.resolveSnapshotId(options.snapshotId);
    const { geometry } = this.schema({ snapshotId, geometryColumn: options.geometryColumn });
    const { dataEntries, deleteEntries } = await this._loadManifests(snapshotId);
    // ONLY a native v3 geo type has geometry bounds in its manifest. For a
    // pre-v3 table the geometry is a `binary` column read as WKB by
    // convention (`schema()` says `encoding: 'wkb'`), and Iceberg truncates a
    // binary column's bounds as BYTES -- so the first 16 of them are the head
    // of a WKB blob, not two float64s. Decoding them yields denormals near
    // zero: every file's box lands at 0/0, a view bbox prunes all of them,
    // `extent()` frames the map on the Gulf of Guinea, and the read reports
    // `complete: true`. A null bbox is the honest answer -- the file is kept
    // and never pruned, which is what every other unreadable bound does here.
    const bounded = geometry?.id != null && geometry.encoding === 'native';
    const files = dataEntries.map((entry) => {
      const file = entry.data_file;
      const lower = bounded ? decodeGeoBound(file.lower_bounds, geometry.id) : null;
      const upper = bounded ? decodeGeoBound(file.upper_bounds, geometry.id) : null;
      return {
        url: file.file_path,
        rows: asNumber(file.record_count) || 0,
        bytes: asNumber(file.file_size_in_bytes) || 0,
        bbox: boundsToBox(lower, upper),
        entry,
      };
    });
    return {
      files: files.map(({ entry: _entry, ...rest }) => rest),
      entries: files,
      rows: files.reduce((sum, f) => sum + f.rows, 0),
      hasDeletes: deleteEntries.length > 0,
    };
  }

  /**
   * `[w, s, e, n]` in lon/lat covering every data file of a snapshot, from
   * the manifests' own bounds -- so a map can frame a table before reading a
   * row of it. Null when no file publishes bounds (an iceberg-go `geography`
   * column is one: it publishes none), or when the table's CRS cannot be
   * turned into lon/lat.
   *
   * It costs the manifests, which `features()` reads anyway and which are
   * cached per snapshot, so asking for both is one round of reads.
   * @param {{ snapshotId?: string|number|null, geometryColumn?: string }} [options]
   */
  async extent(options = {}) {
    const snapshotId = this.resolveSnapshotId(options.snapshotId);
    const { geometry } = this.schema({ snapshotId, geometryColumn: options.geometryColumn });
    if (!geometry) return null;
    const { files } = await this.files({ snapshotId, geometryColumn: options.geometryColumn });
    // Every box here is already `xmin <= xmax`: `boundsToBox` drops an
    // antimeridian-wrapped bound rather than inverting it, so this union
    // cannot emit a box's complement as the table's extent.
    const boxes = files.map((f) => f.bbox).filter(Boolean);
    if (!boxes.length) return null;
    const box = boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
    let transform = null;
    try {
      transform = await this._transformFor(geometry.crs);
    } catch {
      return null; // a CRS we cannot draw: `features()` is where that is reported
    }
    // Sampled along the edges, not corner to corner: a conic projection
    // curves them, and this box is what a map is framed on.
    return transform ? projectBox(box, (p) => transform.forward(p)) : box;
  }

  /**
   * A data file's parquet footer, read once for the life of the table.
   *
   * A file's path names ONE written file, so its footer cannot change: a
   * follow-view pan that re-reads the same files should not pay for their
   * footers again (icebird's `readDataFile` re-reads the tail itself, which
   * the resolver's tail cache covers). Dropped by `close()`.
   * @param {{ file_path: string, file_size_in_bytes?: number|bigint }} dataFile
   */
  _footerOf(dataFile) {
    const path = dataFile.file_path;
    let held = this._footers.get(path);
    if (!held) {
      held = (async () => {
        const source = await this._resolver.reader(path, asNumber(dataFile.file_size_in_bytes) || undefined);
        return this._icebird.readParquetMetadata(source);
      })();
      this._footers.set(path, held);
      held.catch(() => {
        if (this._footers.get(path) === held) this._footers.delete(path);
      });
    }
    return held;
  }

  async _transformFor(crs) {
    const key = String(crs ?? '');
    if (!this._transforms.has(key)) {
      this._transforms.set(key, await lonLatTransform(crs, { crsDefinitions: this._options.crsDefinitions }));
    }
    return this._transforms.get(key);
  }

  /**
   * Read features of a snapshot as GeoJSON in lon/lat, reading as little as
   * the request allows.
   *
   * The order of work, and what each step costs:
   *   1. the manifests, once per snapshot (cached for `CACHE_TTL_MS`; see
   *      there for why that is a memory bound and not a freshness one);
   *   2. drop every data file whose manifest bbox cannot touch `bbox`
   *      -- zero requests, and the one thing that makes a huge table usable;
   *   3. read the surviving files one at a time, in scan order, only the
   *      geometry column and `fields`, and STOP at `limit`. A file is opened
   *      only if the limit has not been reached, so a 2,000-file table
   *      typically costs two or three file reads.
   *
   * `complete` is false when what came back is not everything that matches:
   * the limit cut it, or a file could not be ruled in or out. `reason` says
   * which. Show it; a count drawn from a sample is not the table's count.
   *
   * @param {Object} [options]
   * @param {[number, number, number, number]} [options.bbox] `[w, s, e, n]` in lon/lat. Files that
   *   cannot touch it are not opened; rows outside it are dropped.
   * @param {number} [options.limit] Features, not rows. Default `DEFAULT_FEATURE_LIMIT`.
   * @param {string|number|null} [options.snapshotId] Time travel. An unknown id reads the current snapshot.
   * @param {string} [options.geometryColumn]
   * @param {string[]} [options.fields] Attribute columns to carry as feature properties. A name the
   *   snapshot does not have is reported in `missingFields`, not an error: a schema can evolve.
   * @param {AbortSignal} [options.signal]
   * @param {(features: any[]) => void|boolean|Promise<void|boolean>} [options.onFeatures]
   *   Called with each file's features as they arrive, and AWAITED: resolve
   *   `false` to stop the read there, which makes `complete` false and says so
   *   in `reason`.
   */
  async features(options = {}) {
    // Taken HERE, before the manifests: a first read's cost IS the manifest
    // read plus the data files, and that is the number a UI shows for a first
    // draw. Capturing it after `files()` reported a first draw as cheap as a
    // cached one.
    const before = { ...this._stats };
    const signal = options.signal;
    const stop = () => {
      if (signal?.aborted) throw new CngError('Iceberg read cancelled', 'CANCELLED', { retryable: false });
    };
    stop();
    const snapshotId = this.resolveSnapshotId(options.snapshotId);
    const { fields: schemaFields, geometry } = this.schema({ snapshotId, geometryColumn: options.geometryColumn });
    if (!geometry) {
      throw new CngError(
        `This Iceberg table has no geometry or geography column${options.geometryColumn ? ` named "${options.geometryColumn}"` : ''}, and no binary column named like one, so there is nothing to draw. Its columns: ${schemaFields.map((f) => f.name).join(', ')}`,
        'ICEBERG_NO_GEOMETRY',
        {
          retryable: false,
          context: { url: this.url, columns: schemaFields.map((f) => f.name) },
        },
      );
    }
    const transform = await this._transformFor(geometry.crs);
    stop();

    const known = new Set(schemaFields.map((f) => f.name));
    const requested = (options.fields ?? []).filter((name) => name !== geometry.name);
    const attributes = requested.filter((name) => known.has(name));
    const missingFields = requested.filter((name) => !known.has(name));
    /** Columns holding an integer past the safe range: strings for the whole read. */
    const unsafeColumns = new Set();

    const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.trunc(options.limit) : DEFAULT_FEATURE_LIMIT;
    const maxBytes = options.maxBytes === Infinity || (Number.isFinite(options.maxBytes) && options.maxBytes > 0) ? options.maxBytes : DEFAULT_BYTE_BUDGET;
    // A view that crosses the antimeridian arrives as `w > e`, which every
    // box comparison here would read as the box's complement. It is widened
    // to the whole world instead: narrowed by latitude only, never wrongly.
    const viewBbox = Array.isArray(options.bbox) && options.bbox.length === 4 ? unwrapViewBbox(options.bbox) : null;
    // File bounds and row coordinates are in the TABLE's CRS, so the view box
    // moves into that CRS rather than every bound moving out of it. That
    // transform can fail -- a view outside a projection's domain comes back
    // non-finite -- and a box that quietly became null would read EVERYWHERE
    // while the caller believed it had asked for a box. So it is reported.
    const bboxInCrs = viewBbox ? bboxToCrs(viewBbox, transform) : null;
    const bboxUnusable = Boolean(viewBbox) && bboxInCrs === null;

    const { entries, rows: fileRows, hasDeletes } = await this.files({ snapshotId, geometryColumn: options.geometryColumn });
    // What the table HOLDS at this snapshot, which is not the sum of its
    // data files' record counts when deletion vectors are in play: the
    // testbed's mangrove table sums to 4,242,368 across 25 files and holds
    // 1,551,714. The snapshot summary already knows the live count, so
    // "a sample of N rows" is measured against that; the file sum is the
    // fallback for a writer that published no summary.
    const rowsAvailable = this.rowCount(snapshotId) ?? fileRows;
    stop();
    const selected = bboxInCrs ? entries.filter((file) => !file.bbox || boxesIntersect(file.bbox, bboxInCrs)) : entries;
    const withoutBounds = selected.filter((file) => !file.bbox).length;

    const deleteMaps = hasDeletes
      ? await this._icebird.fetchDeleteMaps((await this._loadManifests(snapshotId)).deleteEntries, this._resolver)
      : { positionDeletesMap: new Map(), equalityDeleteGroups: [] };
    stop();

    const rawSchema = this.rawSchema(snapshotId);
    const features = [];
    let rowGroupsRead = 0;
    let rowGroupsTotal = 0;
    let rowsScanned = 0;
    let filesRead = 0;
    let droppedFeatures = 0;
    let outsideBbox = 0;
    /** Rows whose bytes would not decode as WKB; a few are bad data, many mean the column is not geometry. */
    let wkbFailures = 0;
    /** Compressed bytes of the row groups this read has planned to fetch. */
    let bytesPlanned = 0;
    let budgetStopped = false;
    /** Set when `onFeatures` resolved `false`: the caller has what it wants. */
    let stoppedByCaller = false;
    /** How many features have already been through `settleIntegers`. */
    let settledThrough = 0;

    for (const file of selected) {
      if (features.length >= limit) break;
      // Once the budget is spent, another file can only make the answer
      // bigger, not better -- whether or not anything was drawn. (A table of
      // 45 enormous rows can spend it and draw two.)
      if (budgetStopped && bytesPlanned > 0) break;
      stop();
      filesRead += 1;
      const batchStart = features.length;

      // Narrow the read INSIDE the file, when there is a bbox to narrow by
      // and position-based reads are sound. A file's footer carries a
      // bounding box per row group, and a row group is a contiguous run of
      // rows -- so the boxes turn into row ranges. Measured on the
      // 58-million-row FIRMS testbed table, a Bay Area box: 17.8 MB read
      // without this, 1.2 MB with it.
      //
      // This is sound even when the snapshot has DELETE files, which an
      // earlier version of this code was too careful about. `readDataFile`'s
      // `fileRowStart`/`fileRowEnd` are PHYSICAL positions in that one file,
      // and a deletion vector addresses rows by the same physical position,
      // so a range selects the same rows either way -- it is `icebergRead`'s
      // table-wide `rowStart`/`rowEnd` that are post-delete coordinates and
      // cannot be pushed down. Proven, not reasoned: with this enabled, all
      // six snapshots of the testbed's airports-edits table still count
      // exactly what DuckDB counts (970, 1722, 1631, 1631, 2290, 2290),
      // including the three that have deletion vectors.
      /** @type {Array<[number, number]>} */
      let ranges = [[0, bboxInCrs ? file.rows : Math.min(file.rows, limit - features.length)]];
      {
        let footer;
        try {
          footer = await this._footerOf(file.entry.data_file);
        } catch {
          footer = null;
        }
        if (footer) {
          const narrowed = rowRangesForBbox(footer, geometry.name, bboxInCrs, {
            maxBytes: maxBytes === Infinity ? Infinity : Math.max(0, maxBytes - bytesPlanned),
            columns: [geometry.name, ...attributes],
            // With a bbox, matching rows can be anywhere in the table, so
            // every group that touches the view is in play. With none, the
            // rows wanted are the first ones and the walk can stop there.
            ...(bboxInCrs ? {} : { maxRows: Math.max(0, limit - features.length) }),
            // Only the very first group of the whole read may go over.
            allowOverBudget: bytesPlanned === 0,
            // With no bbox, planning stops once the rows still wanted are
            // covered, so the budget is charged for what is read and not for
            // what `clipRanges` is about to discard.
            maxRows: bboxInCrs ? Infinity : limit - features.length,
          });
          if (narrowed) {
            rowGroupsRead += narrowed.groups;
            rowGroupsTotal += narrowed.groupsTotal;
            bytesPlanned += narrowed.bytes;
            if (narrowed.budgetStopped) budgetStopped = true;
            if (!narrowed.ranges.length) continue; // every row group misses the view
            // With no bbox the rows wanted are the FIRST ones, so the plan is
            // clipped to how many are still needed: a row group of 200 rows
            // is fetched either way, but only the rows asked for are decoded.
            // With a bbox, matching rows can be anywhere in the group.
            ranges = bboxInCrs ? narrowed.ranges : clipRanges(narrowed.ranges, limit - features.length);
          }
        } else {
          // A footer this cannot read is a file read WHOLE -- which is the one
          // thing the byte budget exists to prevent. A transient footer
          // failure on the 554 MB unosat table would otherwise pull all of it
          // with nothing charged. The manifest's declared size is what there
          // is to charge, and it is always published.
          const declared = asNumber(file.entry.data_file.file_size_in_bytes) || 0;
          if (bytesPlanned > 0 && maxBytes !== Infinity && bytesPlanned + declared > maxBytes) {
            budgetStopped = true;
            filesRead -= 1;
            break;
          }
          bytesPlanned += declared;
        }
        stop();
      }

      try {
        for (const [from, to] of ranges) {
          if (features.length >= limit) break;
          for await (const batch of this._icebird.readDataFile({
            dataEntry: file.entry,
            fileRowStart: from,
            fileRowEnd: to,
            schema: rawSchema,
            metadata: this.metadata,
            resolver: this._resolver,
            rowLineage: this.formatVersion >= 3,
            positionDeletesMap: deleteMaps.positionDeletesMap,
            equalityDeleteGroups: deleteMaps.equalityDeleteGroups,
            wantedColumns: [geometry.name, ...attributes],
            // icebird's own default is 1 group at a time, which makes a
            // multi-group range a serial round trip each. Four is what
            // icebird's `icebergRead` uses, and it bounds peak memory at
            // about four decoded row groups -- this repo's engine default of
            // 12 would be four times the heap on a table of 15 MB groups,
            // which is the case the byte budget above exists for.
            rowGroupConcurrency: 4,
            signal,
          })) {
            stop();
            for (const row of batch) {
              rowsScanned += 1;
              let raw = row[geometry.name];
              if (!raw) continue;
              if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
                // A pre-v3 table's geometry: bytes, by convention, which only
                // `schema()` can have decided are WKB (see WKB_COLUMN_NAMES).
                // Bytes in a column nothing said was geometry are a read this
                // cannot draw, and saying so beats drawing nothing.
                if (geometry.encoding !== 'wkb') {
                  throw new CngError(`This Iceberg table's "${geometry.name}" column came back as raw bytes rather than geometry, which this reader cannot draw.`, 'ICEBERG_READ_FAILED', {
                    retryable: false,
                    context: { url: this.url, column: geometry.name },
                  });
                }
                try {
                  raw = decodeWkbGeometry(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
                } catch (cause) {
                  wkbFailures += 1;
                  if (wkbFailures > 10) {
                    throw new CngError(`This Iceberg table's "${geometry.name}" column is binary, but it does not hold WKB geometry: ${cause?.message ?? cause}`, 'ICEBERG_NO_GEOMETRY', {
                      retryable: false,
                      cause,
                      context: { url: this.url, column: geometry.name },
                    });
                  }
                  droppedFeatures += 1;
                  continue;
                }
              }
              if (bboxInCrs) {
                const box = geometryBbox(raw);
                if (box && !boxesIntersect(box, bboxInCrs)) {
                  outsideBbox += 1;
                  continue;
                }
              }
              const shape = transform ? reprojectGeometry(raw, transform) : raw;
              if (!shape) {
                droppedFeatures += 1;
                continue;
              }
              const properties = {};
              for (const name of attributes) {
                const value = toPropertyValue(row[name]);
                if (value !== undefined) properties[name] = value;
              }
              features.push({ type: 'Feature', geometry: shape, properties });
              if (features.length >= limit) break;
            }
            if (features.length >= limit) break;
          }
        }
      } catch (cause) {
        if (cause instanceof CngError) throw cause;
        throw new CngError(`An Iceberg data file of ${this.url} could not be read: ${cause?.message ?? cause}`, 'ICEBERG_READ_FAILED', { cause, context: { url: this.url, file: file.url } });
      }
      if (options.onFeatures && features.length > batchStart) {
        // Settled BEFORE it is handed over: a caller that draws these
        // straight away (the renderer does, so a slow table paints as it
        // reads) must never be given a BigInt. The shared Set keeps the
        // whole read's columns to one type.
        const batch = features.slice(batchStart);
        const knownUnsafe = new Set(unsafeColumns);
        settleIntegers(batch, attributes, unsafeColumns);
        settledThrough = features.length;
        // A column this batch found unsafe makes every EARLIER batch's values
        // strings too, or the column has two types in one source. Only the
        // newly-unsafe columns are revisited, and only over what came before:
        // re-scanning every feature and every column after every batch is
        // quadratic on a long read.
        const late = [...unsafeColumns].filter((name) => !knownUnsafe.has(name));
        if (late.length && batchStart > 0) settleIntegers(features.slice(0, batchStart), late, unsafeColumns);
        // AWAITED, and `false` stops the read. Awaiting is what makes the
        // back-pressure real: a caller accounting for what it has been given
        // (a working copy charging its byte budget) gets to decide before the
        // next file is fetched, not after. A callback that returns nothing --
        // every caller before this -- resolves `undefined` and continues.
        const keep = await options.onFeatures(batch);
        if (keep === false) {
          stoppedByCaller = true;
          break;
        }
      }
    }

    // Only what no batch has settled yet; a column a late batch found unsafe
    // was carried back over the earlier ones when it was found.
    if (settledThrough < features.length) {
      const knownUnsafe = new Set(unsafeColumns);
      settleIntegers(features.slice(settledThrough), attributes, unsafeColumns);
      const late = [...unsafeColumns].filter((name) => !knownUnsafe.has(name));
      if (late.length && settledThrough > 0) settleIntegers(features.slice(0, settledThrough), late, unsafeColumns);
    }

    // `budgetStopped` counts whatever it drew, ZERO INCLUDED. A read that
    // spent its budget on files whose rows all fell outside the view used to
    // report `complete: true` with no features and no reason -- so a panel
    // said "nothing in this view" about a table most of whose files it never
    // opened. Being empty is not the same as being finished.
    const truncated =
      (features.length >= limit && (filesRead < selected.length || rowsScanned < selected.reduce((sum, f) => sum + f.rows, 0))) || budgetStopped;
    const megabytes = (bytesPlanned / 1024 / 1024).toFixed(0);
    const reason = stoppedByCaller
      ? `${features.length} features, and the caller stopped the read`
      : budgetStopped && features.length === 0
      ? `nothing in this view in the ${megabytes} MB of this table that could be read — the rest was not read, so zoom in or raise the byte budget`
      : budgetStopped
      ? `${features.length.toLocaleString()} feature${features.length === 1 ? '' : 's'} is what ${megabytes} MB of this table holds — the rest was not read`
      : bboxUnusable
      ? `the view could not be expressed in the table's own CRS (${geometry.crs}), so the whole table was read up to the limit`
      : truncated
      ? `the first ${features.length} features of ${selected.length === entries.length ? 'the table' : `${selected.length} of ${entries.length} files`}, stopped at the limit`
      : withoutBounds > 0 && bboxInCrs
        ? `${withoutBounds} of the files read publish no geometry bounds, so they could not be narrowed to the view`
        : null;

    return {
      type: 'FeatureCollection',
      features,
      /** False when this is a sample rather than everything that matches. */
      complete: !truncated && !bboxUnusable && !stoppedByCaller,
      truncated,
      /** True when a bbox was asked for and could not be used; `reason` says so. */
      bboxUnusable,
      reason,
      limit,
      maxBytes,
      /** True when the byte budget, not the row limit, is what stopped the read. */
      budgetStopped,
      /** True when `onFeatures` resolved `false` rather than a rail being hit. */
      stoppedByCaller,
      counts: {
        features: features.length,
        rowsScanned,
        rowsAvailable,
        filesRead,
        filesSelected: selected.length,
        filesTotal: entries.length,
        filesPruned: entries.length - selected.length,
        outsideBbox,
        droppedFeatures,
        // Row groups, when a bbox let the read be narrowed inside a file.
        rowGroupsRead: rowGroupsTotal ? rowGroupsRead : null,
        rowGroupsTotal: rowGroupsTotal || null,
        /** Compressed bytes of the row groups this read planned to fetch. */
        bytesPlanned,
      },
      snapshotId,
      geometryColumn: geometry.name,
      /** 'native' for a v3 geo type, 'wkb' for a pre-v3 binary column read by convention. */
      geometryEncoding: geometry.encoding,
      crs: geometry.crs,
      reprojectedFrom: transform ? transform.code : null,
      missingFields,
      /**
       * Columns the snapshot HAS and this read could not turn into a feature
       * property: a map, a struct, a list. Only scalars become properties --
       * a MapLibre expression cannot match on anything else and a nested
       * value would bloat the source -- but a column that silently vanishes
       * is worse than one that is reported. (The testbed's
       * `osm-airfield-features.source_tags` is a MAP, and used to disappear
       * without a word.)
       *
       * Read from the snapshot's DECLARED types, not from whether a value
       * turned up: an optional scalar column that happens to be NULL on every
       * row this read touched is perfectly drawable, and saying it "cannot be
       * drawn (not a number, string or boolean)" is simply wrong. Declared
       * types are also knowable on a read that drew nothing at all, so this
       * no longer has to go empty there.
       */
      unusableFields: attributes.filter((name) => NESTED_TYPE.test(String(schemaFields.find((f) => f.name === name)?.type ?? ''))),
      hasDeletes,
      /** Requests and bytes THIS call spent (the manifests may have been cached). */
      read: { requests: this._stats.requests - before.requests, bytes: this._stats.bytes - before.bytes },
    };
  }

  /**
   * Let go of everything this table is holding: the decoded manifests, the
   * data files' footers, the CRS transforms, AND the resolver's own cached
   * bytes -- a manifest file is held whole, so without that last one a closed
   * table still pinned every manifest it had read.
   *
   * The metadata stays, and so does the ability to read: a `features()` call
   * after `close()` works, it just pays for the manifests again. (Re-`open()`
   * the table for a new commit; `closed` says whether this was called.)
   */
  close() {
    this._closed = true;
    this._manifests.clear();
    this._footers.clear();
    this._transforms.clear();
    this._caches.sources.clear();
    this._caches.slices.clear();
  }
}
