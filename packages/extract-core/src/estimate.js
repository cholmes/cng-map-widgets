// @cngeo/extract-core -- `estimate()` and the shared `planRequest()` the
// hyparquet engine also uses (design doc §3.4, §2.6-§2.8's pruning
// cascades, O12).

import { CngError } from '@cngeo/spec';
import { resolveDataset } from './dataset-resolve.js';
import { enumeratePartitions, partitionPruneCascade, indexUrlForPart } from './partitions.js';
import { openParquetFile } from './parquet-io.js';
import { plannedRequestCount, plannedWasteBytes, resolveCoalescePolicy } from './coalesce.js';
import { raceAbort, partListingKey } from './plan-cache.js';
import { pruneRowGroupsByBBox, pruneRowGroupsByTime, pruneRowGroupsByWhere, readBytesForRowGroups, coveringPaths, avgColumnBytesPerRow } from './prune.js';
import { resolveOutputColumns, resolveReadColumns, geometryNeededForFilter } from './columns.js';
import { effectiveCeiling, requirementsOf } from './ceiling.js';
import { getFormat, formats } from './registry.js';
import { boundedExact, boundedRange, sumBounded, capBounded, isEstimateWide } from './bounded.js';
import { sha256Hex } from './digest.js';
import { assertSpatialFilterCrs } from './crs.js';
import { isMemoryDataset } from './engine-memory.js';
import { bboxesIntersect } from '@cngeo/spec';

/** Top-level column name(s) a BboxCovering reads statistics from. @param {import('./types.js').BboxCovering|undefined} covering */
export function bboxColumnNames(covering) {
  if (!covering || covering.kind === 'none') return [];
  if (covering.kind === 'struct') return [covering.column];
  return [...new Set([covering.xmin, covering.ymin, covering.xmax, covering.ymax])];
}

/**
 * Walk a flat parquet `schema` array (thrift `SchemaElement[]`, `schema[0]`
 * the synthetic root) and return only its *direct* children -- i.e. the
 * dataset's real top-level (physical) columns, each with the number of
 * flattened entries its own subtree occupies.
 *
 * A struct/group column (`num_children > 0`, e.g. a GeoParquet 1.1
 * `bbox: {xmin, ymin, xmax, ymax}` covering) has its leaf fields flattened
 * *inline*, immediately after it, in the same array -- there is no nesting
 * in the wire format, only in `num_children`'s bookkeeping. Naively mapping
 * every element's `.name` (as the previous version of this function did)
 * therefore lists a struct's children as if they were columns of their own
 * (`bbox`, *and* `xmin`, `ymin`, `xmax`, `ymax`), which is wrong twice over:
 * `table.columns` gets four extra top-level entries that do not exist as
 * physical columns, and a read that projects one of them fails with
 * "parquet column not found" because hyparquet's `columns` option only
 * accepts real top-level names. This walk instead treats `bbox` as *one*
 * column, matching `predicate.js`'s dotted-path addressing of its children
 * (`bbox.xmin`) and `prune.js`'s/`columns.js`'s use of `covering.column`.
 * @param {readonly { name: string, num_children?: number }[]} schema
 * @returns {{ name: string, isStruct: boolean, isPlainStruct: boolean, fields: string[], el: any }[]}
 */
function topLevelSchemaColumns(schema) {
  /** Size (element count) of the subtree rooted at `schema[index]`, including itself. */
  function subtreeSize(index) {
    const numChildren = schema[index].num_children ?? 0;
    let size = 1;
    let seen = 0;
    while (seen < numChildren) {
      size += subtreeSize(index + size);
      seen += 1;
    }
    return size;
  }
  /** Names of the direct children of the group at `schema[index]`. */
  function childNames(index) {
    const names = [];
    let at = index + 1;
    for (let seen = 0; seen < (schema[index].num_children ?? 0); seen++) {
      names.push(schema[at].name);
      at += subtreeSize(at);
    }
    return names;
  }
  const out = [];
  let i = 1; // schema[0] is the synthetic root
  while (i < schema.length) {
    const el = schema[i];
    // A LIST or MAP is a group too (`num_children > 0`), but not a struct:
    // its one child is the repeated wrapper, not a field.
    const isGroup = (el.num_children ?? 0) > 0;
    // `isStruct` keeps its long-standing meaning here ("any group"), which
    // the covering inference relies on; `isPlainStruct` is the strict one.
    const container = (t) => t === 'LIST' || t === 'MAP' || t === 'MAP_KEY_VALUE';
    const isPlainStruct = isGroup && !container(el.converted_type) && !container(el.logical_type?.type);
    // `el` so a caller can ask about the column's own type (`isTimeLike`)
    // without a second, flat `schema.find()` that a nested field of the same
    // name would win -- the bug that made a struct's `datetime` field decide
    // whether the top-level `datetime` column could be read as a time.
    out.push({ name: el.name, isStruct: isGroup, isPlainStruct, fields: isPlainStruct ? childNames(i) : [], el });
    i += subtreeSize(i);
  }
  return out;
}

/**
 * Default byte threshold above which `finalizeEstimate` raises
 * `large-download` (`options.largeDownloadBytes` overrides it). Strictly
 * exceeded, not reached: exactly this many bytes does not warn -- see the
 * boundary test in download-size-warnings.test.js.
 */
export const DEFAULT_LARGE_DOWNLOAD_BYTES = 1024 ** 3; // 1 GiB

/**
 * Default assumed throughput (`options.throughputBytesPerSecond`) that
 * `finalizeEstimate` divides `outputBytes.estimate` by to produce
 * `estimatedSeconds` on both the `large-download` and `slow-download`
 * warnings. This is NOT a measurement of anything this request did --
 * it is a fixed, rough assumption about network speed, so a UI must
 * present `estimatedSeconds` as an approximation ("about N seconds, at an
 * assumed 10 MB/s"), never as a countdown or a promise.
 */
export const DEFAULT_THROUGHPUT_BYTES_PER_SECOND = 10_000_000;

/** Seconds above which `finalizeEstimate` raises `slow-download`. */
export const SLOW_DOWNLOAD_SECONDS = 120;

/** Can a column of this parquet type be read as a point in time? @param {any} el A thrift `SchemaElement`. */
function isTimeLike(el) {
  if (!el) return false;
  const logical = el.logical_type?.type;
  const converted = el.converted_type;
  if (logical === 'TIMESTAMP' || logical === 'DATE' || converted === 'TIMESTAMP_MILLIS' || converted === 'TIMESTAMP_MICROS' || converted === 'DATE') return true;
  if (el.type === 'INT96') return true; // the legacy timestamp
  return el.type === 'BYTE_ARRAY' && (logical === 'STRING' || converted === 'UTF8');
}

