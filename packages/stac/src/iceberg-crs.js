// @cngeo/stac -- the CRS half of reading an Iceberg table onto a map.
//
// An Iceberg `geometry`/`geography` type carries a CRS as a bare string and
// nothing else: `geometry(EPSG:4269)`, `geography(OGC:CRS84, spherical)`, or
// no argument at all, which the Iceberg spec defines as OGC:CRS84. There is
// no PROJJSON to fall back on, the way a GeoParquet file has, so what can be
// drawn is decided from the code alone:
//
//   1. the lon/lat family (below) passes through untouched;
//   2. EPSG:3857 (and its aliases) is inverted with four lines of arithmetic,
//      because Web Mercator is the one projected CRS common enough to be
//      worth having with no dependency at all;
//   3. anything else needs a definition: either one proj4 already knows, or
//      one the caller supplies in `crsDefinitions` -- which is how
//      @cngeo/maplibre hands in the 221 UTM definitions it already generates
//      (`utmDefinition()`), rather than this package growing a second copy or
//      asking epsg.io on the path to the first feature;
//   4. and when there is none, the table is refused with
//      `ICEBERG_CRS_UNSUPPORTED` naming the code -- never drawn near 0/0.
//
// proj4 itself is lazy and injectable, like every other third-party module in
// these packages: a page that never opens a projected table never fetches it.

import { CngError } from '@cngeo/spec';

/**
 * CRSs that are lon/lat degrees in the order a map wants them.
 *
 * NAD83, ETRS89 and GDA94 are in here rather than reprojected: their offsets
 * from WGS84 are under two metres and tied to moving plates, which is the
 * same stance (and the same reasoning) as @cngeo/maplibre's `projections.js`
 * takes for the GRS80 UTM families. A reader that needs survey accuracy is
 * not reading a browser map layer.
 */
export const LONLAT_CRS = Object.freeze(['OGC:CRS84', 'CRS84', 'EPSG:4326', 'EPSG:4269', 'EPSG:4258', 'EPSG:4283', 'SRID:4326', 'SRID:4269']);

/** Codes that mean Web Mercator (proj4 special-cases the same set). */
const WEB_MERCATOR = Object.freeze(['EPSG:3857', 'EPSG:900913', 'EPSG:3785', 'EPSG:102100', 'EPSG:102113', 'SRID:3857']);

const R = 6378137;
const MERCATOR_EXTENT = Math.PI * R; // 20037508.342789244

/** proj4 2.22.0: the version @cngeo/maplibre already pins. */
export const PROJ4_CDN = 'https://cdn.jsdelivr.net/npm/proj4@2.22.0/+esm';

let injectedProj4 = null;
let loadingProj4 = null;

/**
 * Supply the page's own proj4 instead of fetching it: `import proj4 from
 * 'proj4'; setProj4Module(proj4)`.
 * @param {any} proj4
 */
export function setProj4Module(proj4) {
  injectedProj4 = proj4;
}

/** Undo `setProj4Module`. */
export function clearProj4Module() {
  injectedProj4 = null;
  loadingProj4 = null;
}

/** proj4, lazily. A failed load is not remembered. @returns {Promise<any>} */
export function loadProj4() {
  if (injectedProj4) return Promise.resolve(injectedProj4);
  if (!loadingProj4) {
    const attempt = import(/* @vite-ignore */ PROJ4_CDN)
      .then((mod) => mod.default ?? mod)
      .catch((cause) => {
        throw new CngError(`Couldn't load proj4 from ${PROJ4_CDN}, which this table's CRS needs.`, 'NETWORK', { cause, context: { url: PROJ4_CDN } });
      });
    loadingProj4 = attempt;
    attempt.catch(() => {
      if (loadingProj4 === attempt) loadingProj4 = null;
    });
  }
  return loadingProj4;
}

/**
 * The CRS an Iceberg geo type declares, normalised: `geometry(epsg:4269)` ->
 * `EPSG:4269`, `geography` -> `OGC:CRS84` (the spec's default), and the
 * second argument of a `geography(crs, algorithm)` dropped.
 * @param {unknown} type The field's Iceberg type string.
 * @returns {string|null} null when the type is not a geo type.
 */
export function crsOfGeoType(type) {
  const match = typeof type === 'string' ? type.match(/^(geometry|geography)(?:\((.*)\))?$/i) : null;
  if (!match) return null;
  const declared = match[2]?.split(',')[0]?.trim();
  if (!declared) return 'OGC:CRS84';
  const upper = declared.toUpperCase();
  return upper === 'CRS84' ? 'OGC:CRS84' : upper;
}

/** Is this CRS already lon/lat degrees? */
export function isLonLat(crs) {
  return crs === null || crs === undefined || crs === '' || LONLAT_CRS.includes(String(crs).toUpperCase());
}

