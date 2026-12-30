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
        // The registry is the last resort; with a stub proj4 and no registry
        // answer there is nothing left to try.
        assert.match(err.message, /neither proj4 nor the EPSG registry/);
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
      (err) => err.code === 'ICEBERG_CRS_UNSUPPORTED' && /proj4 rejected its definition/.test(err.message),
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

// --- an arbitrary EPSG code ------------------------------------------------
// A State Plane zone cannot be generated the way a UTM zone can, and local
// government data is published in them as a matter of course. One cached
// lookup is what makes those tables drawable at all.

import proj4 from 'proj4';
import { EPSG_DEFINITION_URL, lookupCrsDefinition, setCrsRegistry, clearCrsRegistry, projectBox, BOX_EDGE_SAMPLES } from '../src/iceberg-crs.js';

/**
 * Every test in this file runs with the EPSG registry OFF unless it supplies
 * its own: the default is a request to epsg.io, and a unit suite that talks
 * to a third party is a unit suite that fails when that host does. (It also
 * made two tests above pass for the wrong reason: a stub proj4 was handed a
 * real definition fetched over the network.)
 */
setCrsRegistry(null);

/** The real proj4, for the tests that check a State Plane position on the ground. */
const withProj4 = () => setProj4Module(proj4);

/** EPSG:2263, New York Long Island, US SURVEY FEET -- as epsg.io serves it. */
const NY_LONG_ISLAND =
  '+proj=lcc +lat_0=40.1666666666667 +lon_0=-74 +lat_1=41.0333333333333 +lat_2=40.6666666666667 +x_0=300000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=us-ft +no_defs +type=crs';

function stubFetch(bodies) {
  const calls = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      const body = bodies[url];
      if (body === undefined) return { ok: false, status: 404, text: async () => 'Not found' };
      return { ok: true, status: 200, text: async () => body };
    },
  };
}

test('lookupCrsDefinition: an EPSG code is asked for once and remembered', async () => {
  clearCrsRegistry(); // the built-in registry, driven by a stub fetch
  const url = EPSG_DEFINITION_URL.replace('{code}', '2263');
  const stub = stubFetch({ [url]: `${NY_LONG_ISLAND}\n` });
  assert.equal(await lookupCrsDefinition('EPSG:2263', { fetch: stub.fetch }), NY_LONG_ISLAND, 'trimmed');
  assert.equal(await lookupCrsDefinition('EPSG:2263', { fetch: stub.fetch }), NY_LONG_ISLAND);
  assert.deepEqual(stub.calls, [url], 'the second ask is served from memory');
  setCrsRegistry(null);
});

test('lookupCrsDefinition: a code the registry does not have is null, not a throw', async () => {
  clearCrsRegistry();
  const stub = stubFetch({});
  assert.equal(await lookupCrsDefinition('EPSG:999999', { fetch: stub.fetch }), null);
  setCrsRegistry(null);
});

test('lookupCrsDefinition: a 200 that is not a PROJ string is null -- epsg.io answers HTML for an unknown code', async () => {
  clearCrsRegistry();
  const url = EPSG_DEFINITION_URL.replace('{code}', '12345');
  assert.equal(await lookupCrsDefinition('EPSG:12345', { fetch: stubFetch({ [url]: '<!doctype html><title>Not found</title>' }).fetch }), null);
  setCrsRegistry(null);
});

test('lookupCrsDefinition: an authority it cannot address is refused with no request at all', async () => {
  clearCrsRegistry();
  const stub = stubFetch({});
  assert.equal(await lookupCrsDefinition('ESRI:102739', { fetch: stub.fetch }), null);
  assert.deepEqual(stub.calls, [], 'no round trip for a question this cannot ask');
  setCrsRegistry(null);
});

test('lookupCrsDefinition: a failed lookup is not remembered', async () => {
  clearCrsRegistry();
  let attempt = 0;
  const flaky = async () => {
    attempt += 1;
    if (attempt === 1) throw new TypeError('Failed to fetch');
    return { ok: true, status: 200, text: async () => NY_LONG_ISLAND };
  };
  await assert.rejects(() => lookupCrsDefinition('EPSG:2263', { fetch: flaky }));
  assert.equal(await lookupCrsDefinition('EPSG:2263', { fetch: flaky }), NY_LONG_ISLAND, 'the next call tries again');
  setCrsRegistry(null);
});

test('setCrsRegistry: a host can answer instead, and null makes every unknown code a refusal', async () => {
  setCrsRegistry(async (code) => (code === 'EPSG:2263' ? NY_LONG_ISLAND : null));
  assert.equal(await lookupCrsDefinition('EPSG:2263'), NY_LONG_ISLAND);
  assert.equal(await lookupCrsDefinition('EPSG:3566'), null);
  setCrsRegistry(null);
  assert.equal(await lookupCrsDefinition('EPSG:2263'), null, 'no third party, no definitions');
  setCrsRegistry(null);
});

test('lonLatTransform: an unknown code is looked up, and US survey feet come out right', async () => {
  withProj4();
  setCrsRegistry(async (code) => (code === 'EPSG:2263' ? NY_LONG_ISLAND : null));
  const transform = await lonLatTransform('EPSG:2263');
  assert.equal(transform.code, 'EPSG:2263');
  // East Hampton, Long Island: the flood-zone table's own ground.
  const [lon, lat] = transform.forward([1420000, 280000]);
  assert.ok(lon > -72.6 && lon < -72.0, `lon ${lon}`);
  assert.ok(lat > 40.8 && lat < 41.2, `lat ${lat}`);
  // ...and back, to within a metre (a foot is 0.3 m; 1e-5 degrees is ~1 m).
  const back = transform.inverse([lon, lat]);
  assert.ok(Math.abs(back[0] - 1420000) < 4 && Math.abs(back[1] - 280000) < 4, `round trip ${back}`);
  setCrsRegistry(null);
});