/** Guess a minimal `DatasetTable` from a parquet schema when the descriptor didn't declare one. @param {{ schema: readonly { name: string, num_children?: number }[] }} metadata */
export function inferTableFromSchema(metadata) {
  const topLevel = topLevelSchemaColumns(metadata.schema);
  const names = topLevel.map((c) => c.name);
  const geometryColumn = names.includes('geometry') ? 'geometry' : names[names.length - 1];
  const bboxCol = topLevel.find((c) => c.name === 'bbox');
  // A PLAIN struct, not "any group": a STAC-GeoParquet `bbox` is a LIST of
  // four doubles, which is a group too -- and a `struct` covering inferred
  // from it reads `bbox.xmin`, finds nothing, and used to prune nothing while
  // reporting that it had.
  const bbox = bboxCol?.isPlainStruct ? { kind: 'struct', column: 'bbox' } : { kind: 'none' };
  // STAC's own column names for time. Without this a bare item table (NAIP's,
  // OpenAerialMap's) had no time column at all, and a time filter on it was
  // silently not applied (E14, conclusion 5).
  // By name AND type: a `datetime` that is a bare integer could be seconds,
  // milliseconds or a year, and guessing wrong returns nothing with no
  // warning. A timestamp, a date or a string (ISO 8601) can be compared.
  const holdsTime = (name) => isTimeLike(topLevel.find((c) => c.name === name)?.el);
  const timeColumn = names.includes('datetime') && holdsTime('datetime') ? 'datetime' : undefined;
  const timeInterval =
    names.includes('start_datetime') && names.includes('end_datetime') && holdsTime('start_datetime') && holdsTime('end_datetime')
      ? { start: 'start_datetime', end: 'end_datetime' }
      : undefined;
  return {
    geometryColumn,
    geometryEncoding: 'WKB',
    crs: 'OGC:CRS84',
    bbox,
    ...(timeColumn ? { timeColumn } : {}),
    ...(timeInterval ? { timeInterval } : {}),
    columns: topLevel.map((c) => ({ name: c.name, type: c.isStruct ? 'struct' : 'unknown' })),
  };
}

/**
 * Shared resolution + pruning pipeline. Not part of the public API; used by
 * both `estimate()` and the default hyparquet engine's `plan()`.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * @param {import('@cngeo/spec').Area|null} area
 * @param {import('./types.js').FilterSpec} filter
 * @param {import('./types.js').DownloadCoreOptions} options
 */
/**
 * The files a RESOLVED source is made of, and what finding that out cost.
 *
 * With a `cache` the listing is shared and kept (plan-cache.js). It is then
 * loaded without the caller's signal, so a superseded search still leaves it
 * for the next one, and `requests` counts it only for the call that paid.
 * @param {any} src A resolved `DatasetDescriptor.source` (never `portolan-collection`).
 * @param {{ fetch: typeof fetch, signal?: AbortSignal, cache?: import('./plan-cache.js').PlanCache, collectionDocument?: object }} options
 *   `collectionDocument`: forwarded to `enumeratePartitions` for a `stac-items` enumeration -- see its doc comment.
 * `key` is the cache key the listing was shared under, when it was shared at
 * all -- what a caller hands `cache.evictParts()` to throw it away.
 * @returns {Promise<{ parts: import('./types.js').DatasetPart[], requests: number, key?: string }>}
 */
export async function listParts(src, options) {
  if (src.kind === 'parquet') return { parts: [{ url: src.url }], requests: 0 };
  if (src.kind === 'parquet-set') return { parts: src.parts ?? src.urls.map((url) => ({ url })), requests: 0 };
  // A source that lists its own parts costs nothing to enumerate, and one with
  // no url/glob/enumeration (`key === null`) cannot be told from another such
  // source: neither is cached.
  const key = partListingKey(src);
  if (!options.cache || key === null || (Array.isArray(src.parts) && src.parts.length > 0)) {
    return enumeratePartitions(src, { fetch: options.fetch, signal: options.signal, collectionDocument: options.collectionDocument });
  }
  let listedHere = false;
  const shared = options.cache.parts(key, (loadSignal) => {
    listedHere = true;
    return enumeratePartitions(src, { fetch: options.fetch, signal: loadSignal, collectionDocument: options.collectionDocument });
  });
  const en = await raceAbort(shared, options.signal, "listing the dataset's parts");
  return { parts: en.parts, requests: listedHere ? en.requests : 0, key };
}

/**
 * The top-level columns a plan will need from a part's METADATA: everything
 * it will read, plus everything the pruning cascade reads statistics from.
 *
 * This is design doc §9.2's coverage check: synchronous, footer-free, and
 * computed before any request, so an index whose coverage falls short is
 * never used (and, where the coverage is already known from the plan cache,
 * never even fetched).
 *
 * `null` means "cannot be computed without reading a footer", which every
 * caller reads as "do not use an index for this part". That happens when
 * the descriptor does not declare its columns: `planRequest` then takes
 * `allColumns` from the file's own schema and `inferTableFromSchema` guesses
 * the table from it -- and guessing a table from an index's PRUNED schema
 * could change the answer (a different geometry column, a `bbox` covering
 * that is not there), which hard rule 4 of the format forbids outright. An
 * index is for making a known plan cheaper, never for deciding what the
 * plan is.
 *
 * The geometry column is always included even when the output does not want
 * it: its native `GeospatialStatistics` are what prune 825 row groups to 21
 * on the collection this feature was built for.
 *
 * @param {import('./types.js').DatasetTable|undefined} table a RESOLVED descriptor's table
 * @param {import('./types.js').FilterSpec} filter
 * @param {import('@cngeo/spec').Area|null} area
 * @returns {string[]|null}
 */
export function projectionFor(table, filter, area) {
  if (!table || !Array.isArray(table.columns) || table.columns.length === 0) return null;
  const geometryColumn = table.geometryColumn ?? 'geometry';
  const covering = table.bbox;
  const bboxCols = bboxColumnNames(covering);
  const allColumns = table.columns.map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean);
  if (allColumns.length === 0) return null;
  const outputColumns = resolveOutputColumns(filter.columns, allColumns, geometryColumn, bboxCols);
  const needsGeometryForFilter = geometryNeededForFilter(area, covering, filter.spatial ?? { mode: 'intersects' });
  const readColumns = resolveReadColumns(outputColumns, filter, table.timeColumn ?? null, bboxCols, geometryColumn, needsGeometryForFilter, table.timeInterval ?? null);
  return [
    ...new Set([
      ...readColumns,
      geometryColumn,
      ...bboxCols,
      ...(table.timeColumn ? [table.timeColumn] : []),
      ...(table.timeInterval ? [table.timeInterval.start, table.timeInterval.end] : []),
      // A `where` on a struct field (`bbox.xmin`) prunes from the struct's
      // own leaf statistics, so it is the TOP-LEVEL column that must be covered.
      ...(filter.where ?? []).map((w) => String(w.col).split('.')[0]),
    ]),
  ].filter(Boolean);
}