/** Web Mercator both ways, with no dependency. */
function webMercatorTransform() {
  return {
    code: 'EPSG:3857',
    forward: ([x, y]) => [(x / MERCATOR_EXTENT) * 180, (360 / Math.PI) * (Math.atan(Math.exp(y / R)) - Math.PI / 4)],
    inverse: ([lon, lat]) => [(lon / 180) * MERCATOR_EXTENT, R * Math.log(Math.tan(Math.PI / 4 + (Math.max(-89.99, Math.min(89.99, lat)) * Math.PI) / 360))],
  };
}

/**
 * A transform from `crs` to lon/lat, or `null` when `crs` IS lon/lat and
 * nothing has to be done. Throws `ICEBERG_CRS_UNSUPPORTED` when the code
 * cannot be resolved to a definition.
 *
 * @param {string|null} crs
 * @param {Object} [options]
 * @param {Record<string, string>} [options.crsDefinitions] proj4 definition strings by code,
 *   e.g. `{ 'EPSG:32610': '+proj=utm +zone=10 +datum=WGS84 …' }`. Consulted before proj4's own.
 * @returns {Promise<{ code: string, forward: (p: number[]) => number[], inverse: (p: number[]) => number[] }|null>}
 */
export async function lonLatTransform(crs, options = {}) {
  if (isLonLat(crs)) return null;
  const code = String(crs).toUpperCase();
  if (WEB_MERCATOR.includes(code)) return webMercatorTransform();

  const supplied = options.crsDefinitions?.[code] ?? options.crsDefinitions?.[String(crs)];
  const unsupported = (why) =>
    new CngError(`This Iceberg table's geometry is in ${crs}, which cannot be drawn on the map: ${why}`, 'ICEBERG_CRS_UNSUPPORTED', {
      retryable: false,
      context: { crs: String(crs) },
    });

  let proj4;
  try {
    proj4 = await loadProj4();
  } catch (cause) {
    if (supplied) throw cause; // a definition we could have used, but no proj4 to use it with
    throw cause;
  }
  let converter;
  try {
    converter = proj4(supplied ?? code, 'EPSG:4326');
  } catch (cause) {
    throw unsupported(supplied ? `proj4 rejected the definition given for it (${cause?.message ?? cause}).` : 'proj4 has no definition for that code, and none was supplied.');
  }
  if (!converter?.forward) throw unsupported('no transform could be built for it.');
  return {
    code,
    forward: (p) => converter.forward(p),
    inverse: (p) => converter.inverse(p),
  };
}

/**
 * A GeoJSON geometry with every position run through `transform.forward`.
 * Returns null when a position comes back as something that is not a finite
 * lon/lat -- proj4 answers for input far outside a projection's domain
 * instead of refusing, and a wrong answer on the map is worse than a gap.
 * @param {any} geometry
 * @param {{ forward: (p: number[]) => number[] }} transform
 */
export function reprojectGeometry(geometry, transform) {
  if (!geometry) return null;
  if (geometry.type === 'GeometryCollection') {
    const geometries = [];
    for (const member of geometry.geometries ?? []) {
      const next = reprojectGeometry(member, transform);
      if (!next) return null;
      geometries.push(next);
    }
    return { type: 'GeometryCollection', geometries };
  }
  let bad = false;
  const walk = (coords) => {
    if (typeof coords[0] === 'number') {
      const [lon, lat] = transform.forward([coords[0], coords[1]]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180.001 || Math.abs(lat) > 90.001) {
        bad = true;
        return coords;
      }
      return coords.length > 2 ? [lon, lat, ...coords.slice(2)] : [lon, lat];
    }
    return coords.map(walk);
  };
  const coordinates = Array.isArray(geometry.coordinates) ? walk(geometry.coordinates) : null;
  if (!coordinates || bad) return null;
  return { ...geometry, coordinates };
}

/**
 * A lon/lat `[w, s, e, n]` expressed in the table's own CRS, so file bounds
 * (which are in that CRS) can be compared with a map view. The box is
 * transformed corner by corner and re-ordered, which is right for the
 * axis-aligned projections this path supports.
 * @param {[number, number, number, number]} bbox
 * @param {{ inverse: (p: number[]) => number[] }|null} transform
 */
export function bboxToCrs(bbox, transform) {
  if (!transform) return bbox;
  const corners = [
    [bbox[0], bbox[1]],
    [bbox[2], bbox[1]],
    [bbox[2], bbox[3]],
    [bbox[0], bbox[3]],
  ].map((p) => transform.inverse(p));
  const xs = corners.map((p) => p[0]).filter(Number.isFinite);
  const ys = corners.map((p) => p[1]).filter(Number.isFinite);
  if (xs.length < 2 || ys.length < 2) return null;
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
