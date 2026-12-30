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
//   3. anything else needs a definition, looked for in this order: one the
//      caller supplies in `crsDefinitions` -- which is how @cngeo/maplibre
//      hands in the 221 UTM definitions it already generates
//      (`utmDefinition()`) rather than this package growing a second copy or
//      a network round trip for a zone it can compute; then one proj4 already
//      knows; then the EPSG registry, fetched once per code and cached;
//   4. and when the registry has none either, the table is refused with
//      `ICEBERG_CRS_UNSUPPORTED` naming the code -- never drawn near 0/0.
//
// WHY A REGISTRY AT ALL, when every other third-party fetch in these packages
// is a pinned module: a State Plane zone cannot be generated the way a UTM
// zone can. Each of the ~120 US zones has its own standard parallels and
// false origin, and local-government data -- parcels, flood zones, zoning --
// is published in them as a matter of course. Two of the ten Iceberg testbed
// tables are State Plane in US SURVEY FEET (EPSG:3566 Utah Central,
// EPSG:2263 New York Long Island), and refusing them would fail on a large
// share of the real data this widget exists for. The alternative to one
// cached lookup is shipping the EPSG database, which is megabytes.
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

/**
 * Where a definition for an unknown EPSG code is looked up. `{code}` is the
 * numeric part.
 *
 * epsg.io, and `.proj4` rather than `.json`, for three measured reasons
 * (2026-12-03): it answers `Access-Control-Allow-Origin: *`, so a page can
 * read it; a PROJ string is what proj4 takes directly, with no PROJJSON
 * translation step to get the prime meridian or the axis order wrong; and it
 * carries `+units=us-ft` for the State Plane zones, which is the one thing
 * that must not be lost. It is also already on this repo's COG path --
 * deck.gl-raster's registry asks the same host -- so it is not a new
 * dependency for a page, just a newly explicit one.
 *
 * It IS a request to a host that is neither the page's nor the data's. It is
 * made once per code, only for a CRS that is neither lon/lat nor supplied by
 * the caller, and `setCrsRegistry()` replaces it with your own.
 */
export const EPSG_DEFINITION_URL = 'https://epsg.io/{code}.proj4';

/** @type {((code: string) => Promise<string|null>)|null} */
let registry = null;
/** @type {Map<string, Promise<string|null>>} */
const definitions = new Map();

/**
 * Replace the EPSG lookup: a host that ships its own definitions, a page
 * that will not talk to a third party, or a test.
 * `setCrsRegistry(async (code) => defs[code] ?? null)`. Pass `null` to make
 * every unknown code a refusal with no request at all.
 * @param {((code: string) => Promise<string|null>)|null|undefined} lookup
 */
export function setCrsRegistry(lookup) {
  registry = typeof lookup === 'function' ? lookup : lookup === null ? async () => null : null;
  definitions.clear();
}

/** Undo `setCrsRegistry` (back to epsg.io) and forget what was looked up. */
export function clearCrsRegistry() {
  registry = null;
  definitions.clear();
}

/**
 * The PROJ definition of `code`, from the registry, or null when it has
 * none. Looked up once per code; a failure is not remembered, so a lookup
 * that failed on a flaky network is tried again next time.
 *
 * `options.signal` is deliberately NOT passed to the fetch. The promise is
 * SHARED by every caller asking for the same code, so binding it to the first
 * caller's signal let one cancelled layer abort a lookup a live layer was
 * awaiting -- which surfaced as `ICEBERG_CRS_UNSUPPORTED` on a table that is
 * perfectly drawable. One small text file, fetched once per code, is not
 * worth that. The signal is still honoured everywhere ELSE on the read path.
 * @param {string} code e.g. `EPSG:2263`
 * @param {{ fetch?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<string|null>}
 */