/**
 * Pre-fetch, for a dataset `describeDataset`/`queryRows` has already (or is
 * about to) list, what a later call with this exact `window` will need
 * beyond the listing itself: for a partitioned dataset, the FOOTERS of the
 * parts that window selects.
 *
 * Resolves the dataset and lists its parts exactly as `describeDataset`
 * does (sharing `options.cache` with it costs nothing extra when both have
 * already run); the only new work is opening footers, and only when there
 * is a `window` to narrow by. **With no `window` (or one with neither
 * `area` nor `time`), nothing is opened** -- blindly reading every part's
 * footer of a 12-file listing (Sentinel-2's year partitioning) is exactly
 * what this function exists to avoid; call it again once the window is
 * known. A dataset of one part needs no warming either: its one footer is
 * read by the first real query the same way regardless.
 *
 * A part whose footer fails to open (a timeout, a transient 5xx) is not
 * fatal here and is not retried by this function -- it is simply not in
 * `options.cache` afterwards, so the query that actually needs it reads
 * the footer itself, the same as if this had never run. Nothing here
 * rejects.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * @param {{ area?: import('@cngeo/spec').Area|null, time?: import('./types.js').TimeFilter }} [window]
 * @param {{ cache?: import('./plan-cache.js').PlanCache, fetch?: typeof fetch, signal?: AbortSignal, collectionDocument?: object, requestTimeoutMs?: number, columns?: string[] }} [options]
 *   Warming without `options.cache` is wasted work: nothing opened here is kept for anything to reuse.
 *   `columns`: the columns the search this is warming for will ask for (`filter.columns.include`).
 *   It is what lets warming open the same thing the search will -- a part's published INDEX when
 *   that covers the projection, its footer when it does not. Warming the wrong one of the two
 *   throws the whole benefit away: the search then pays for the other anyway. Omit it and warming
 *   opens footers, exactly as it did before indexes existed.
 * @returns {Promise<{ parts: number, warmed: number }>} `warmed`: how many parts' footers this call opened
 *   (already-cached ones included -- it is an attempt count, not a "newly fetched" count).
 */
export async function warmParts(dataset, window = {}, options = {}) {
  // Documented as not taking a memory dataset (README: "`queryRows()`,
  // `describeDataset()` and `warmParts()` do not take memory datasets"). It
  // reached `resolveDataset` anyway and died on a bare `TypeError` about
  // `undefined.replace`, in a package whose whole error story is a typed
  // `CngError`.
  if (isMemoryDataset(dataset)) {
    throw new CngError(
      `warmParts: an in-memory dataset has no published files to read. Its rows are already in hand; filter them directly, or use download() to write them out.`,
      'DATASET_UNSUPPORTED',
      { context: { sourceKind: dataset.source.kind } },
    );
  }
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;
  const resolveOptions = { fetch: fetchImpl, signal, collectionDocument: options.collectionDocument };
  const resolved = await resolveDataset(dataset, resolveOptions);
  const { parts } = await listParts(resolved.source, { fetch: fetchImpl, signal, cache: options.cache, collectionDocument: resolveOptions.collectionDocument });
  const area = window.area ?? null;
  const time = window.time;
  if (parts.length <= 1 || (!area && !time)) return { parts: parts.length, warmed: 0 };
  const areaBBoxes = area ? area.bboxes : null;
  const { selected } = partitionPruneCascade(parts, areaBBoxes, time, undefined);
  // The same filter shape the search will build, so `projectionFor` here and
  // in `planRequest` cannot disagree about what the search needs.
  const filterLike = {
    spec: 'cng-filter/1.0',
    spatial: { mode: 'intersects' },
    ...(time ? { time } : {}),
    ...(options.columns ? { columns: { include: options.columns, includeBbox: true } } : {}),
  };
  const indexColumns = options.columns ? projectionFor(resolved.table, filterLike, area) : null;
  await Promise.all(
    selected.map((part) =>
      openParquetFile(part.url, fetchImpl, {
        signal,
        cache: options.cache,
        requestTimeoutMs: options.requestTimeoutMs,
        ...(indexColumns ? { index: indexUrlForPart(part, resolved.source), indexColumns } : {}),
      }).catch(() => {}),
    ),
  );
  return { parts: parts.length, warmed: selected.length };
}

/**
 * A file's real top-level columns. `struct` columns carry the names of their
 * direct fields.
 *
 * Takes an `openParquetFile` HANDLE, because what the file really holds and
 * what the plan was built from are not the same question once a plan can
 * come from a published index. An index's schema is PRUNED to the columns it
 * covers, and reporting that as the file's columns is the hazard design doc
 * §6.3 was written to close: `@cngeo/stac`'s `settleProfile()` reads this to
 * delete profile fields whose columns the file does not have, and would
 * silently narrow a search to the sidecar's nine columns.
 *
 * So for an index-built handle this returns `coverage.file_columns` -- the
 * file's own column list, which the format requires an index to carry
 * whenever its coverage is partial -- and NEVER the pruned list. Those
 * entries carry a `name` and nothing else: an index says which columns
 * exist, not which of them are structs, and a consumer must treat a missing
 * `struct` as "not known" rather than as `false`. `null` means "not known at
 * all" (an index without `file_columns`, which only a `complete` one may
 * omit -- and a complete one's schema is the file's, so that case does not
 * arise today).
 *
 * @param {{ metadata: { schema: readonly { name: string, num_children?: number }[] }, coverage?: object|null }} handle
 * @returns {{ name: string, struct?: boolean, fields?: string[] }[]|null}
 */
export function schemaColumns(handle) {
  const coverage = /** @type {any} */ (handle)?.coverage;
  if (coverage) {
    if (!Array.isArray(coverage.file_columns)) return null;
    return coverage.file_columns.map((name) => ({ name }));
  }
  const metadata = /** @type {any} */ (handle)?.metadata ?? handle;
  return topLevelSchemaColumns(metadata.schema).map((c) => ({ name: c.name, struct: c.isPlainStruct, ...(c.isPlainStruct ? { fields: c.fields } : {}) }));
}

/**
 * Check a DECLARED `timeColumn`/`timeInterval` against a file's real footer,
 * and drop what the file cannot answer for.
 *
 * `dataset-resolve.js` derives both from a collection's `table:columns` by
 * NAME alone, and that list can describe another file, an older one, or an
 * intention. `columns.js` then adds those names to `readColumns` the moment
 * `filter.time` is set, and hyparquet throws "parquet column not found" for
 * every row group: the whole query fails over metadata that was only ever a
 * hint. The type matters too -- `toEpochMs` reads a bare number as epoch
 * MILLISECONDS, so an INT64 column of epoch seconds named `datetime` prunes
 * against a window a thousand times off and returns nothing, which is why
 * `inferTableFromSchema` has always applied `isTimeLike` and why the declared
 * path now applies the same test.
 *
 * An interval is dropped whole when either side fails: the span predicate and
 * the span prune both need both columns.
 *
 * Reconciled against the FIRST selected file only, exactly as
 * `inferTableFromSchema` is. A part whose schema differs from the first part's
 * still fails its read -- loudly, naming the column (`isSchemaError`) --
 * rather than silently losing the time filter for the parts that did have it.
 *
 * A handle built from a PUBLISHED INDEX is only authoritative about the
 * columns that index covers: its schema is pruned to them (§6.4), so a column
 * missing from it may simply be one the index left out. Such a column is left
 * alone rather than dropped -- `coverage.file_columns` says the file has it,
 * and this plan's projection does not read it, so neither hazard above can
 * bite. Only a column the file genuinely lacks is dropped on that path.
 *
 * @param {any} table
 * @param {{ metadata: { schema: readonly any[] }, coverage?: object|null }} handle
 * @returns {{ table: any, dropped: string[] }}
 */
