// @cngeo/extract-core -- public entry point.
//
// Deviation from the design doc's three-build-artifact packaging (§4.1),
// matching @cngeo/spec and @cngeo/geocoder-core: this experiment phase ships
// plain ESM + JSDoc with NO build step. A consumer imports this file
// directly; dependencies on hyparquet/hyparquet-writer are loaded lazily
// from pinned CDN URLs (see src/cdn.js), never bundled in.

// The type contracts, re-exported so a consumer can name them. A JSDoc
// typedef is module-scoped: without these lines a cross-package
// annotation naming one resolves to nothing.
/** @typedef {import('./types.js').BboxCovering} BboxCovering */
/** @typedef {import('./types.js').Ceiling} Ceiling */
/** @typedef {import('./types.js').ColumnProjection} ColumnProjection */
/** @typedef {import('./types.js').DatasetColumn} DatasetColumn */
/** @typedef {import('./types.js').DatasetDescriptor} DatasetDescriptor */
/** @typedef {import('./types.js').DatasetPart} DatasetPart */
/** @typedef {import('./types.js').DatasetTable} DatasetTable */
/** @typedef {import('./types.js').DownloadCoreOptions} DownloadCoreOptions */
/** @typedef {import('./types.js').DownloadHandle} DownloadHandle */
/** @typedef {import('./types.js').DownloadRequest} DownloadRequest */
/** @typedef {import('./types.js').DownloadResult} DownloadResult */
/** @typedef {import('./types.js').Engine} Engine */
/** @typedef {import('./types.js').EstimateWarning} EstimateWarning */
/** @typedef {import('./types.js').Estimate} Estimate */
/** @typedef {import('./types.js').FeatureBatch} FeatureBatch */
/** @typedef {import('./types.js').FilterRequirement} FilterRequirement */
/** @typedef {import('./types.js').FilterSpec} FilterSpec */
/** @typedef {import('./types.js').FormatOpenContext} FormatOpenContext */
/** @typedef {import('./types.js').FormatPlugin} FormatPlugin */
/** @typedef {import('./types.js').FormatWriter} FormatWriter */
/** @typedef {import('./types.js').HivePartitionedSource} HivePartitionedSource */
/** @typedef {import('./types.js').OutputRequest} OutputRequest */
/** @typedef {import('./types.js').ParquetSetSource} ParquetSetSource */
/** @typedef {import('./types.js').ParquetSource} ParquetSource */
/** @typedef {import('./types.js').PartitionEnumeration} PartitionEnumeration */
/** @typedef {import('./types.js').PartitionKey} PartitionKey */
/** @typedef {import('./types.js').PartitionValueFilter} PartitionValueFilter */
/** @typedef {import('./types.js').MemorySource} MemorySource */
/** @typedef {import('./types.js').PortolanCollectionSource} PortolanCollectionSource */
/** @typedef {import('./types.js').Predicate} Predicate */
/** @typedef {import('./types.js').PruneStage} PruneStage */
/** @typedef {import('./types.js').Sink} Sink */
/** @typedef {import('./types.js').SpatialFilter} SpatialFilter */
/** @typedef {import('./types.js').StacGeoparquetSource} StacGeoparquetSource */
/** @typedef {import('./types.js').TimeFilter} TimeFilter */
// `CopySource` lives in `working-copy.js` (the working copy's own module,
// not `types.js`), re-exported the same way so `@cngeo/stac`'s
// `icebergCopySource` -- which implements one -- can name it from outside
// this package.
/** @typedef {import('./working-copy.js').CopySource} CopySource */

export const VERSION = '0.5.0';

