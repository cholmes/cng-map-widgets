// @cngeo/stac -- internal: media-type comparisons that ignore parameters.
//
// `application/vnd.pmtiles; version=3` and `image/tiff; application=geotiff`
// are the same base type as `application/vnd.pmtiles` and `image/tiff`; a
// bare `===` on the raw string misses both. Not exported from
// `src/index.js`: this is plumbing, not part of the package's public surface.

/**
 * The media type before any `;` parameter, trimmed and lower-cased.
 * `'application/vnd.pmtiles; version=3'` -> `'application/vnd.pmtiles'`.
 * @param {unknown} value
 * @returns {string} `''` for anything that is not a string.
 */
export function baseMediaType(value) {
  return typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : '';
}

/**
 * Any TIFF, with or without a declared COG profile: many catalogs publish a
 * Cloud-Optimized GeoTIFF typed `image/tiff` or `image/tiff; application=geotiff`,
 * with no `profile=cloud-optimized` parameter at all.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTiffType(value) {
  return /tiff/i.test(typeof value === 'string' ? value : '');
}
