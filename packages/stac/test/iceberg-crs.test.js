import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LONLAT_CRS,
  bboxToCrs,
  clearProj4Module,
  crsOfGeoType,
  isLonLat,
  lonLatTransform,
  reprojectGeometry,
  setProj4Module,
} from '../src/iceberg-crs.js';

// An Iceberg geo type carries a CRS as a bare string and nothing else -- no
// PROJJSON to fall back on, the way a GeoParquet file has. So every decision
// here is made from that one string, and getting it wrong does not throw: it
// draws the data somewhere near 0/0. That is what these tests are about.

// --- crsOfGeoType ----------------------------------------------------------

for (const [type, expected] of [
  ['geometry', 'OGC:CRS84'],
  ['geography', 'OGC:CRS84'],
  ['geometry(EPSG:4269)', 'EPSG:4269'],
  ['geometry(OGC:CRS84)', 'OGC:CRS84'],
  // The spec writes the lon/lat default either way; both must normalise to one
  // name, or `isLonLat` would reproject one of them.
  ['geometry(CRS84)', 'OGC:CRS84'],
  ['geography(OGC:CRS84, spherical)', 'OGC:CRS84'],
  ['geography(EPSG:4326, vincenty)', 'EPSG:4326'],
  ['GEOMETRY(epsg:32610)', 'EPSG:32610'],
  ['geometry( EPSG:3857 )', 'EPSG:3857'],
]) {
  test(`crsOfGeoType: \`${type}\` declares ${expected}`, () => {
    assert.equal(crsOfGeoType(type), expected);
  });
}

for (const type of ['string', 'long', 'binary', 'geometryish', 'struct', '', undefined, null, 42, { type: 'geometry' }]) {
  test(`crsOfGeoType: ${JSON.stringify(type)} is not a geo type`, () => {
    assert.equal(crsOfGeoType(type), null);
  });
}

// --- isLonLat --------------------------------------------------------------

test('isLonLat: the whole lon/lat family, and the absent CRS the spec defines as lon/lat', () => {
  for (const crs of LONLAT_CRS) assert.equal(isLonLat(crs), true, crs);
  for (const crs of [null, undefined, '']) assert.equal(isLonLat(crs), true, String(crs));
  // Case does not matter: a type can write `epsg:4326`.
  assert.equal(isLonLat('epsg:4326'), true);
  assert.equal(isLonLat('ogc:crs84'), true);
  for (const crs of ['EPSG:3857', 'EPSG:32610', 'EPSG:2263', 'ESRI:102003']) assert.equal(isLonLat(crs), false, crs);
});

test('isLonLat: NAD83, ETRS89 and GDA94 pass through rather than reproject', () => {
  // Their offsets from WGS84 are under two metres and tied to moving plates:
  // the same stance @cngeo/maplibre's projections.js takes for the GRS80 UTM
  // families. Reprojecting them would need proj4 on the path to the first
  // feature for no visible gain.
  for (const crs of ['EPSG:4269', 'EPSG:4258', 'EPSG:4283']) assert.equal(isLonLat(crs), true, crs);
});

// --- lonLatTransform -------------------------------------------------------

test('lonLatTransform: a lon/lat CRS needs no transform at all', async () => {
  for (const crs of [null, 'OGC:CRS84', 'EPSG:4326', 'EPSG:4269']) {
    assert.equal(await lonLatTransform(crs), null, String(crs));
  }
});

test('lonLatTransform: Web Mercator is built in, with no proj4 fetched', async () => {
  // No proj4 is injected in this test, and the CDN import would fail in Node:
  // reaching an answer at all proves the arithmetic path was taken.
  clearProj4Module();
  const transform = await lonLatTransform('EPSG:3857');
  assert.equal(transform.code, 'EPSG:3857');

  // The defining property of Web Mercator's square world: the extent in
  // metres is the half-circumference, and it falls at 85.0511…°. Checking
  // against that rather than a remembered city pair means the assertion is
  // derived from the projection's own definition.
  assert.ok(Math.abs(transform.forward([0, 20037508.342789244])[1] - 85.05112877980659) < 1e-9, 'north edge');
  assert.ok(Math.abs(transform.inverse([0, 85.05112877980659])[1] - 20037508.342789244) < 1e-6, 'north edge, back');

  // And a real point round trips within a metre, which is the precision a
  // map needs: London, 51.5 N, 0.1227 W.
  const [x, y] = transform.inverse([-0.1227, 51.5]);
  const [lon, lat] = transform.forward([x, y]);
  assert.ok(Math.abs(lon - -0.1227) < 1e-9, `lon ${lon}`);
  assert.ok(Math.abs(lat - 51.5) < 1e-9, `lat ${lat}`);
  assert.ok(Math.abs(x - -13658.9) < 1 && Math.abs(y - 6710219.08) < 1, `metres ${x}, ${y}`);
});

