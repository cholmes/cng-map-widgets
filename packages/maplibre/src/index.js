// @cngeo/maplibre -- public entry point.

// The type contracts, re-exported so a consumer can name them. A JSDoc
// typedef is module-scoped: without this line a cross-package annotation
// naming it resolves to nothing.
/** @typedef {import('./types.js').GeocoderControlOptions} GeocoderControlOptions */

export const VERSION = '0.6.0';

export { GeocoderControl } from './geocoder-control.js';
export { addAreaLayer } from './area-layer.js';
export { viewportProvider } from './viewport.js';
export { fitAreaBounds } from './fit-bounds.js';
export { LayerManager, registerLayerRenderer } from './layer-manager.js';
export { PMTILES_CDN, loadPmtiles, setPmtilesModules, clearPmtilesModules } from './pmtiles-loader.js';
export { loadTimeline, setTimelineModules, clearTimelineModules, TIMELINE_REQUIRED_EXPORTS } from './timeline-loader.js';
export { pmtilesChunkFormat, describePmtilesChunk } from './timeline/pmtiles-chunk-format.js';
export { timelineFromMetadata } from './timeline/pmtiles-meta.js';
export { planStyle, defaultVectorStyle, opacityPaint } from './renderers/style-plan.js';
export { attributionHtml, sanitizeAttributionHtml } from './layer-attribution.js';
export { LayerControl } from './layer-control.js';
export { createControlAdapter, applyPanelOrder } from './layer-control-adapter.js';
export { urlAddProvider, specsFromUrl, addFromUrl } from './add-providers.js';
export {
  LAYER_CONTROL_VERSION,
  LAYER_CONTROL_CDN,
  loadLayerControl,
  setLayerControlModules,
  clearLayerControlModules,
} from './layer-control-loader.js';

// The built-in renderers. Registered as a side effect of importing this
// module (the way @cngeo/extract-core registers its built-in formats), so a
// `new LayerManager(map)` can draw every kind out of the box. Importing a
// renderer loads none of its dependencies: pmtiles and the deck.gl bundle are
// fetched the first time a layer of that kind is added.
import { registerLayerRenderer } from './layer-manager.js';
import { pmtilesVectorRenderer } from './renderers/pmtiles-vector.js';
import { geojsonRenderer } from './renderers/geojson.js';
import { cogRenderer } from './renderers/cog.js';
import { rasterTilesRenderer } from './renderers/raster-tiles.js';
import { timelineRenderer } from './timeline/timeline-renderer.js';
import { icebergRenderer } from './renderers/iceberg.js';

registerLayerRenderer('pmtiles-vector', pmtilesVectorRenderer);
// A plain MapLibre raster source: no deck.gl, so a page whose collection
// resolves to a server-rendered mosaic never fetches the deck.gl bundle.
registerLayerRenderer('raster-tiles', rasterTilesRenderer);
registerLayerRenderer('geojson', geojsonRenderer);
registerLayerRenderer('cog', cogRenderer);
// `@cngeo/stac` (and icebird, which it fetches) are loaded only when an
// Iceberg layer is added.
registerLayerRenderer('iceberg', icebergRenderer);
// `@cngeo/timeline` itself is fetched only when a timeline layer is added.
registerLayerRenderer('timeline', timelineRenderer);
export { registerChunkFormat } from './timeline/timeline-renderer.js';
export { TimelineControl } from './timeline-control.js';
export { IcebergControl } from './iceberg-control.js';
export { createIcebergModel, icebergSpecFromTable, snapshotLabel, icebergStatusOf, copyStatusOf, entriesFromDataTransfer } from './iceberg-model.js';
export { icebergAddProvider } from './add-providers.js';
export { loadIcebergReader, loadCopyEngine, loadIcebergCopy, setIcebergModules, setCopyEngineModules, clearIcebergModules, ICEBERG_REQUIRED_EXPORTS, ICEBERG_COPY_EXPORTS, COPY_ENGINE_EXPORTS } from './iceberg-loader.js';
export { icebergRenderer, provideIcebergTable, providedIcebergTable, viewBbox, readOptionsFrom, copyOptionsFrom, sampleNote, copyNote, featureFromCopyRow, COPY_SCOPES, COPY_COVERAGE, DEFAULT_MAX_FEATURES, VIEW_DEBOUNCE_MS, DRAW_THROTTLE_MS } from './renderers/iceberg.js';
export { createTimelineModel, timelineStatusOf, presetsFor, inputsFor, selectionTotal, notLoadedBuckets } from './timeline-model.js';
export { createBasemapModel, basemapStatusOf, PORTOLAN_BASEMAPS } from './basemap-model.js';
export { BasemapControl } from './basemap-control.js';
export {
  DECK_BUNDLE_URL,
  DECK_REQUIRED_EXPORTS,
  APPROX_BYTES,
  loadDeck,
  setDeckModules,
  clearDeckModules,
  deckSupport,
} from './deck-loader.js';
export { utmDefinition, registerKnownProjections, KNOWN_UTM_CODES } from './projections.js';
export { decodePoolFor, canStartBlobWorker } from './decode-pool.js';
export { ImagerySearchControl, FOOTPRINTS_SOURCE, FOOTPRINTS_FILL, FOOTPRINTS_LINE } from './imagery-search-control.js';
export { CatalogSearchControl, catalogAddProvider, KIND_LABELS, EXTENT_SOURCE, EXTENT_FILL, EXTENT_LINE } from './catalog-search-control.js';
export { QueryBuilderControl, compileNotice, validationNotice, OPERATOR_LABELS } from './query-builder-control.js';
export { createCatalogSearchModel, catalogStatusOf, extentsGeoJson } from './catalog-search-model.js';
export { createImagerySearchModel, footprintsGeoJson, areaFromBounds, whereFromFilters, statusOf, defaultTimeWindow } from './imagery-search-model.js';
// The seamless raster layer (issue #19) and the selection store every view of
// one collection's item mirror shares (plan D4). The ladder itself is
// `@cngeo/stac`'s `seamlessTiers`; these two put it on a map and keep the
// query panel, the scene search and the layer in step.
export { createSelectionStore, SELECTION_EVENTS } from './selection-store.js';
export { createSeamlessRasterLayer } from './seamless-raster-layer.js';
export {
  createDrawTool,
  rectangleRingFromCorners,
  rectanglePolygonFromCorners,
  isDegenerateRectangle,
  polygonRingFromVertices,
  polygonFromVertices,
  isClosablePolygon,
  isSameScreenPoint,
} from './draw-tool.js';
export {
  createEditTool,
  buildEditedArea,
  openRingOf,
  closeRing,
  moveVertex,
  midpointsOf,
  insertMidpoint,
  deleteVertex,
  largestExteriorRing,
  withExteriorRing,
} from './edit-tool.js';
