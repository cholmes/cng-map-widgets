// @cngeo/extract-core -- WKB geometry decode, extended for Point/MultiPoint
// beyond what @cngeo/spec's `wkbToGeoJson` supports.
//
// @cngeo/spec's decoder is deliberately Polygon(3)/MultiPolygon(6) only (see
// packages/spec/src/wkb.js's module doc: "all CGAZ [geoBoundaries]
// publishes"). NASA FIRMS -- this package's E6 real-dataset stress test --
// is a *point* dataset: every row's `geometry` column is a WKB Point (type
// 1). Both `wkbToGeoJson` (throws "unsupported geometry type 1") and
// `bboxOfGeometry` (reads `geometry.coordinates` as polygon rings; a Point's
// `coordinates` is `[x, y]`, so it throws trying to iterate a number) break
// on every single row, in three places this package calls them: the
// row-level bbox/intersects fallback when a dataset has no bbox covering
// (engine-hyparquet.js -- FIRMS has no covering column at all, so this path
// always runs), and both bundled format writers (geojson.js, geoparquet.js).
// Not an edge case: a hard, whole-dataset blocker, found running this
// package's own E6 stress test against the live FIRMS catalog.
//
// Scope note: extending WKB geometry-type coverage is correctly
// @cngeo/spec's job -- everything else in this system gets its WKB/bbox math
// from there, and a real fix belongs in packages/spec/src/wkb.js +
// bbox.js. This file is a decorator that stays entirely inside
// packages/extract-core (this task's scope boundary): it decodes the WKB
// type byte itself, handles Point/MultiPoint locally, and delegates
// everything else unchanged to @cngeo/spec. A follow-up should fold
// Point/MultiPoint support into @cngeo/spec directly and delete this file.

import { wkbToGeoJson, bboxOfGeometry } from '@cngeo/spec';

const WKB_TYPE_POINT = 1;
const WKB_TYPE_LINESTRING = 2;
const WKB_TYPE_MULTIPOINT = 4;
const WKB_TYPE_MULTILINESTRING = 5;

/** The WKB types this decorator decodes itself rather than delegating. */
const LOCAL_TYPES = new Set([WKB_TYPE_POINT, WKB_TYPE_LINESTRING, WKB_TYPE_MULTIPOINT, WKB_TYPE_MULTILINESTRING]);

/**
 * True when `v` is already a decoded GeoJSON geometry object rather than
 * raw WKB bytes.
 *
 * Why this check exists at all: `parquet-io.js`'s `openParquetFile` passes
 * `geoparquet: false` to hyparquet specifically to suppress ITS auto-decode
 * of a column carrying the *older* GeoParquet convention (a plain
 * BYTE_ARRAY column plus a `geo` key-value-metadata JSON sidecar) -- see
 * that module's doc comment. But FIRMS and s2-stac-geoparquet (this
 * package's E6 real-dataset stress test subjects) are "GeoParquet 2.0":
 * written with the *native* Parquet `GEOMETRY` logical type, a different,
 * newer mechanism. hyparquet auto-decodes a native-logical-type column
 * unconditionally via its own (complete -- Point through
 * GeometryCollection) WKB reader, independent of the `geoparquet` convert
 * flag, which only ever governed the sidecar-metadata heuristic. The
 * result: `row[geometryColumn]` for such a dataset is already a GeoJSON
 * object by the time it reaches this package, not the raw bytes every
 * caller here (and `@cngeo/spec`'s decoders) was written assuming. Found
 * running this package's own E6 stress test against the real FIRMS
 * catalog: without this check, every row crashed trying to read WKB type
 * bytes out of a `{ type: 'Point', coordinates: […] }` object coerced
 * through `new Uint8Array(object)`, which silently produces a zero-length
 * buffer rather than throwing something legible.
 * @param {unknown} v
 */
function isDecodedGeometry(v) {
  if (typeof v !== 'object' || v === null) return false;
  const geometry = /** @type {any} */ (v);
  if (typeof geometry.type !== 'string') return false;
  // A GeometryCollection carries `geometries`, not `coordinates`. Testing only
  // for `coordinates` left it unrecognized, so it took the WKB path and was
  // coerced through `new Uint8Array(object)` -- the very zero-length-buffer
  // trap this function was written to close, reached by the one GeoJSON type
  // it did not match. `src/parquet.js` in portolan-browser decodes WKB type 7
  // into exactly this shape, so a table that renders fine crashed every
  // download with an opaque RangeError.
  return 'coordinates' in geometry || Array.isArray(geometry.geometries);
}

