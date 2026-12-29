// @cngeo/stac -- public entry point.
//
// Plain ESM + JSDoc, no build step, like every other @cngeo package.
// Headless: no DOM, no map library.
//
// Scope (design: docs/superpowers/specs/2026-11-25-map-widgets-design.md):
//   - layersFromCollection(): a STAC collection -> LayerSpec[] (Phase 1)
//   - imageryProfile() + ImagerySearch: scene search over STAC-GeoParquet (Phase 2)
//   - CatalogIndex: search over a collections.parquet index (Phase 3)
//   - chunksFromStac(): time chunks for @cngeo/timeline (Phase 4)
//
// The collection -> DatasetDescriptor derivation stays in
// @cngeo/extract-core (`descriptorFromCollection`); this package imports it
// rather than duplicating it.

export const VERSION = '0.5.0';

export { layersFromCollection } from './layers-from-collection.js';
export { imageryProfile } from './imagery-profile.js';
export { ImagerySearch, sortScenes, rescaleFromAsset } from './imagery-search.js';
export { CatalogIndex } from './catalog-index.js';
export { RENDER_FIELDS, renderFromLayers, layersFromRender } from './render-column.js';
export { chunksFromStac } from './chunks-from-stac.js';
export { openIcebergTable, openIcebergTableWith, IcebergTable, splitMetadataUrl, geometryBbox, boxesIntersect, decodeGeoBound, rowRangesForBbox,
  clipRanges, settleIntegers, WKB_COLUMN_NAMES, DEFAULT_FEATURE_LIMIT, DEFAULT_BYTE_BUDGET } from './iceberg-table.js';
export { ICEBERG_MEDIA_TYPE, isIcebergAsset, icebergAssetOf, icebergLayerSource, openIcebergFromCollection } from './iceberg-asset.js';
export {
  crsOfGeoType,
  isLonLat,
  lonLatTransform,
  reprojectGeometry,
  bboxToCrs,
  projectBox,
  BOX_EDGE_SAMPLES,
  lookupCrsDefinition,
  setCrsRegistry,
  clearCrsRegistry,
  LONLAT_CRS,
  PROJ4_CDN,
  EPSG_DEFINITION_URL,
  loadProj4,
  setProj4Module,
  clearProj4Module,
} from './iceberg-crs.js';
// The Iceberg half of the working copy (`@cngeo/extract-core`'s
// `working-copy.js`): an open table as a `CopySource`, pinned to one snapshot.
export { icebergCopySource, ICEBERG_COPY_SOURCE_ID } from './iceberg-copy.js';
export { classifyIcebergDocument, resolveIcebergInput, walkStacCatalog, walkIcebergRest, metadataFileNamesFor } from './iceberg-input.js';
export { localEntries, classifyLocalDrop, localIcebergSource, rangeFetchResolver, MAX_LOCAL_BYTES } from './iceberg-local.js';
export { ICEBIRD_VERSION, ICEBIRD_URLS, ICEBIRD_REQUIRED_EXPORTS, loadIcebird, setIcebirdModules, clearIcebirdModules } from './icebird-loader.js';

// The seamless raster layer's headless half (issue #19): the stac-mosaic
// extension read off a collection, its default-selection rule evaluated into
// the one predicate model, the tiles service's raster branch, and the tier
// ladder itself. No DOM and no map library, so `@cngeo/maplibre`'s adapter,
// a Vue host and a QGIS plugin decide the ladder the same way.
export { MOSAIC_PREFIX, MOSAIC_SCHEMA, SLICE_TYPES, LATEST, mosaicProfile, resolveSelection, compareSlices, sortSlices, latestSlice, seriesOf } from './mosaic.js';
export {
  RASTER_KINDS,
  lookupUrl,
  shardUrl,
  rasterTilejsonUrl,
  shardPrefix,
  resolveRasterRecords,
  rasterTilejsonFields,
  loadRasterTilejson,
  rasterPreset,
  resolveMosaicTileset,
  resolveCogTileset,
  rasterTilesSource,
  preferServerTiles,
} from './tiles-service.js';
export { seamlessTiers, tiersAtZoom, showingAt, zoomFromGsd, DEFAULT_MAX_ITEMS, DEFAULT_MAX_ROW_GROUPS, DEFAULT_FOOTPRINT_LIMIT } from './seamless.js';
export { MINISEARCH_URL, loadMinisearch, setMinisearchModules, clearMinisearchModules } from './minisearch-loader.js';