function reconcileTimeColumns(table, handle) {
  if (!table?.timeColumn && !table?.timeInterval) return { table, dropped: [] };
  const topLevel = topLevelSchemaColumns(handle.metadata.schema);
  const fileColumns = /** @type {any} */ (handle).coverage?.file_columns;
  const readableAsTime = (name) => {
    const column = topLevel.find((c) => c.name === name);
    if (column) return isTimeLike(column.el);
    // Not in this handle's schema. On an index-built handle that is only
    // "not covered" when the file itself has the column: unknown, not absent.
    if (Array.isArray(fileColumns) && fileColumns.includes(name)) return true;
    return false;
  };
  /** @type {string[]} */
  const dropped = [];
  let next = table;
  if (table.timeColumn && !readableAsTime(table.timeColumn)) {
    dropped.push(table.timeColumn);
    next = { ...next };
    delete next.timeColumn;
  }
  if (table.timeInterval) {
    const sides = [table.timeInterval.start, table.timeInterval.end];
    const unusable = sides.filter((name) => !readableAsTime(name));
    if (unusable.length > 0) {
      dropped.push(...unusable);
      next = { ...next };
      delete next.timeInterval;
    }
  }
  return { table: next, dropped };
}

export async function planRequest(dataset, area, filter, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;
  let requests = 0;
  // How this plan's row-group reads will be coalesced (coalesce.js). It is
  // what the handles get, and what `requests` below is counted against, so
  // the estimate and the read cannot disagree about the number.
  const coalescePolicy = resolveCoalescePolicy(options.coalesce);

  // `resolveOptions` is a fresh object (not `options` itself): `resolveDataset`
  // writes the collection document it fetched (if any) back onto it, so the
  // `listParts` call just below can forward that SAME document to a
  // `stac-items` enumeration instead of fetching the collection a second
  // time -- the "within extract-core alone" half of the fix (recipe 7's cold
  // search used to fetch the collection three times: this page, this
  // function, and `enumeratePartitions`). `options.collectionDocument` is
  // the documented seam for a caller that already has the document (e.g.
  // `ImagerySearch`, which built its profile from one).
  const resolveOptions = { fetch: fetchImpl, signal, collectionDocument: options.collectionDocument };
  const resolved = await resolveDataset(dataset, resolveOptions);

  // An `Area` is always EPSG:4326 lon/lat, and nothing here reprojects: a
  // box compared against a projected file's own eastings never intersects,
  // so the filter would prune every row and the download would report a
  // cheerful zero. Refused here, in the planner, so `estimate()` and
  // `download()` answer the same way.
  assertSpatialFilterCrs(resolved.table?.crs, area);

  const requires = requirementsOf(filter, area);
  const engineCapabilities = options.engine?.capabilities ?? ['bbox', 'intersects'];
  if (filter.spatial?.mode === 'clip' && area?.crossesAntimeridian) {
    throw new CngError(
      'Exact clip is not available across the antimeridian. Use intersects.',
      'AREA_ANTIMERIDIAN_CLIP',
    );
  }
  for (const req of requires) {
    if (!engineCapabilities.includes(req)) {
      throw new CngError(`This filter needs an engine with the "${req}" capability.`, 'FILTER_REQUIRES_ENGINE', {
        context: { requirement: req },
      });
    }
  }

  // --- partition / part enumeration -------------------------------------
  const listing = await listParts(resolved.source, { fetch: fetchImpl, signal, cache: options.cache, collectionDocument: resolveOptions.collectionDocument });
  const parts = listing.parts;
  requests += listing.requests;

  const areaBBoxes = area ? area.bboxes : null;
  const { selected: selectedParts, stages: partStages } = partitionPruneCascade(
    parts,
    areaBBoxes,
    filter.time,
    filter.partitions,
  );

  // --- per-part footers + row-group pruning ------------------------------
  let table = resolved.table;
  let geometryColumn = table?.geometryColumn ?? 'geometry';
  let covering = table?.bbox;
  let allRowGroupsTotal = 0;
  /** Declared time columns the first file turned out not to have; `no-statistics`. */
  let droppedTimeColumns = [];
  let timeChecked = false;
  const perPart = [];
  // Design doc §9.2: the coverage check is synchronous, from the declared
  // table alone, before any request. `null` means this plan's projection is
  // not knowable without a footer, and no index is used -- see
  // `projectionFor`.
  const indexColumns = projectionFor(table, filter, area);
  /** @type {object[]} */
  const indexNotes = [];
  for (const part of selectedParts) {
    // `options.noIndex` (finding 4): set by `queryRows`'s retry after a
    // read proved a published index stale, with no plan cache to remember
    // that across the two calls -- without it, the retry's fresh plan
    // would simply re-fetch the SAME index document and re-derive the
    // SAME wrong offsets, failing the identical way. With a cache, the
    // cache's own `distrustIndex`/`indexTrusted` already covers this; this
    // flag is the no-cache complement, scoped to one retry attempt.
    const index = indexColumns && !options.noIndex ? indexUrlForPart(part, resolved.source) : null;
    const handle = await openParquetFile(part.url, fetchImpl, {
      signal,
      cache: options.cache,
      requestTimeoutMs: options.requestTimeoutMs,
      coalesce: options.coalesce,
      ...(index ? { index, indexColumns } : {}),
    });
    if (handle.indexNote) indexNotes.push(handle.indexNote);
    // Enumeration-time notes (finding 2a: a `data`-role parquet asset
    // silently passed over because another asset of the same item/row
    // already qualified as a slice). Travels the same channel as an
    // index note -- collected per selected part, turned into a flat
    // `est.warnings` entry by `finalizeEstimate` below -- because it is
    // the same shape of problem: something true about this part that an
    // estimate should disclose, not fail over.
    if (part.notes) for (const note of part.notes) indexNotes.push(note);
    if (!handle.fromCache) requests += 1;
    if (!table) {
      table = inferTableFromSchema(handle.metadata);
      geometryColumn = table.geometryColumn;
      covering = table.bbox;
    }
    if (!timeChecked) {
      timeChecked = true;
      const reconciled = reconcileTimeColumns(table, handle);
      table = reconciled.table;
      droppedTimeColumns = reconciled.dropped;
    }
    allRowGroupsTotal += handle.rowGroups.length;
    const bboxPrune = pruneRowGroupsByBBox(handle.rowGroups, covering, areaBBoxes, geometryColumn);
    const timePrune = pruneRowGroupsByTime(bboxPrune.selected, table.timeColumn ?? null, filter.time, table.timeInterval ?? null);
    // `where[]` pushdown runs last in the row-group cascade: it is the
    // cheapest stage to report honestly (statistics it cannot decide
    // simply keep the row group) and it narrows what the bbox/time stages
    // already selected, so its `before` is their `after`.
    const wherePrune = pruneRowGroupsByWhere(timePrune.selected, filter.where);
    perPart.push({ part, handle, selectedRowGroups: wherePrune.selected, bboxPrune, timePrune, wherePrune });
  }
  if (!table) {
    // No parts at all (every part pruned before footer read, e.g. the
    // partition cascade alone excluded everything).
    table = { geometryColumn: 'geometry', geometryEncoding: 'WKB', crs: 'OGC:CRS84', bbox: { kind: 'none' } };
  }

  // A DECLARED covering that no selected file can be read from (a
  // STAC-GeoParquet LIST `bbox`, a renamed field) is worse than no covering.
  // `pruneRowGroupsByBBox` already found it unreadable and fell back to native
  // statistics where it could; what is left is a covering the ROW-level test
  // would still ask for each row's box and get nothing back from -- and "no
  // bbox" there is not "outside the area", it is "unknown", which dropped
  // EVERY row of such a request. Downgraded here, before the read set is
  // resolved, so the geometry is read for the row test and the narration is
  // honest (`no covering — full scan`, plus the `no-covering` warning).
  //
  // The projection keeps using the DECLARED covering's column names, so what
  // a download outputs (and `includeBbox`) is unchanged by the downgrade: the
  // column is still a column of the file, it just cannot serve as a covering.
  const declaredBboxCols = bboxColumnNames(covering);
  if (perPart.length > 0 && perPart.every((p) => p.bboxPrune.coveringUnusable)) covering = { kind: 'none' };
  const bboxCols = declaredBboxCols;
  const allColumns = table.columns?.map((c) => c.name) ?? [...new Set(perPart.flatMap((p) => topLevelSchemaColumns(p.handle.metadata.schema).map((c) => c.name)))];
  const outputColumns = resolveOutputColumns(filter.columns, allColumns, geometryColumn, bboxCols);
  // Geometry is always excluded from `outputColumns` when `dropGeometry` is
  // set (`resolveOutputColumns`, above), but it may still need to be *read*
  // -- never output, just read -- when a spatial filter can't be decided
  // without it. See `columns.js`'s `geometryNeededForFilter` doc comment
  // for the exact rule and the design decision behind it.
  // The `some` arm covers a MIXED dataset -- some parts' covering readable,
  // others' not -- where the plan's covering is kept for the parts it prunes
  // but the row test must still be able to fall back to the geometry.
  const needsGeometryForFilter =
    geometryNeededForFilter(area, covering, filter.spatial) || Boolean(area && perPart.some((p) => p.bboxPrune.coveringUnusable));
  const readColumns = resolveReadColumns(outputColumns, filter, table.timeColumn ?? null, bboxCols, geometryColumn, needsGeometryForFilter, table.timeInterval ?? null);

  const rowGroupBboxStage = {
    stage: 'row-group-bbox',
    before: perPart.reduce((n, p) => n + p.bboxPrune.stage.before, 0),
    after: perPart.reduce((n, p) => n + p.bboxPrune.stage.after, 0),
    // Derived from what the parts ACTUALLY pruned on, not from the
    // descriptor: a file can declare no covering and still carry native
    // GeospatialStatistics in its footer, which prune.js falls back to.
    basis: perPart.some((p) => p.bboxPrune.stage.basis === 'native geometry statistics')
      ? 'native geometry statistics'
      : covering && covering.kind !== 'none' ? 'covering bbox' : !areaBBoxes ? 'no area supplied' : 'no covering — full scan',
  };
  const rowGroupStatsStage = {
    stage: 'row-group-stats',
    before: perPart.reduce((n, p) => n + p.timePrune.stage.before, 0),
    after: perPart.reduce((n, p) => n + p.timePrune.stage.after, 0),
    basis: !filter.time
      ? 'no time filter'
      : table.timeInterval
        ? `time span ${table.timeInterval.start}…${table.timeInterval.end} overlaps the window`
        : `time ${table.timeColumn ?? '(none declared)'} window`,
  };
  const rowGroupWhereStage = {
    stage: 'row-group-where',
    before: perPart.reduce((n, p) => n + p.wherePrune.stage.before, 0),
    after: perPart.reduce((n, p) => n + p.wherePrune.stage.after, 0),
    basis: perPart[0]?.wherePrune.stage.basis ?? (filter.where?.length ? 'every part pruned before its footer was read' : 'no where filter'),
  };
  const whereDecidable = perPart.some((p) => p.wherePrune.decidable);
  const whereStatsSeen = perPart.some((p) => p.wherePrune.statsSeen);

  const selectedRowGroups = perPart.flatMap((p) => p.selectedRowGroups);
  const readBytes = sumBounded(perPart.map((p) => readBytesForRowGroups(p.selectedRowGroups, readColumns)));

  // Item 7: the dataset's own average geometry bytes per row, derived from
  // footer metadata only, so `FormatPlugin.estimateBytes` can model the
  // geometry it actually has to write instead of a per-format constant.
  // Measured over the *selected* row groups (the ones this query will
  // read), falling back to every row group in the selected parts when the
  // cascade pruned them all away, so a tiny selection still gets the
  // file's own figure rather than nothing.
  const geometryBytesSource = selectedRowGroups.length > 0 ? selectedRowGroups : perPart.flatMap((p) => p.handle.rowGroups);
  const avgGeometryBytes = avgColumnBytesPerRow(geometryBytesSource, geometryColumn);

  // --- row-count estimate (O12: metadata-only, with a bbox-area-overlap
  // selectivity heuristic when an Area is present) -----------------------
  const maxRows = selectedRowGroups.reduce((n, rg) => n + rg.numRows, 0);
  const noFiltering = !area && (!filter.where || filter.where.length === 0) && !filter.time;
  let rows;
  if (noFiltering) {
    rows = boundedExact(maxRows);
  } else {
    const ratio = area ? estimateAreaOverlapRatio(perPart, areaBBoxes) : 0.5;
    const estimateRows = Math.max(0, Math.min(maxRows, Math.round(maxRows * ratio)));
    rows = boundedRange(0, maxRows, estimateRows, false);
  }
  if (filter.limit !== undefined) rows = capBounded(rows, filter.limit);

  return {
    resolved,
    table,
    geometryColumn,
    covering,
    perPart,
    droppedTimeColumns,
    partStages,
    rowGroupBboxStage,
    rowGroupStatsStage,
    rowGroupWhereStage,
    whereDecidable,
    whereStatsSeen,
    avgGeometryBytes,
    parts,
    /** The plan cache key the part listing was shared under, if any (`evictParts`). */
    partsKey: listing.key ?? null,
    selectedParts,
    allRowGroupsTotal,
    selectedRowGroupsTotal: selectedRowGroups.length,
    maxRowsBeforeLimit: maxRows,
    outputColumns,
    readColumns,
    readBytes,
    rows,
    indexNotes,
    // Which kind of metadata this plan was built from, per design doc §9.5.
    // Additive: a consumer that ignores it is correct, and it is the only
    // way an `estimate()` -- which reads no rows, so never reaches the
    // staleness check on the first read -- can say that its plan is as
    // trustworthy as the index it came from.
    metadataSource:
      perPart.length === 0 || perPart.every((p) => !p.handle.fromIndex)
        ? 'footer'
        : perPart.every((p) => p.handle.fromIndex)
          ? 'index'
          : 'mixed',
    // The REAL range-request count: planning requests this call paid for,
    // plus what each surviving row group's own read will issue. That is one
    // request per run of nearby column chunks, not one per row group -- the
    // number this field used to report, and which was measured as about 4x
    // too low on Sentinel-2's item table (E14). `coalesce.js`'s
    // `plannedRequestCount` reproduces hyparquet's planner and then applies
    // this plan's coalescing policy, and a unit test holds it to what a real
    // read issues.
    requests: requests + selectedRowGroups.reduce((n, rg) => n + plannedRequestCount(rg, readColumns, coalescePolicy), 0),
    // Additive disclosure (`readBytes` keeps its meaning -- the column-chunk
    // bytes, exact, which is what the ceiling gates on). `wasteBytes` is the
    // unwanted bytes coalescing reads to save those requests, and
    // `requestsWithout` what the same plan would cost with `coalesce: false`.
    coalesce: coalescePolicy
      ? {
          ...coalescePolicy,
          wasteBytes: selectedRowGroups.reduce((n, rg) => n + plannedWasteBytes(rg, readColumns, coalescePolicy), 0),
          requestsWithout: requests + selectedRowGroups.reduce((n, rg) => n + plannedRequestCount(rg, readColumns, null), 0),
        }
      : null,
  };
}