export function lookupCrsDefinition(code, options = {}) {
  const held = definitions.get(code);
  if (held) return held;
  const attempt = (async () => {
    if (registry) return registry(code);
    // Only a numeric EPSG/SRID code can be looked up. An authority this
    // cannot address (`ESRI:102739`, a WKT string) is a refusal, not a
    // request, so the caller gets a message instead of a 404 round trip.
    const match = /^(?:EPSG|SRID):(\d+)$/i.exec(code);
    if (!match) return null;
    const url = EPSG_DEFINITION_URL.replace('{code}', match[1]);
    const doFetch = options.fetch ?? globalThis.fetch;
    const response = await doFetch(url);
    if (!response.ok) return null;
    const text = (await response.text()).trim();
    // A code it does not have answers 200 with an HTML page or an empty
    // body, so the shape is checked rather than the status.
    return text.startsWith('+proj=') ? text : null;
  })();
  definitions.set(code, attempt);
  attempt.catch(() => {
    if (definitions.get(code) === attempt) definitions.delete(code);
  });
  return attempt;
}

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

  const proj4 = await loadProj4();
  // A definition the caller gave wins; then one proj4 ships (4326, 3857, the
  // WGS84 UTM zones); then the registry, once per code.
  let definition = supplied;
  if (!definition && !proj4.defs?.(code)) {
    try {
      definition = await lookupCrsDefinition(code, { fetch: options.fetch, signal: options.signal });
    } catch (cause) {
      throw new CngError(`The definition of ${crs} could not be looked up: ${cause?.message ?? cause}`, 'ICEBERG_CRS_UNSUPPORTED', {
        cause,
        // Retryable, unlike the other refusals here: the CRS may be fine and
        // the network not.
        retryable: true,
        context: { crs: String(crs), url: EPSG_DEFINITION_URL.replace('{code}', code.replace(/^\D+:/, '')) },
      });
    }
    if (!definition && !proj4.defs?.(code)) {
      throw unsupported(`neither proj4 nor the EPSG registry has a definition for it.`);
    }
  }
  let converter;
  try {
    converter = proj4(definition ?? code, 'EPSG:4326');
  } catch (cause) {
    throw unsupported(`proj4 rejected its definition (${cause?.message ?? cause}).`);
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
 * How many points are sampled along each edge of a box being transformed.
 * Four corners are not enough for a CONIC projection -- Lambert Conformal
 * Conic, which every US State Plane zone is -- because its parallels curve:
 * the northern edge of a box bows away from the corners, so a corner-only
 * box is too small, and a view box that is too small prunes away files and
 * row groups that really do hold features in view. Measured on EPSG:2263
 * (New York Long Island, US survey feet), a 1-degree view: the corner-only
 * box misses about 300 m of the curved edge. Nine points an edge brings that
 * under a metre, for 32 proj4 calls per read.
 */
export const BOX_EDGE_SAMPLES = 9;

/**
 * The outline of a box, sampled along its edges, in the box's own units.
 *
 * It interpolates `bbox[0] -> bbox[2]` linearly, which is the long way round
 * for an ANTIMERIDIAN-WRAPPED lon/lat box (`w > e`, e.g. `[170, -10, -170,
 * 10]`). That is deliberately not handled here: the callers normalise such a
 * box to the full longitude range BEFORE it reaches a transform
 * (`unwrapViewBbox`), so what arrives is always `w <= e`. Were one to slip
 * through, the samples would cover more of the world than the view, which
 * widens the projected box and therefore prunes LESS -- the conservative
 * failure, not a wrong box.
 */
function outline(bbox, samples = BOX_EDGE_SAMPLES) {
  const points = [];
  const steps = Math.max(2, samples) - 1;
  for (let i = 0; i <= steps; i++) {
    const fx = bbox[0] + ((bbox[2] - bbox[0]) * i) / steps;
    const fy = bbox[1] + ((bbox[3] - bbox[1]) * i) / steps;
    points.push([fx, bbox[1]], [fx, bbox[3]], [bbox[0], fy], [bbox[2], fy]);
  }
  return points;
}

/**
 * The smallest box in `units` that holds every point of `bbox`'s outline,
 * or null when the transform cannot express the whole box.
 *
 * ANY non-finite sample makes the answer null, not just all of them. A view
 * that reaches outside a projection's domain -- a State Plane or UTM zone,
 * next to which proj4 happily answers Infinity rather than refusing -- loses
 * some edge samples and keeps others, and the box the survivors describe is
 * SMALLER than the view. Pruning files and row groups against a box that is
 * too small drops data that really is in view, and reports `complete: true`
 * while doing it. A null here becomes `bboxUnusable` on the read, which says
 * so.
 * @param {[number, number, number, number]} bbox
 * @param {(p: number[]) => number[]} project
 */
export function projectBox(bbox, project) {
  const points = outline(bbox).map((p) => project(p));
  if (!points.length) return null;
  if (!points.every((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]))) return null;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * A lon/lat view box with any antimeridian wrap taken out of it: `w > e`
 * means the box spans the dateline, and every pruning rule here compares
 * `[xmin, …, xmax]` boxes with `boxesIntersect`, which reads such a box as
 * its own COMPLEMENT -- so a file at 175°E would be pruned away from a view
 * of 170°E..170°W. Widening the longitude span to the whole world prunes by
 * latitude only: less narrowing, never a wrong answer.
 * @param {[number, number, number, number]|null} bbox `[w, s, e, n]` in lon/lat
 */
export function unwrapViewBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return bbox;
  return bbox[0] > bbox[2] ? [-180, bbox[1], 180, bbox[3]] : bbox;
}

/**
 * A lon/lat `[w, s, e, n]` expressed in the table's own CRS, so file bounds
 * and row-group bounds (which are in that CRS) can be compared with a map
 * view. Sampled along the edges, not just at the corners: see
 * `BOX_EDGE_SAMPLES`.
 * @param {[number, number, number, number]} bbox
 * @param {{ inverse: (p: number[]) => number[] }|null} transform
 */
export function bboxToCrs(bbox, transform) {
  if (!transform) return bbox;
  return projectBox(bbox, (p) => transform.inverse(p));
}