test('lonLatTransform: Web Mercator at the origin and near the pole stays finite', async () => {
  const transform = await lonLatTransform('EPSG:3857');
  assert.deepEqual(transform.forward([0, 0]), [0, 0]);
  // The projection is undefined AT the pole, so the inverse clamps rather
  // than returning Infinity -- an infinite bound would prune every file.
  const [, y] = transform.inverse([0, 90]);
  assert.ok(Number.isFinite(y) && y > 20_000_000, `clamped northing ${y}`);
  const [lonAlias] = transform.forward([20037508.342789244, 0]);
  assert.ok(Math.abs(lonAlias - 180) < 1e-6);
});

for (const alias of ['EPSG:900913', 'EPSG:3785', 'EPSG:102100', 'EPSG:102113', 'SRID:3857']) {
  test(`lonLatTransform: ${alias} is Web Mercator too`, async () => {
    const transform = await lonLatTransform(alias);
    assert.equal(transform.code, 'EPSG:3857');
  });
}

/** A proj4 stand-in that knows exactly one definition and refuses the rest, as proj4 itself does. */
function stubProj4(known = {}) {
  const calls = [];
  const fn = (from, to) => {
    calls.push([from, to]);
    const def = known[from];
    if (!def) throw new Error(`unknown projection information ${from}`);
    return {
      forward: ([x, y]) => [x / def, y / def],
      inverse: ([x, y]) => [x * def, y * def],
    };
  };
  fn.calls = calls;
  return fn;
}

test('lonLatTransform: a code proj4 cannot resolve is refused, naming the CRS', async () => {
  // The alternative is a layer drawn near 0/0 with no error, which is the one
  // outcome this module exists to prevent.
  setProj4Module(stubProj4());
  try {
    await assert.rejects(
      () => lonLatTransform('EPSG:2263'),
      (err) => {
        assert.equal(err.code, 'ICEBERG_CRS_UNSUPPORTED');
        assert.equal(err.retryable, false);
        assert.equal(err.context.crs, 'EPSG:2263');
        assert.match(err.message, /EPSG:2263/);
        assert.match(err.message, /none was supplied/);
        return true;
      },
    );
  } finally {
    clearProj4Module();
  }
});

test('lonLatTransform: a supplied definition is used in place of the code', async () => {
  // This is how @cngeo/maplibre hands in the 221 UTM definitions it already
  // generates, instead of this package asking epsg.io on the path to the
  // first feature.
  const proj4 = stubProj4({ '+proj=utm +zone=10': 2 });
  setProj4Module(proj4);
  try {
    const transform = await lonLatTransform('EPSG:32610', { crsDefinitions: { 'EPSG:32610': '+proj=utm +zone=10' } });
    assert.equal(transform.code, 'EPSG:32610', 'the transform still reports the CRS, not the definition');
    assert.deepEqual(transform.forward([10, 20]), [5, 10]);
    assert.deepEqual(proj4.calls, [['+proj=utm +zone=10', 'EPSG:4326']]);
  } finally {
    clearProj4Module();
  }
});

test('lonLatTransform: a supplied definition proj4 rejects says so', async () => {
  setProj4Module(stubProj4());
  try {
    await assert.rejects(
      () => lonLatTransform('EPSG:32610', { crsDefinitions: { 'EPSG:32610': 'not a proj string' } }),
      (err) => err.code === 'ICEBERG_CRS_UNSUPPORTED' && /rejected the definition/.test(err.message),
    );
  } finally {
    clearProj4Module();
  }
});

test('lonLatTransform: a definition keyed as the type wrote it is found too', async () => {
  // `crs` arrives upper-cased from `crsOfGeoType`, but a caller may key its
  // map the way its own catalogue spells it.
  setProj4Module(stubProj4({ '+proj=stub': 4 }));
  try {
    const transform = await lonLatTransform('epsg:9999', { crsDefinitions: { 'epsg:9999': '+proj=stub' } });
    assert.deepEqual(transform.forward([8, 16]), [2, 4]);
  } finally {
    clearProj4Module();
  }
});

// --- reprojectGeometry -----------------------------------------------------

/** Metres-to-degrees by a factor of a million: exact, and easy to read in an assertion. */
const scale = { code: 'TEST', forward: ([x, y]) => [x / 1e6, y / 1e6], inverse: ([x, y]) => [x * 1e6, y * 1e6] };

test('reprojectGeometry: every position of a nested geometry moves', () => {
  const polygon = {
    type: 'MultiPolygon',
    coordinates: [[[[1e6, 2e6], [3e6, 4e6], [1e6, 2e6]]], [[[5e6, 6e6], [7e6, 8e6], [5e6, 6e6]]]],
  };
  assert.deepEqual(reprojectGeometry(polygon, scale), {
    type: 'MultiPolygon',
    coordinates: [[[[1, 2], [3, 4], [1, 2]]], [[[5, 6], [7, 8], [5, 6]]]],
  });
});

