// @cngeo/openlayers -- public entry point.
//
// Same packaging deviation as @cngeo/spec/@cngeo/maplibre (see their
// index.js files): plain ESM + JSDoc, no build step, for this experiment
// phase. `ol` is a peer dependency, loaded by the host page -- in a
// bundled app from node_modules, in a zero-build page via an import-map
// prefix entry (`"ol/": "https://cdn.jsdelivr.net/npm/ol@<exact>/"`), per
// design doc §4.2's "pinned, exact CDN URL, never a floating specifier".

// The type contract, re-exported so a consumer can name it. A JSDoc
// typedef is module-scoped: without this line a cross-package annotation
// naming it resolves to nothing.
/** @typedef {import('./types.js').OlGeocoderControlOptions} OlGeocoderControlOptions */

export const VERSION = '0.5.0';

export { GeocoderControl } from './geocoder-control.js';
export { addAreaLayer } from './area-layer.js';
export { viewportProvider } from './viewport.js';
export { fitAreaBounds } from './fit-bounds.js';
export { selectNearestBBox } from './nearest-bbox.js';
export {
  isMercatorCode,
  isLonLatCode,
  lonLatToMercator,
  mercatorToLonLat,
  projectPoint,
  unprojectPoint,
  projectExtent,
  unprojectExtent,
  projectGeometry,
} from './projection.js';