export { resolveDataset, descriptorFromCollection, collectionDownloadSupport, attributionFromCollection } from './dataset-resolve.js';
// What `table.crs` means, and who accepts it (crs.js). Exported because a
// host that picks the format itself -- portolan-browser's download panel
// does -- wants the same answer this package's gate gives, one step before
// `download()` throws it.
export { normalizeDeclaredCrs, formatAcceptsCrs, assertFormatSupportsCrs, assertSpatialFilterCrs, UNKNOWN_CRS, AREA_CRS } from './crs.js';
export { CDN, loadHyparquet, loadHyparquetWriter, setHyparquetModules, clearHyparquetModules } from './cdn.js';
export { download, downloadRequest } from './download.js';
export { registerFormat, registerLazyFormat, formats, resolveFormat, getFormat, formatLoadState, onFormatState, registerEngine, engines } from './registry.js';
export { memorySink, blobSink, streamSink, fileSystemSink, autoSink } from './sinks.js';
export { createHyparquetEngine, HYPARQUET_ENGINE_ID, DEFAULT_MAX_CONCURRENT_REQUESTS } from './engine-hyparquet.js';
// Rows a host already decoded, written by the same format writers a remote
// download uses (`engine-memory.js`'s module doc for the whole of why).
export { createMemoryDataset, createMemoryEngine, isMemoryDataset, MEMORY_SOURCE_KIND, MEMORY_ENGINE_ID, MEMORY_BATCH_ROWS } from './engine-memory.js';
export { createGeoJsonFormat } from './formats/geojson.js';
export { createGeoParquetFormat } from './formats/geoparquet.js';
export { defaultCeiling, effectiveCeiling, memoryFactorOf, maxOutputBytesOf, requirementsOf, UNBOUNDED_BYTES, MEMORY_BUDGET_DEFAULT } from './ceiling.js';
export { evaluatePredicate, evaluateWhere, getPath } from './predicate.js';
// The condition model. It lives in `@cngeo/spec` (see that file's header for
// why) and is re-exported here, the way `CngError` is, so a consumer that
// knows only this package imports it from one place.
export {
  OPERATORS,
  OPERATORS_BY_KIND,
  CONDITION_KINDS,
  CONDITION_ERROR_NUMBER,
  CONDITION_ERROR_DATE,
  CONDITION_ERROR_BBOX,
  columnKind,
  sridGeometryColumns,
  filterableColumns,
  columnsFromTableColumns,
  columnsFromParquetSchema,
  needsValue,
  newCondition,
  addCondition,
  removeCondition,
  patchCondition,
  retargetCondition,
  columnsForCondition,
  isCompleteCondition,
  completeConditions,
  parseBbox,
  validateConditions,
  conditionColumns,
  conditionsKey,
  conditionToPredicate,
  whereFromConditions,
  compileConditions,
  filterFromConditions,
  describeCondition,
  describeConditions,
  // And the published half of the same model: a `mosaic:default.filter` in
  // CQL2-Text, parsed into this package's own `Predicate` vocabulary
  // (`@cngeo/spec`'s cql2.js).
  CQL2_REFUSALS,
  parseCql2Text,
  describePredicate,
  describeWhere,
} from '@cngeo/spec';
export { rowMatchesArea, bboxIntersectsAny, pointInGeometry, geometriesIntersect, geometryIntersectsArea } from './spatial.js';
export { decodeWkbGeometry, bboxOfAnyGeometry } from './wkb-geometry.js';
export { boundedExact, boundedRange, addBounded, sumBounded, scaleBounded, capBounded, isEstimateWide } from './bounded.js';
export { enumeratePartitions, partitionPruneCascade, resolveMirrorPartUrl } from './partitions.js';
export { pruneRowGroupsByBBox, pruneRowGroupsByTime, pruneRowGroupsByWhere, predicateExcludesRowGroup, avgColumnBytesPerRow, STATS_PRUNABLE_OPS } from './prune.js';
export { createPlanCache, partListingKey, PLAN_CACHE_MAX_ENTRIES } from './plan-cache.js';
// `cng-pqidx/1.0` (spec-draft/parquet-sidecar.md). Exported because the
// format is meant to have other implementations: a publisher generating one
// (`indexFromMetadata`), a CI job validating one (`parseParquetIndex`,
// `ParquetIndexError.reason`), a client deciding whether one can answer a
// query (`indexCovers`), and anyone wanting the metadata object the document
// stands for (`metadataFromIndex`). `INDEX_SPEC` is the one `spec` value a
// 1.0 reader accepts, and what a STAC asset's `cng:index_spec` is compared
// against. The helpers the client seam uses internally (`coverageMisses`,
// `indexUrlForPart`, `projectionFor`) stay internal: they are how THIS
// package wires the format in, not part of it.
export { INDEX_SPEC, parseParquetIndex, metadataFromIndex, indexFromMetadata, indexCovers, ParquetIndexError } from './parquet-index.js';
export { queryRows, describeDataset } from './query.js';
// The working copy: rows already paid for, held in memory, so that
// filtering, sorting and narrowing the extent are local, instant and exact.
// A format fills one by providing a `CopySource`. One ships today:
// `@cngeo/stac`'s `icebergCopySource`, on the Iceberg path. A GeoParquet
// source would be built the same way, over `queryRows`' existing `onRows`
// seam -- there is no such implementor yet.
export {
  COPY_BYTES,
  COPY_MAX_BYTES,
  COPY_MAX_ROWS,
  SCOPE_ENTIRE,
  SCOPE_SUBSET,
  SCOPE_SAMPLE,
  COVERS_INSIDE,
  COVERS_PARTIAL,
  COVERS_OUTSIDE,
  createCopyDefinition,
  definitionIsEmpty,
  definitionBbox,
  createWorkingCopy,
  appendToWorkingCopy,
  copyRowAt,
  copyGeometryAt,
  copyBboxAt,
  createProvenance,
  copyScope,
  queryCopy,
  sortIndexes,
  compareValues,
  coversBbox,
  coversArea,
  decodedBytesOf,
  fillWorkingCopy,
} from './working-copy.js';
export { warmParts } from './estimate.js';
export { remoteByteLength } from './parquet-io.js';
export { COALESCE_DEFAULTS, resolveCoalescePolicy, coalesceRanges, plannedRequestCount, plannedWasteBytes } from './coalesce.js';
export { CngError, CancelledError, CeilingExceededError, isCngError } from '@cngeo/spec';
export { RAW_FORMAT_ID, rawFormatDescriptor, planRaw, rawEstimate } from './raw.js';