test('reprojectGeometry: a z (or m) ordinate is carried through untouched', () => {
  // Only x and y are projected; dropping the rest would silently change the
  // geometry's dimensionality.
  const out = reprojectGeometry({ type: 'Point', coordinates: [1e6, 2e6, 350, 7] }, scale);
  assert.deepEqual(out.coordinates, [1, 2, 350, 7]);
});

test('reprojectGeometry: a GeometryCollection reprojects member by member', () => {
  const out = reprojectGeometry(
    {
      type: 'GeometryCollection',
      geometries: [
        { type: 'Point', coordinates: [1e6, 2e6] },
        { type: 'LineString', coordinates: [[3e6, 4e6], [5e6, 6e6]] },
      ],
    },
    scale,
  );
  assert.equal(out.type, 'GeometryCollection');
  assert.deepEqual(out.geometries[0].coordinates, [1, 2]);
  assert.deepEqual(out.geometries[1].coordinates, [[3, 4], [5, 6]]);
});

test('reprojectGeometry: other members of the geometry are kept', () => {
  const out = reprojectGeometry({ type: 'Point', coordinates: [1e6, 2e6], crs: 'something' }, scale);
  assert.equal(out.crs, 'something');
});

for (const [name, forward] of [
  ['a non-finite position', () => [NaN, 0]],
  ['a longitude past 180', () => [181, 0]],
  ['a latitude past 90', () => [0, -90.5]],
]) {
  test(`reprojectGeometry: ${name} drops the feature rather than drawing it`, () => {
    // proj4 answers for input far outside a projection's domain instead of
    // refusing: eastings wrap and northings saturate, so the only signal is
    // the answer being impossible. A gap is better than a wrong place.
    assert.equal(reprojectGeometry({ type: 'Point', coordinates: [1, 2] }, { forward }), null);
  });
}

test('reprojectGeometry: one bad member drops the whole collection', () => {
  const out = reprojectGeometry(
    {
      type: 'GeometryCollection',
      geometries: [{ type: 'Point', coordinates: [1e6, 2e6] }, { type: 'Point', coordinates: [1e12, 2e12] }],
    },
    scale,
  );
  assert.equal(out, null);
});

test('reprojectGeometry: nothing to reproject is null, not a throw', () => {
  assert.equal(reprojectGeometry(null, scale), null);
  assert.equal(reprojectGeometry(undefined, scale), null);
  assert.equal(reprojectGeometry({ type: 'Point' }, scale), null);
});

test('a position exactly on the 180/90 edge is kept', () => {
  const edge = { forward: ([x, y]) => [x, y] };
  assert.deepEqual(reprojectGeometry({ type: 'Point', coordinates: [180, 90] }, edge).coordinates, [180, 90]);
});

// --- bboxToCrs -------------------------------------------------------------

test('bboxToCrs: with no transform the box is already in the table\'s CRS', () => {
  const bbox = [-10, -5, 10, 5];
  assert.deepEqual(bboxToCrs(bbox, null), bbox);
});

test('bboxToCrs: all four corners are transformed and re-ordered', () => {
  // A single corner pair would be wrong for any transform that flips or
  // rotates an axis, and the result must stay [xmin, ymin, xmax, ymax]
  // because that is what `boxesIntersect` assumes.
  const flip = { inverse: ([lon, lat]) => [-lon * 2, -lat * 3] };
  assert.deepEqual(bboxToCrs([-10, -5, 10, 5], flip), [-20, -15, 20, 15]);
});

test('bboxToCrs: a box whose corners do not survive the inverse is null, not NaN', () => {
  // null means "no narrowing possible"; a NaN box compared with
  // `boxesIntersect` would prune every file and draw nothing.
  const broken = { inverse: () => [NaN, NaN] };
  assert.equal(bboxToCrs([-10, -5, 10, 5], broken), null);
});

test('bboxToCrs: a Web Mercator view box comes back in metres', async () => {
  const transform = await lonLatTransform('EPSG:3857');
  const [xmin, ymin, xmax, ymax] = bboxToCrs([-180, -85, 180, 85], transform);
  assert.ok(Math.abs(xmin - -20037508.34) < 1, `xmin ${xmin}`);
  assert.ok(Math.abs(xmax - 20037508.34) < 1, `xmax ${xmax}`);
  assert.ok(ymin < 0 && ymax > 0 && Math.abs(ymax + ymin) < 1, 'symmetric about the equator');
});

test('bboxToCrs: a box no corner of which survives the inverse is null, not a box', () => {
  // `features()` turns this null into `bboxUnusable: true` and says so in
  // `reason`, rather than reading the whole table while the caller believes
  // it asked for a view.
  const nowhere = { inverse: () => [Number.NaN, Number.NaN] };
  assert.equal(bboxToCrs([0, 0, 1, 1], nowhere), null);
  const half = { inverse: ([x, y]) => (x > 0 ? [x, y] : [Number.POSITIVE_INFINITY, y]) };
  assert.equal(bboxToCrs([-1, -1, -0.5, -0.5], half), null, 'every corner infinite');
});
