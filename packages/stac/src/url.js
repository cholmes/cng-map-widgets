// @cngeo/stac -- internal: one `httpUrl` for the three modules that each had
// their own copy (catalog-index.js, imagery-search.js, layers-from-collection.js).
//
// Not exported from `src/index.js`: this is plumbing, not part of the
// package's public surface.

/**
 * Some catalogs publish a PMTiles href wrapped in a `pmtiles://` scheme --
 * `pmtiles://https://host/x.pmtiles` -- which `new URL()` reads as protocol
 * `pmtiles:`, not `https:`. Stripping the wrapper before resolving is safe
 * unconditionally: no OTHER href legitimately starts with the literal text
 * `pmtiles://`.
 */
function unwrapPmtilesScheme(value) {
  return typeof value === 'string' ? value.replace(/^pmtiles:\/\//i, '') : value;
}

/**
 * `value` as an absolute http(s) URL (resolved against `base` when given),
 * or `undefined` for anything a browser cannot fetch (`s3://`, `gs://`,
 * junk, or a `pmtiles://`-wrapped address that still isn't http(s)).
 * @param {unknown} value
 * @param {string} [base]
 * @returns {string|undefined}
 */
export function httpUrl(value, base) {
  const href = unwrapPmtilesScheme(value);
  if (typeof href !== 'string' || !href) return undefined;
  try {
    const url = base ? new URL(href, base) : new URL(href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
