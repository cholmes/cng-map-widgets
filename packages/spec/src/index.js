// @cngeo/spec -- public entry point.
//
// Deviation from the design doc's three-build-artifact packaging (§4.1):
// this experiment phase ships plain ESM + JSDoc with NO build step at all
// (not even the bare/.cdn/.bundle split), per the task's explicit
// instruction to pick "plain ESM + JSDoc" for speed. There is exactly one
// source tree; a consumer imports this file directly (from node_modules,
// a relative path, or a self-hosted copy). This file has zero
// dependencies and makes zero network requests, so the externalize-to-CDN
// question (§4.2) does not apply to this package at all.

// The shared types, re-exported so a cross-package annotation can say
// `import('@cngeo/spec').LayerSpec` and have it resolve. A JSDoc typedef is
// module-scoped, so a consumer that only ever sees this entry point cannot
// reach one declared in `layer.js` or `bbox.js` -- these lines are what make
// the type names public, and they cost nothing at runtime.
/** @typedef {import('./bbox.js').BBox} BBox */
/** @typedef {import('./area.js').AreaGeometry} AreaGeometry */
/** @typedef {import('./area.js').AreaAttribution} AreaAttribution */
/** @typedef {import('./layer.js').LayerSpec} LayerSpec */
/** @typedef {import('./layer.js').LayerKind} LayerKind */
/** @typedef {import('./layer.js').LayerAttribution} LayerAttribution */
/** @typedef {import('./errors.js').CngErrorCode} CngErrorCode */
/** @typedef {import('./types.js').Area} Area */
/** @typedef {import('./types.js').AreaDocument} AreaDocument */
/** @typedef {import('./types.js').AreaSimplification} AreaSimplification */
/** @typedef {import('./types.js').Predicate} Predicate */
/** @typedef {import('./types.js').FilterSpec} FilterSpec */
/** @typedef {import('./types.js').SpatialFilter} SpatialFilter */
/** @typedef {import('./types.js').TimeFilter} TimeFilter */
/** @typedef {import('./types.js').ColumnProjection} ColumnProjection */
/** @typedef {import('./types.js').BboxCovering} BboxCovering */

export const VERSION = '0.6.0';

export { AREA_VERSION, generateAreaId, buildArea, validateArea, toAreaDocument, fromAreaDocument } from './area.js';
export {
  bboxOfGeometry,
  crossesAntimeridian,
  computeBBoxes,
  bboxesIntersect,
  bboxContainsPoint,
  bboxCenter,
  scaleBBox,
  unionBBoxes,
} from './bbox.js';
export { normalizeName } from './normalize.js';
export { wkbToGeoJson, wkbToGeoJsonAsync } from './wkb.js';
export { visvalingamRing, ringArea, simplifyToVertexCeiling, vertexCount, totalArea, MAX_SYNC_SIMPLIFY_VERTICES } from './simplify.js';
export { visvalingamRingAsync, simplifyToVertexCeilingAsync } from './simplify-async.js';
export { yieldToMain, forEachChunked } from './yield.js';
export { CngError, CancelledError, CeilingExceededError, isCngError } from './errors.js';
export { LAYER_SPEC, LAYER_KINDS, RENDERABLE_KINDS, validateLayerSpec, layerSlug } from './layer.js';
// The condition model (conditions.js): a reader's query as editable rows,
// compiled into the `where`/`area`/`spatial` of a FilterSpec. Here, not in
// `@cngeo/extract-core`, so that one predicate vocabulary serves a query
// panel, a scene search and a layer's default-selection rule -- see that
// file's header for the full argument.
export {
  OPERATORS,
  OPERATORS_BY_KIND,
  CONDITION_KINDS,
  CONDITION_ERROR_NUMBER,
  CONDITION_ERROR_DATE,
  CONDITION_ERROR_BBOX,
  LON_LAT_CRS,
  isLonLatCrs,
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
} from './conditions.js';
// The CQL2-Text subset (cql2.js): a PUBLISHED selection rule
// (`mosaic:default.filter`) parsed into the same predicate vocabulary a typed
// query compiles to -- here for the same three reasons, see that file's
// header. `where` for the engine; `conditions` for the panel, when the rule
// is a flat AND of comparisons.
export { CQL2_REFUSALS, parseCql2Text, describePredicate, describeWhere } from './cql2.js';
// `cng-pqidx/1.0` (spec-draft/parquet-sidecar.md): a published index of a
// parquet footer. Moved here from `@cngeo/extract-core` (which now
// re-exports these same names) so that `@cngeo/geocoder-core` -- whose
// only runtime dependency is this package -- can read a published
// gazetteer sidecar without depending on extract-core. `coverageMisses` is
// exported too, even though it is an internal helper elsewhere: it is
// what `@cngeo/extract-core`'s `parquet-io.js` imports through that
// package's own re-export file, and that import must keep resolving.
export {
  INDEX_SPEC,
  INDEX_SPEC_1_1,
  specVersionFor,
  widenedBound,
  ParquetIndexError,
  parseParquetIndex,
  metadataFromIndex,
  indexCovers,
  coverageMisses,
  indexFromMetadata,
  jsonableStat,
} from './parquet-index.js';

// §O11: a runtime singleton guard so two different `@cngeo/spec` versions
// loaded on one zero-build page don't silently diverge on `instanceof`
// checks. A second, different version logs one loud warning.
(function registerSingleton() {
  if (typeof globalThis === 'undefined') return;
  const key = Symbol.for('cng.spec');
  const existing = globalThis[key];
  if (existing && existing.version !== VERSION) {
    // eslint-disable-next-line no-console
    console.warn(
      `@cngeo/spec: multiple versions loaded on this page (${existing.version} and ${VERSION}). ` +
        'instanceof checks and Area validation may diverge; the first-loaded version wins.',
    );
    return;
  }
  if (!existing) globalThis[key] = { version: VERSION };
})();
