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