/**
 * Approximate selectivity: for each selected row group with a known bbox,
 * the fraction of its bbox area covered by the area's bboxes, weighted by
 * row count. This is a heuristic, not a geometric guarantee (real
 * selectivity depends on how features are distributed within the row
 * group) -- hence `Bounded.exact: false` and the `estimate-wide` warning
 * when the ratio is small relative to `max`.
 */
function estimateAreaOverlapRatio(perPart, areaBBoxes) {
  let weightedRatio = 0;
  let totalRows = 0;
  for (const p of perPart) {
    for (const rg of p.selectedRowGroups) {
      const rgBBox = p.bboxPrune.rowGroupBBoxes.get(rg.index);
      const ratio = rgBBox ? boxOverlapRatio(rgBBox, areaBBoxes) : 1; // no stats: assume no reduction
      weightedRatio += ratio * rg.numRows;
      totalRows += rg.numRows;
    }
  }
  if (totalRows === 0) return 1;
  return Math.max(0.02, Math.min(1, weightedRatio / totalRows));
}

function boxOverlapRatio(box, areaBBoxes) {
  const boxArea = Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
  if (boxArea === 0) return areaBBoxes.some((a) => bboxesIntersect(box, a)) ? 1 : 0;
  let overlapArea = 0;
  for (const a of areaBBoxes) {
    const ox = Math.max(0, Math.min(box[2], a[2]) - Math.max(box[0], a[0]));
    const oy = Math.max(0, Math.min(box[3], a[3]) - Math.max(box[1], a[1]));
    overlapArea += ox * oy;
  }
  return Math.min(1, overlapArea / boxArea);
}