import { registerFormat, registerEngine, getFormat, getEngine } from './registry.js';
import { createGeoJsonFormat } from './formats/geojson.js';
import { createGeoParquetFormat } from './formats/geoparquet.js';
import { createHyparquetEngine, HYPARQUET_ENGINE_ID } from './engine-hyparquet.js';
import { createMemoryEngine, isMemoryDataset } from './engine-memory.js';
import { RAW_FORMAT_ID, rawFormatDescriptor, planRaw, rawEstimate } from './raw.js';
import { estimate as estimateDecoded, finalizeEstimate } from './estimate.js';

/**
 * Ruling R14: the public `estimate()` is a thin ROUTER, living here (not in
 * estimate.js) specifically because `raw.js` already imports three
 * constants FROM estimate.js (`DEFAULT_LARGE_DOWNLOAD_BYTES`,
 * `DEFAULT_THROUGHPUT_BYTES_PER_SECOND`, `SLOW_DOWNLOAD_SECONDS`) --
 * estimate.js importing raw.js back would be a cycle. index.js already
 * imports both, so it is the one place that can see both paths without
 * creating one.
 *
 * `options.output?.format === RAW_FORMAT_ID` delegates to `planRaw` +
 * `rawEstimate` -- raw.js's own decode-free planning half, which never
 * opens a parquet footer -- instead of estimate.js's `estimate()`, which
 * would otherwise do exactly the footer reads the whole raw-passthrough
 * path exists to avoid, AND throw: `finalizeEstimate` unconditionally
 * calls `format.estimateBytes(...)` once `getFormat(options.output.format)`
 * resolves a format, and `rawFormatDescriptor` deliberately has no
 * `estimateBytes` (raw.js: "it has no schema/rows model at all" -- its
 * size comes from part metadata, not a schema+rows model).
 *
 * This is the SAME condition `download.js`'s `run()` branches on
 * (`output.format === RAW_FORMAT_ID`, checked before `engine.plan()`), so
 * a caller that pre-flights with this `estimate()` and then calls
 * `download()` sees the same path both times.
 *
 * One consequence, not a bug: `estimate` imported directly from
 * `./estimate.js` (as that file's own unit tests do) does NOT route --
 * only this, the public `@cngeo/extract-core` entry point, does.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * @param {import('@cngeo/spec').Area|null} area
 * @param {import('./types.js').FilterSpec} filter
 * @param {import('./types.js').DownloadCoreOptions & { output?: import('./types.js').OutputRequest, sink?: { kind: string }|null }} [options]
 * @returns {Promise<import('./types.js').Estimate>}
 */
export async function estimate(dataset, area, filter, options = {}) {
  if (options.output?.format === RAW_FORMAT_ID) {
    const rawPlan = await planRaw(dataset, area, filter, options);
    return rawEstimate(rawPlan, filter, options);
  }
  // A memory dataset (`engine-memory.js`) has no parts to list and no
  // footer to read, so `estimateDecoded`'s `planRequest` would fail on it;
  // the memory engine's plan is the same shape, and `finalizeEstimate`
  // takes a plan. Routed here for the same reason the raw path is: this
  // file is the one place that can see every path without a cycle.
  if (isMemoryDataset(dataset)) {
    const t0 = performance.now();
    const engine = options.engine ?? createMemoryEngine();
    const { plan } = await engine.plan(dataset, area, filter, options);
    return finalizeEstimate(plan, area, filter, options, t0);
  }
  return estimateDecoded(dataset, area, filter, options);
}

// Built-in defaults (design doc §3.4: "geojson and geoparquet are in
// core"; design call #2: hyparquet is the default engine). Registered as a
// side effect of importing this module, idempotently.
if (!getFormat('geojson')) registerFormat(createGeoJsonFormat());
if (!getFormat('geoparquet')) registerFormat(createGeoParquetFormat());
if (!getEngine(HYPARQUET_ENGINE_ID)) registerEngine(createHyparquetEngine());
// `createMemoryEngine()` is deliberately NOT registered. The registry is how
// a HOST names an alternative engine for a remote source; the memory engine
// is chosen by `download()` from the dataset's own `source.kind` instead
// (download.js), so registering it would add an entry to `engines()` that
// nothing ever looks up -- and would quietly change what that list reports
// to every existing consumer.
// Task 6 left this unregistered deliberately (its own file has no
// `registerFormat` call); Task 7 registers it here so `formats()` lists
// it for a UI to offer, same as geojson/geoparquet above. It is listed,
// never `getFormat()`-resolved into the normal decode pipeline: `download()`
// branches to the raw path on `output.format === RAW_FORMAT_ID` before any
// `getFormat()`/`resolveFormat()` call is reached (download.js), and
// `suggestedFormatsFor()` skips any registered entry with no
// `estimateBytes` (this descriptor has none -- it has no schema/rows model).
if (!getFormat(RAW_FORMAT_ID)) registerFormat(rawFormatDescriptor);
