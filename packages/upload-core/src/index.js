// @cngeo/upload-core -- public entry point.
//
// Same packaging deviation as @cngeo/spec/@cngeo/geocoder-core/@cngeo/maplibre
// (see their index.js files): plain ESM + JSDoc, no build step, for this
// experiment phase. Zero runtime dependencies beyond @cngeo/spec -- no
// network, no CDN externalization question (design doc §4.2) applies.

// The type contracts, re-exported so a consumer can name them. A JSDoc
// typedef is module-scoped: without these lines a cross-package
// annotation naming one resolves to nothing.
/** @typedef {import('./types.js').GeometryReader} GeometryReader */
/** @typedef {import('./types.js').UploadOptions} UploadOptions */
/** @typedef {import('./types.js').UploadResult} UploadResult */
/** @typedef {import('./types.js').UploadWarning} UploadWarning */
/** @typedef {import('./types.js').AreaRepair} AreaRepair */
/** @typedef {import('./types.js').Unsubscribe} Unsubscribe */

export const VERSION = '0.6.0';

export { areaFromFile, areaFromGeoJson, attachDropTarget, registerReader } from './upload.js';
export { geoJsonReader } from './geojson-reader.js';
export { repairFeatures } from './repair.js';
export { extractRawFeatures, detectDeclaredCrs } from './geojson-parse.js';