/**
 * Builds the `{name,type}[]` schema array a `FormatPlugin.estimateBytes`
 * expects, from a resolved plan's declared table columns and its output
 * projection. Exported so `download.js` reuses exactly this shape rather
 * than recomputing it.
 * @param {Awaited<ReturnType<typeof planRequest>>} plan
 */
export function schemaFor(plan) {
  const declared = new Map((plan.table.columns ?? []).map((c) => [c.name, c]));
  return plan.outputColumns.map((name) => declared.get(name) ?? { name, type: 'unknown' });
}

/** Generic, format-agnostic bytes-per-row model used when `estimate()` is called standalone (no `OutputRequest` -- see module doc). */
function genericOutputBytesModel(plan) {
  const avgReadBytesPerRow = plan.maxRowsBeforeLimit > 0 ? plan.readBytes.estimate / plan.maxRowsBeforeLimit : 200;
  const EXPANSION = 1.6; // decoded/text output vs on-disk compressed columnar bytes, rough
  const perRow = Math.max(40, avgReadBytesPerRow * EXPANSION);
  return {
    min: plan.rows.min * perRow,
    max: plan.rows.max * perRow,
    estimate: plan.rows.estimate * perRow,
    exact: false,
  };
}

/**
 * The field-wise maximum of two `Bounded` byte models: `a`, unless the
 * floor `b` is higher. `exact` cannot survive a clamp -- neither input was
 * a measurement of the other.
 * @param {import('./bounded.js').Bounded} a
 * @param {import('./bounded.js').Bounded} b
 * @returns {import('./bounded.js').Bounded}
 */
function flooredBy(a, b) {
  if (a.min >= b.min && a.max >= b.max && a.estimate >= b.estimate) return a;
  return { min: Math.max(a.min, b.min), max: Math.max(a.max, b.max), estimate: Math.max(a.estimate, b.estimate), exact: false };
}

/**
 * design doc §3.4. **DEVIATION**: the published signature takes no
 * `OutputRequest`, so the standalone `estimate()` necessarily uses a
 * generic, format-agnostic bytes-per-row model for `outputBytes`
 * (documented on `genericOutputBytesModel`). `download()` recomputes
 * `outputBytes` internally with the real `FormatPlugin.estimateBytes` once
 * it knows the output format, and that more accurate number is what the
 * ceiling check inside `download()` actually uses.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * @param {import('@cngeo/spec').Area|null} area
 * @param {import('./types.js').FilterSpec} filter
 * @param {import('./types.js').DownloadCoreOptions & { signal?: AbortSignal, outputBytesOverride?: import('./bounded.js').Bounded }} [options]
 * @returns {Promise<import('./types.js').Estimate>}
 */
export async function estimate(dataset, area, filter, options = {}) {
  const t0 = performance.now();
  const plan = await planRequest(dataset, area, filter, options);
  return finalizeEstimate(plan, area, filter, options, t0);
}

