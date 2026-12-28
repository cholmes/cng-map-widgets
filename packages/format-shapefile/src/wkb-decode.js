// @cngeo/format-shapefile -- minimal WKB -> GeoJSON decoder, 2D, the same
// six types `@cngeo/format-gpkg/src/wkb.js` encodes. Duplicated rather than
// shared: these are independent plugin packages (design doc §3.4 plugin
// seam), each with no dependency on the other or on extract-core's
// internals, matching the project's existing precedent
// (extract-core/src/wkb-geometry.js is its own local decorator rather
// than importing another plugin's copy).

// 2D ONLY, and it REFUSES rather than flattens: a WKB Z/M variant (type
// codes 1001/2001/3001, or EWKB's high bits) is not one of the six here,
// so it raises FORMAT_CAPABILITY and the user picks another format
// instead of quietly losing a coordinate. The one path that cannot refuse
// is a geometry that arrives ALREADY decoded -- a GeoParquet 2.0 column,
// which hyparquet decodes itself (AGENTS.md pitfall 1) -- where a third
// ordinate is dropped by the record writer with no warning. No catalog
// this repo reads publishes 3D geometry today; the README says so.
import { CngError } from '@cngeo/spec';

const TYPE_NAME = { 1: 'Point', 2: 'LineString', 3: 'Polygon', 4: 'MultiPoint', 5: 'MultiLineString', 6: 'MultiPolygon' };

function readPoint(view, c, le) {
  const x = view.getFloat64(c.offset, le); c.offset += 8;
  const y = view.getFloat64(c.offset, le); c.offset += 8;
  return [x, y];
}
function readLine(view, c, le) {
  const n = view.getUint32(c.offset, le); c.offset += 4;
  const pts = new Array(n);
  for (let i = 0; i < n; i++) pts[i] = readPoint(view, c, le);
  return pts;
}
function readRings(view, c, le) {
  const n = view.getUint32(c.offset, le); c.offset += 4;
  const rings = new Array(n);
  for (let i = 0; i < n; i++) rings[i] = readLine(view, c, le);
  return rings;
}

/** @param {Uint8Array} bytes @returns {GeoJSON.Geometry} */
export function wkbToGeoJson(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const c = { offset: 0 };
  const le = view.getUint8(c.offset) === 1; c.offset += 1;
  const type = view.getUint32(c.offset, le); c.offset += 4;
  const name = TYPE_NAME[type];
  if (!name) {
    throw new CngError(
      `@cngeo/format-shapefile: WKB geometry type ${type} is not one this writer handles (it writes 2D Point/LineString/Polygon and their multi- forms; a Z or M variant, or a GeometryCollection, is not among them). Use GeoPackage or GeoParquet for this result.`,
      'FORMAT_CAPABILITY',
      { context: { wkbType: type } },
    );
  }

  if (name === 'Point') return { type: 'Point', coordinates: readPoint(view, c, le) };
  if (name === 'LineString') return { type: 'LineString', coordinates: readLine(view, c, le) };
  if (name === 'Polygon') return { type: 'Polygon', coordinates: readRings(view, c, le) };

  const n = view.getUint32(c.offset, le); c.offset += 4;
  if (name === 'MultiPoint') {
    const pts = new Array(n);
    for (let i = 0; i < n; i++) { c.offset += 5; pts[i] = readPoint(view, c, le); }
    return { type: 'MultiPoint', coordinates: pts };
  }
  if (name === 'MultiLineString') {
    const lines = new Array(n);
    for (let i = 0; i < n; i++) { c.offset += 5; lines[i] = readLine(view, c, le); }
    return { type: 'MultiLineString', coordinates: lines };
  }
  // MultiPolygon
  const polys = new Array(n);
  for (let i = 0; i < n; i++) { c.offset += 5; polys[i] = readRings(view, c, le); }
  return { type: 'MultiPolygon', coordinates: polys };
}

/** True when `v` looks like an already-decoded GeoJSON geometry rather than raw WKB bytes. */
export function isDecodedGeometry(v) {
  return typeof v === 'object' && v !== null && !(v instanceof Uint8Array) && typeof v.type === 'string' && 'coordinates' in v;
}
