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

export const VERSION = '0.4.0';

export { layersFromCollection } from './layers-from-collection.js';
export { imageryProfile } from './imagery-profile.js';
export { ImagerySearch, sortScenes } from './imagery-search.js';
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
export { classifyIcebergDocument, resolveIcebergInput, walkStacCatalog, metadataFileNamesFor } from './iceberg-input.js';
export { localEntries, classifyLocalDrop, localIcebergSource, rangeFetchResolver, MAX_LOCAL_BYTES } from './iceberg-local.js';
export { ICEBIRD_VERSION, ICEBIRD_URLS, ICEBIRD_REQUIRED_EXPORTS, loadIcebird, setIcebirdModules, clearIcebirdModules } from './icebird-loader.js';
export { MINISEARCH_URL, loadMinisearch, setMinisearchModules, clearMinisearchModules } from './minisearch-loader.js';