/**
 * Turn an already-computed `plan` (from `planRequest`) into a public
 * `Estimate`. Split out of `estimate()` so `download()` can reuse the same
 * plan its engine already produced, with the *real* output format's
 * `estimateBytes` in place of the generic model (see module doc comment).
 *
 * `options.output` (an `OutputSpec`) and `options.sink` (`{ kind: string
 * }|null`) are both optional and additive (design doc §7.3/§7.8): when
 * `output.format` names a format `getFormat` can resolve *synchronously*
 * (already registered, or already loaded if it was lazy -- this never
 * triggers a `load()`), the ceiling this function judges the plan against
 * is `effectiveCeiling({ format, sink, overrides: options.ceiling })`
 * instead of one flat default, and -- absent an explicit
 * `outputBytesOverride` -- `outputBytes` itself comes from that format's
 * own `estimateBytes` rather than the generic per-row heuristic. Omitting
 * `options.output` (a plain `estimate()` call with no `OutputRequest`)
 * keeps the generic `outputBytes` model exactly as before; only the
 * ceiling it is judged against changes, since `effectiveCeiling` replaces
 * `defaultCeiling()` for every caller now, formatless or not (an absent
 * `format` is `effectiveCeiling`'s already-conservative default: treated
 * as buffering, `memoryFactorOf`'s factor-3 case).
 *
 * `options.formatOverride` is an internal-only seam (not part of
 * `estimate()`'s documented options): `download()` has ALREADY resolved
 * the real `FormatPlugin` by the time it calls this -- including through
 * its `builtinFormat()` fallback for an unregistered 'geojson'/'geoparquet'
 * -- and passes that exact object here so the ceiling this function
 * derives is computed from the SAME format `outputBytesOverride` was
 * computed from. Without it, a format resolved only through that
 * fallback (never actually in the registry) would be invisible to the
 * `getFormat(options.output.format)` lookup below and silently fall back
 * to the conservative default factor -- wrong whenever the real format is
 * streaming.
 *
 * @param {Awaited<ReturnType<typeof planRequest>>} plan
 * @param {import('@cngeo/spec').Area|null} area
 * @param {import('./types.js').FilterSpec} filter
 * @param {import('./types.js').DownloadCoreOptions & { output?: import('./types.js').OutputRequest, sink?: { kind: string }|null, outputBytesOverride?: import('./bounded.js').Bounded, formatOverride?: import('./types.js').FormatPlugin }} options
 * @param {number} [t0]
 */