/** @param {Uint8Array|ArrayBuffer} buf */
function toView(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Peek a WKB buffer's geometry type code without fully decoding it. @param {DataView} view */
function peekWkbType(view) {
  const littleEndian = view.getUint8(0) === 1;
  return view.getUint32(1, littleEndian);
}

// A run of `count` xy pairs starting at `offset`. The shape every linear
// WKB body shares: LineString's body, and each MultiLineString part.
function readCoordinates(view, offset, count, littleEndian) {
  const coordinates = new Array(count);
  for (let i = 0; i < count; i++) {
    coordinates[i] = [view.getFloat64(offset, littleEndian), view.getFloat64(offset + 8, littleEndian)];
    offset += 16;
  }
  return { coordinates, offset };
}

/**
 * Decode any WKB geometry this project needs to handle: Point, MultiPoint,
 * LineString and MultiLineString locally (see module doc for why they're
 * not in @cngeo/spec -- the line types joined the list when the live
 * registry benchmarks hit them: us-ntad rail-lines/transit-routes and
 * gridfinder are LineString, portolan-nl nwb_wegen is MultiLineString),
 * everything else via @cngeo/spec's `wkbToGeoJson`.
 * @param {Uint8Array|ArrayBuffer} buf
 * @returns {GeoJSON.Point|GeoJSON.MultiPoint|GeoJSON.LineString|GeoJSON.MultiLineString|GeoJSON.Polygon|GeoJSON.MultiPolygon}
 */
export function decodeWkbGeometry(buf) {
  if (isDecodedGeometry(buf)) return /** @type {any} */ (buf); // see isDecodedGeometry's doc comment
  const view = toView(buf);
  const type = peekWkbType(view);
  if (!LOCAL_TYPES.has(type)) return wkbToGeoJson(buf);

  const littleEndian = view.getUint8(0) === 1;

  if (type === WKB_TYPE_POINT) {
    const x = view.getFloat64(5, littleEndian);
    const y = view.getFloat64(13, littleEndian);
    return { type: 'Point', coordinates: [x, y] };
  }

  if (type === WKB_TYPE_LINESTRING) {
    const numPoints = view.getUint32(5, littleEndian);
    return { type: 'LineString', coordinates: readCoordinates(view, 9, numPoints, littleEndian).coordinates };
  }

  if (type === WKB_TYPE_MULTILINESTRING) {
    // A count, then each part is itself a full nested WKB LineString
    // (byte order + type + count + points) -- the same "each element
    // re-states its own header" shape as MultiPoint below.
    const numLines = view.getUint32(5, littleEndian);
    let offset = 9;
    const coordinates = new Array(numLines);
    for (let i = 0; i < numLines; i++) {
      const innerLE = view.getUint8(offset) === 1;
      offset += 1 + 4; // inner byte-order + inner type (assumed LineString; not re-validated)
      const numPoints = view.getUint32(offset, innerLE);
      offset += 4;
      const part = readCoordinates(view, offset, numPoints, innerLE);
      coordinates[i] = part.coordinates;
      offset = part.offset;
    }
    return { type: 'MultiLineString', coordinates };
  }

  // MultiPoint: a count, then each point is itself a full nested WKB
  // geometry (byte order + type + x + y) -- the same "each element re-states
  // its own header" shape @cngeo/spec's MultiPolygon reader already relies
  // on for its inner Polygons.
  const numPoints = view.getUint32(5, littleEndian);
  let offset = 9;
  const coordinates = new Array(numPoints);
  for (let i = 0; i < numPoints; i++) {
    const innerLE = view.getUint8(offset) === 1;
    offset += 1 + 4; // inner byte-order + inner type (assumed Point; not re-validated)
    coordinates[i] = [view.getFloat64(offset, innerLE), view.getFloat64(offset + 8, innerLE)];
    offset += 16;
  }
  return { type: 'MultiPoint', coordinates };
}

/**
 * The inverted box an EMPTY position list produces: west above east, south
 * above north, so `rowMatchesArea` finds no overlap with any area. A geometry
 * with no coordinates covers no ground, and must not be taken to cover all of
 * it.
 */
const EMPTY_BBOX = /** @type {const} */ ([Infinity, Infinity, -Infinity, -Infinity]);

/**
 * Grow `into` to cover every position. Accumulating in place is what keeps an
 * empty part harmless: boxing each part on its own and then boxing the corners
 * fed the inverted `EMPTY_BBOX` of an empty part back in as two real corners
 * (`[Infinity, Infinity]` and `[-Infinity, -Infinity]`), which collapsed the
 * union to the whole world -- so one empty part in a MultiLineString made its
 * row match EVERY area, and a spatially filtered download wrote rows from the
 * other side of the planet.
 * @param {[number, number, number, number]} into
 * @param {readonly GeoJSON.Position[]} positions
 */
function growBbox(into, positions) {
  for (const [x, y] of positions) {
    if (x < into[0]) into[0] = x;
    if (y < into[1]) into[1] = y;
    if (x > into[2]) into[2] = x;
    if (y > into[3]) into[3] = y;
  }
  return into;
}

function bboxOfPositions(positions) {
  return growBbox(/** @type {[number, number, number, number]} */ ([...EMPTY_BBOX]), positions);
}

/**
 * bbox of any geometry this project needs to handle: the point and line
 * types locally, everything else via @cngeo/spec's `bboxOfGeometry`.
 * @param {GeoJSON.Point|GeoJSON.MultiPoint|GeoJSON.LineString|GeoJSON.MultiLineString|GeoJSON.Polygon|GeoJSON.MultiPolygon|GeoJSON.GeometryCollection} geometry
 * @returns {[number, number, number, number]}
 */
export function bboxOfAnyGeometry(geometry) {
  if (geometry.type === 'Point') {
    const [x, y] = geometry.coordinates;
    return [x, y, x, y];
  }
  if (geometry.type === 'MultiPoint' || geometry.type === 'LineString') {
    return bboxOfPositions(geometry.coordinates);
  }
  if (geometry.type === 'MultiLineString') {
    const box = /** @type {[number, number, number, number]} */ ([...EMPTY_BBOX]);
    for (const part of geometry.coordinates) growBbox(box, part);
    return box;
  }
  if (geometry.type === 'GeometryCollection') {
    // `@cngeo/spec`'s `bboxOfGeometry` reads `coordinates` as rings, so a
    // collection reached it as `poly is not iterable`. Union the members.
    const box = /** @type {[number, number, number, number]} */ ([...EMPTY_BBOX]);
    for (const member of geometry.geometries ?? []) {
      const [w, s2, e, n] = bboxOfAnyGeometry(member);
      growBbox(box, [[w, s2], [e, n]]);
    }
    return box;
  }
  return bboxOfGeometry(geometry);
}