test('lonLatTransform: a definition the caller supplies beats the registry, with no lookup', async () => {
  withProj4();
  let asked = 0;
  setCrsRegistry(async () => {
    asked += 1;
    return null;
  });
  const transform = await lonLatTransform('EPSG:2263', { crsDefinitions: { 'EPSG:2263': NY_LONG_ISLAND } });
  assert.ok(transform.forward([1420000, 280000])[0] < -72);
  assert.equal(asked, 0);
  setCrsRegistry(null);
});

test('lonLatTransform: a code nothing has is ICEBERG_CRS_UNSUPPORTED naming it', async () => {
  withProj4();
  setCrsRegistry(null);
  await assert.rejects(
    () => lonLatTransform('EPSG:999999'),
    (err) => err.code === 'ICEBERG_CRS_UNSUPPORTED' && err.message.includes('EPSG:999999') && err.retryable === false,
  );
  setCrsRegistry(null);
});

test('lonLatTransform: a registry that is down is retryable -- the CRS may be fine and the network not', async () => {
  withProj4();
  setCrsRegistry(async () => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(
    () => lonLatTransform('EPSG:2263'),
    (err) => err.code === 'ICEBERG_CRS_UNSUPPORTED' && err.retryable === true,
  );
  setCrsRegistry(null);
});

test('projectBox: edges are sampled, because a conic projection curves them', () => {
  // A transform that bows the northern edge the way Lambert Conformal Conic
  // does: a corner-only box would miss the bulge entirely.
  const bow = ([x, y]) => [x, y + 0.5 * Math.sin(Math.PI * ((x + 1) / 2))];
  const box = projectBox([-1, 0, 1, 1], bow);
  assert.ok(box[3] > 1.4, `the bulge is inside the box: ${box[3]}`);
  const corners = [[-1, 0], [1, 0], [1, 1], [-1, 1]].map(bow);
  assert.equal(Math.max(...corners.map((p) => p[1])), 1, 'where the corners alone would have said 1');
  assert.ok(BOX_EDGE_SAMPLES >= 3);
});

test('projectBox: nothing finite is null, not a box of Infinity', () => {
  assert.equal(projectBox([0, 0, 1, 1], () => [Number.NaN, Number.NaN]), null);
});

test('projectBox: a box only SOME of whose samples survive is null, not a smaller box', async () => {
  // The case the `half` transforms above step around, and the one that
  // actually happens: a view that reaches past the edge of a State Plane or
  // UTM zone, where proj4 answers Infinity for the outside rather than
  // refusing. The survivors describe a box SMALLER than the view, and
  // pruning files and row groups against it drops data that is really in
  // view while the read reports `complete: true`.
  const { projectBox: project, bboxToCrs: toCrs } = await import('../src/iceberg-crs.js');
  const halfGone = ([x, y]) => (x > 0 ? [x, y] : [Number.POSITIVE_INFINITY, y]);
  assert.equal(project([-1, -1, 1, 1], halfGone), null, 'half the outline is outside the domain');
  assert.equal(toCrs([-1, -1, 1, 1], { inverse: halfGone }), null, 'and bboxToCrs says so too');
  // A NaN in one ordinate of one sample is enough.
  let n = 0;
  assert.equal(project([0, 0, 1, 1], ([x, y]) => (n++ === 7 ? [Number.NaN, y] : [x, y])), null);
});

test('unwrapViewBbox: an antimeridian-crossing view widens rather than inverting', async () => {
  const { unwrapViewBbox } = await import('../src/iceberg-crs.js');
  // `w > e` is a real map view across the dateline. Every box comparison on
  // the read path treats `[xmin … xmax]` literally, so such a box reads as
  // its own complement and prunes away the files that hold the view.
  assert.deepEqual(unwrapViewBbox([170, -10, -170, 10]), [-180, -10, 180, 10]);
  assert.deepEqual(unwrapViewBbox([-10, -5, 10, 5]), [-10, -5, 10, 5], 'an ordinary box is untouched');
  assert.deepEqual(unwrapViewBbox(null), null);
});

test('lookupCrsDefinition: a shared lookup is not bound to one caller\'s signal', async () => {
  // Two layers ask for the same code; the promise is shared. Binding it to
  // the first caller's signal let a cancelled layer abort the lookup a LIVE
  // layer was awaiting, which surfaced as ICEBERG_CRS_UNSUPPORTED on a
  // perfectly drawable table.
  clearCrsRegistry();
  const controller = new AbortController();
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init);
    controller.abort();
    return { ok: true, text: async () => '+proj=lcc +lat_1=1' };
  };
  const first = lookupCrsDefinition('EPSG:9999', { fetch: fetchImpl, signal: controller.signal });
  const second = lookupCrsDefinition('EPSG:9999', { fetch: fetchImpl });
  assert.equal(await first, '+proj=lcc +lat_1=1');
  assert.equal(await second, '+proj=lcc +lat_1=1', 'the second caller is not punished for the first');
  assert.equal(seen.length, 1, 'one fetch for one code');
  assert.equal(seen[0]?.signal, undefined, 'and it carries no signal at all');
  clearCrsRegistry();
});