export async function finalizeEstimate(plan, area, filter, options = {}, t0 = performance.now()) {
  let format = options.formatOverride ?? (options.output ? getFormat(options.output.format) : undefined);
  // A lazy format that has not loaded yet is invisible to `getFormat()` --
  // but its registered descriptor already declares everything this
  // function reads (`streaming`, `capabilities.memoryFactor`, and usually
  // `estimateBytes`), which is the whole reason a descriptor carries them.
  // Without this, a pre-flight `estimate(..., { output })` for csv/gpkg/
  // flatgeobuf/shapefile fell back to the generic byte model and the
  // factor-3 buffering ceiling, disagreed with what `download()` then did
  // with the real plugin, and changed its own answer once the format had
  // loaded. `suggestedFormatsFor` (download.js) already reads descriptors
  // this way. Listing never triggers a `load()`.
  let ceilingFormat = format;
  if (!format && options.output) {
    const descriptor = formats().find((f) => f.lazy && f.id === options.output.format);
    if (descriptor) {
      ceilingFormat = descriptor;
      // A descriptor without `estimateBytes` still supplies the ceiling;
      // the generic byte model below stands in for the size.
      if (typeof descriptor.estimateBytes === 'function') format = descriptor;
    }
  }
  const sink = options.sink ?? null;
  const ceiling = effectiveCeiling({ format: ceilingFormat, sink, overrides: options.ceiling });

  // Whole-branch review item 9 (one-liners): the public `estimate()`/
  // `download()` surface is safe (`format` here only ever comes from
  // `getFormat()`/`formatOverride`, both of which resolve a real,
  // registered `FormatPlugin` with its own `estimateBytes`). But anyone
  // importing `finalizeEstimate` directly from `src/estimate.js` (its own
  // tests do), or registering a descriptor missing `estimateBytes`, hit a
  // bare `TypeError: format.estimateBytes is not a function` here -- the
  // exact failure mode "codes are the API" (AGENTS.md) exists to prevent.
  // `FORMAT_CAPABILITY` is an existing code (used elsewhere for "this
  // format/source combination isn't supported"); this is that same shape,
  // naming the format instead of inventing a new code.
  if (format && typeof format.estimateBytes !== 'function' && options.outputBytesOverride === undefined) {
    throw new CngError(
      `Format "${format.id ?? '(unknown)'}" has no estimateBytes -- it cannot be used with estimate()/finalizeEstimate without an outputBytesOverride.`,
      'FORMAT_CAPABILITY',
      { context: { formatId: format.id } },
    );
  }

  const modelledBytes =
    options.outputBytesOverride ??
    (format
      ? format.estimateBytes(schemaFor(plan), plan.rows, { avgGeometryBytes: plan.avgGeometryBytes ?? null, geometryColumn: plan.geometryColumn })
      : genericOutputBytesModel(plan));
  // A format whose geometry term had nothing to work from is floored by the
  // generic model.
  //
  // Every `estimateBytes` in this project models geometry from
  // `ctx.avgGeometryBytes` -- the geometry column's own bytes per row, read
  // out of the footer -- and falls back to a flat per-row constant (70 for
  // csv, 220 for geojson) when the footer carries no such figure for it.
  // That constant is a guess about a quantity that routinely dominates the
  // output: measured on a real CSV download, 134 kB modelled against 618 kB
  // written. `genericOutputBytesModel` does not guess -- it derives bytes
  // per row from `readBytes`, the exact compressed size of the column
  // chunks this plan will read, geometry included -- so where the format's
  // own model is blind, that number is the better floor.
  //
  // Narrow on purpose. It applies only when there is no `avgGeometryBytes`
  // AND geometry is actually in the output: a plan whose footer DID report
  // the figure keeps the format's own measured expansion factor (which is
  // what makes a streaming format's estimate better than a generic one),
  // and a `dropGeometry` request is not floored by bytes it will not write.
  const geometryUnmodelled = plan.avgGeometryBytes == null && (plan.outputColumns ?? []).includes(plan.geometryColumn);
  const outputBytes = geometryUnmodelled ? flooredBy(modelledBytes, genericOutputBytesModel(plan)) : modelledBytes;

  /** @type {import('./types.js').EstimateWarning[]} */
  const warnings = [];
  const prunedNatively = plan.rowGroupBboxStage?.basis === 'native geometry statistics';
  // `plan.inMemory` (engine-memory.js): there is no read to narrow, so
  // "row-group pruning cannot narrow the read" would be true only in the
  // sense that there is nothing to prune -- a warning about a cost this
  // path does not have. Every other warning below still applies.
  if (!plan.inMemory && (!plan.covering || plan.covering.kind === 'none') && !prunedNatively) {
    warnings.push({ code: 'no-covering', message: 'This dataset has no bbox covering column; row-group pruning cannot narrow the read.' });
  }
  const singleRowGroupFiles = plan.perPart.filter((p) => p.handle.rowGroups.length === 1 && p.selectedRowGroups.length === 1).length;
  if (singleRowGroupFiles > 0) {
    warnings.push({ code: 'single-row-group', message: 'One or more selected files are a single row group; pruning cannot narrow the read within them.', files: singleRowGroupFiles });
  }
  if (area && !area.filterGeometry) {
    warnings.push({ code: 'degraded-to-bbox', message: "This Area's filter geometry was unavailable or degraded; filtering falls back to its bbox alone." });
  }
  if (area && area.bboxes.length > 1) {
    warnings.push({ code: 'antimeridian-split', boxes: area.bboxes.length });
  }
  if (isEstimateWide(plan.rows)) {
    warnings.push({ code: 'estimate-wide', ratio: plan.rows.estimate > 0 ? plan.rows.max / plan.rows.estimate : Infinity });
  }
  const shareAlike = (plan.resolved.attribution ?? []).filter((a) => a.shareAlike);
  if (shareAlike.length > 0) warnings.push({ code: 'share-alike', attribution: shareAlike });
  // A declared time column the data files do not have (or cannot hold a time
  // in): planning dropped it rather than letting every read fail on it, and
  // this is how the caller finds out the window was not applied to it.
  const droppedTimeColumns = filter.time ? (plan.droppedTimeColumns ?? []) : [];
  if (droppedTimeColumns.length > 0) {
    warnings.push({
      code: 'no-statistics',
      message: `The declared time column(s) ${droppedTimeColumns.map((c) => `"${c}"`).join(', ')} are not in the data files, or cannot be read as a time; the time filter was not applied to them.`,
      columns: droppedTimeColumns,
    });
  } else if (filter.time && plan.rowGroupStatsStage.before === plan.rowGroupStatsStage.after && !plan.table.timeColumn) {
    warnings.push({ code: 'no-statistics', message: 'No declared time column; the time filter could not prune row groups.' });
  }
  // Honest about `where[]` pushdown: say so when the predicate *could*
  // have pruned from statistics but the files carry none for its columns,
  // rather than letting a full scan look like an unselective predicate.
  if (plan.whereDecidable && !plan.whereStatsSeen) {
    warnings.push({ code: 'no-statistics', message: 'No column statistics for the where[] predicate columns; the predicate could not prune row groups and is applied per row after the read.' });
  }
  // `estimatedSeconds` is a rough ETA from a fixed, assumed throughput --
  // never a measurement of this request -- shared by both warnings below
  // so a UI showing one can't disagree with the other (see module doc on
  // `DEFAULT_THROUGHPUT_BYTES_PER_SECOND`).
  const throughputBytesPerSecond = options.throughputBytesPerSecond ?? DEFAULT_THROUGHPUT_BYTES_PER_SECOND;
  const largeDownloadBytes = options.largeDownloadBytes ?? DEFAULT_LARGE_DOWNLOAD_BYTES;
  const estimatedSeconds = Math.round(outputBytes.estimate / throughputBytesPerSecond);
  if (outputBytes.estimate > largeDownloadBytes) {
    warnings.push({ code: 'large-download', bytes: outputBytes.estimate, estimatedSeconds });
  }
  if (estimatedSeconds > SLOW_DOWNLOAD_SECONDS) {
    warnings.push({ code: 'slow-download', estimatedSeconds });
  }
  // A published index that was found and not used (design doc §9.4). Both
  // are informational -- a UI should not show them to an end user -- and
  // both are FLAT, like every other warning code, so a consumer can switch
  // on `w.code` without special-casing them.
  //
  // Deduplicated PER INDEX (keyed on `code` + the index's own URL), not
  // collapsed across the whole plan: a dataset of twelve parts, each with
  // its OWN index, still raises twelve distinct warnings here, one per
  // part's index URL -- which is useful, since each names a different
  // file a UI (or a publisher fixing their catalog) would want to find.
  // What this guards against is the SAME index URL raising the SAME code
  // more than once within one plan (e.g. two parts that happen to share
  // one index document), not "many parts, so summarize".
  const notesSeen = new Set();
  for (const note of plan.indexNotes ?? []) {
    // Deduplicated per URL -- `note.indexUrl` for an index note, `note.url`
    // (the item/mirror-row URL) for a `data-asset-skipped` note. Keyed on
    // whichever the note carries, NOT just `note.indexUrl`: that field is
    // undefined on every `data-asset-skipped` note, and keying on it alone
    // would collapse every such note from every item into one.
    const key = `${note.code} ${note.indexUrl ?? note.url}`;
    if (notesSeen.has(key)) continue;
    notesSeen.add(key);
    if (note.code === 'index-partial') {
      warnings.push({
        code: 'index-partial',
        message: `The published index does not cover ${note.missing.join(', ')}, so the file's own footer was read instead.`,
        indexUrl: note.indexUrl,
        missing: note.missing,
      });
    } else if (note.code === 'data-asset-skipped') {
      // Informational (finding 2a): a `data`-role, plainly-parquet asset
      // was passed over because another asset of the same item/row already
      // qualified as the slice. FIRMS' `aggregate-r5`/`aggregate-r8`
      // (beside `data`) raise this -- correctly: they are a different
      // table, not a bigger answer -- so this is disclosure, not a defect
      // to fix by reading them too.
      warnings.push({
        code: 'data-asset-skipped',
        message: `Asset(s) ${note.assets.join(', ')} were not read as part of this dataset: another asset already qualified as its slice.`,
        url: note.url,
        assets: note.assets,
      });
    } else {
      warnings.push({
        code: 'index-unusable',
        message: `A published index was found and not used (${note.reason}); the file's own footer was read instead.`,
        indexUrl: note.indexUrl,
        reason: note.reason,
      });
    }
  }

  const breaches = [];
  if (plan.rows.max > ceiling.rows) breaches.push('rows');
  if (outputBytes.max > ceiling.outputBytes) breaches.push('outputBytes');
  if (plan.readBytes.max > ceiling.readBytes) breaches.push('readBytes');
  if (plan.selectedParts.length > ceiling.files) breaches.push('files');

  const requestDigest = await sha256Hex(
    JSON.stringify({ dataset: plan.resolved, areaId: area?.id ?? null, filter }),
  );

  return {
    requestDigest,
    rows: plan.rows,
    readBytes: plan.readBytes,
    outputBytes,
    files: { total: plan.parts.length, selected: plan.selectedParts.length },
    rowGroups: { total: plan.allRowGroupsTotal, selected: plan.selectedRowGroupsTotal },
    requests: plan.requests,
    coalesce: plan.coalesce ?? null,
    metadataSource: plan.metadataSource ?? 'footer',
    prune: [...plan.partStages, plan.rowGroupBboxStage, plan.rowGroupStatsStage, plan.rowGroupWhereStage],
    columns: plan.outputColumns,
    warnings,
    ceiling: { exceeded: breaches.length > 0, limits: ceiling, breaches },
    elapsedMs: performance.now() - t0,
  };
}
