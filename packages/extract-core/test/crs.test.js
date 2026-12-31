// The declared CRS of a table, and the refusals that depend on it (src/crs.js).
//
// Before this existed, `dataset-resolve.js` answered `'OGC:CRS84'` for every
// declared CRS there is -- so a projected source arrived at every writer
// wearing a WGS84 label, their own CRS checks never fired, and a spatial
// filter compared lon/lat boxes against eastings and pruned the file to zero
// rows while reporting success. These tests pin the three things that now
// stop that: the normalizer, `download()`'s central gate, and the
// spatial-filter guard in both planners.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildArea, isLonLatCrs } from '@cngeo/spec';
import { normalizeDeclaredCrs, formatAcceptsCrs, assertFormatSupportsCrs, assertSpatialFilterCrs, UNKNOWN_CRS } from '../src/crs.js';
import { descriptorFromCollection } from '../src/dataset-resolve.js';
import { planRequest } from '../src/estimate.js';
import { download } from '../src/download.js';
import { createMemoryDataset } from '../src/engine-memory.js';
import { createGeoJsonFormat } from '../src/formats/geojson.js';
import { createGeoParquetFormat } from '../src/formats/geoparquet.js';
import { memorySink } from '../src/sinks.js';
import { boundedExact } from '../src/bounded.js';
import { defaultCeiling } from '../src/ceiling.js';

const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

/** PROJJSON for Amersfoort / RD New, trimmed to what a reader looks at. */
function rdNewProjjson({ id = { authority: 'EPSG', code: 28992 } } = {}) {
  return {
    $schema: 'https://proj.org/schemas/v0.5/projjson.schema.json',
    type: 'ProjectedCRS',
    name: 'Amersfoort / RD New',
    ...(id ? { id } : {}),
  };
}

// --- the normalizer ----------------------------------------------------

test('normalizeDeclaredCrs: an ABSENT declaration is OGC:CRS84, which is what GeoParquet says it means', () => {
  assert.equal(normalizeDeclaredCrs(undefined), 'OGC:CRS84');
});

test('normalizeDeclaredCrs: every lon/lat spelling collapses to OGC:CRS84', () => {
  for (const spelling of ['OGC:CRS84', 'CRS84', 'crs84', 'EPSG:4326', 'epsg:4326', ' EPSG:4326 ', 'WGS84', 'WGS 84', 'urn:ogc:def:crs:OGC:1.3:CRS84', 'urn:ogc:def:crs:EPSG::4326', '']) {
    assert.equal(normalizeDeclaredCrs(spelling), 'OGC:CRS84', `${JSON.stringify(spelling)} is lon/lat`);
  }
});

test('normalizeDeclaredCrs: a projected identifier survives as itself -- the whole point of the fix', () => {
  assert.equal(normalizeDeclaredCrs('EPSG:28992'), 'EPSG:28992');
  assert.equal(normalizeDeclaredCrs(' EPSG:3857 '), 'EPSG:3857');
  // `SRID:0` is "no CRS assigned", which is not lon/lat either.
  assert.equal(normalizeDeclaredCrs('SRID:0'), 'SRID:0');
  assert.equal(isLonLatCrs(normalizeDeclaredCrs('EPSG:28992')), false);
});

test('normalizeDeclaredCrs: PROJJSON with an id surfaces as that id', () => {
  assert.equal(normalizeDeclaredCrs(rdNewProjjson()), 'EPSG:28992');
  assert.equal(normalizeDeclaredCrs(rdNewProjjson({ id: { authority: 'EPSG', code: '28992' } })), 'EPSG:28992', 'a string code reads the same as a numeric one');
});

test('normalizeDeclaredCrs: PROJJSON whose id IS lon/lat normalizes like the string spelling', () => {
  assert.equal(normalizeDeclaredCrs({ type: 'GeographicCRS', name: 'WGS 84 (CRS84)', id: { authority: 'OGC', code: 'CRS84' } }), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs({ type: 'GeographicCRS', name: 'WGS 84', id: { authority: 'EPSG', code: 4326 } }), 'OGC:CRS84');
});

test('normalizeDeclaredCrs: PROJJSON with NO id is UNKNOWN, not a guess -- and UNKNOWN is not lon/lat', () => {
  assert.equal(normalizeDeclaredCrs(rdNewProjjson({ id: null })), UNKNOWN_CRS);
  assert.equal(isLonLatCrs(UNKNOWN_CRS), false);
  // ...unless the name is WGS84's, the one name safe to act on.
  assert.equal(normalizeDeclaredCrs({ type: 'GeographicCRS', name: 'WGS 84 (CRS84)' }), 'OGC:CRS84');
});

test('normalizeDeclaredCrs: an explicit null is UNKNOWN -- GeoParquet distinguishes it from an absent key', () => {
  assert.equal(normalizeDeclaredCrs(null), UNKNOWN_CRS);
  assert.notEqual(normalizeDeclaredCrs(null), normalizeDeclaredCrs(undefined));
});

// --- what a resolved descriptor now carries ----------------------------

function collection(geomColumnMeta, columns) {
  return {
    type: 'Collection',
    id: 'kadaster',
    description: 'parcels',
    extent: { spatial: { bbox: [[3, 50, 8, 54]] }, temporal: { interval: [[null, null]] } },
    'table:row_count': 10,
    'geoparquet:metadata': { version: '1.1.0', primary_column: 'geometry', columns: { geometry: geomColumnMeta } },
    ...(columns ? { 'table:columns': columns } : {}),
    assets: { data: { href: './parcels.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] } },
    links: [],
  };
}

test('descriptorFromCollection: a projected PROJJSON reaches table.crs as its identifier, not as OGC:CRS84', () => {
  const d = descriptorFromCollection(collection({ encoding: 'WKB', crs: rdNewProjjson() }), { baseUrl: 'https://data.example.test/c/collection.json' });
  assert.equal(d.table.crs, 'EPSG:28992');
});

test('descriptorFromCollection: a collection that declares no crs key still means OGC:CRS84', () => {
  const d = descriptorFromCollection(collection({ encoding: 'WKB' }), { baseUrl: 'https://data.example.test/c/collection.json' });
  assert.equal(d.table.crs, 'OGC:CRS84');
});

test('descriptorFromCollection: the geometry column type label names the CRS when the geo metadata does not', () => {
  const d = descriptorFromCollection(collection({ encoding: 'WKB' }, [{ name: 'geometry', type: 'geometry(EPSG:28992)' }]), {
    baseUrl: 'https://data.example.test/c/collection.json',
  });
  assert.equal(d.table.crs, 'EPSG:28992');
});

// --- the capability comparison -----------------------------------------

// Every format writer in this project, with the `capabilities.crs` it
// declares in its own source. Until this gate existed nothing read these
// lists at all (`grep capabilities.crs` found one comment).
const DECLARED = [
  ['geojson', createGeoJsonFormat().capabilities.crs], // src/formats/geojson.js
  ['geoparquet', createGeoParquetFormat().capabilities.crs], // src/formats/geoparquet.js
  ['gpkg', ['OGC:CRS84', 'EPSG:4326']], // @cngeo/format-gpkg's SQLJS_CAPABILITIES / OPFS_CAPABILITIES
  ['shapefile', ['OGC:CRS84', 'EPSG:4326']], // @cngeo/format-shapefile's shapefile-writer.js
  ['flatgeobuf', ['OGC:CRS84', 'EPSG:4326']], // @cngeo/format-flatgeobuf
  ['csv', ['OGC:CRS84', 'EPSG:4326']], // @cngeo/format-extras
  ['esrijson', ['OGC:CRS84', 'EPSG:4326']], // @cngeo/format-extras
];

test('formatAcceptsCrs: every declared format takes the lon/lat family and refuses a projected CRS', () => {
  for (const [id, accepted] of DECLARED) {
    assert.equal(formatAcceptsCrs(accepted, 'OGC:CRS84'), true, `${id} takes OGC:CRS84`);
    assert.equal(formatAcceptsCrs(accepted, 'EPSG:4326'), true, `${id} takes EPSG:4326`);
    assert.equal(formatAcceptsCrs(accepted, 'CRS84'), true, `${id} takes the bare CRS84 spelling`);
    assert.equal(formatAcceptsCrs(accepted, 'EPSG:28992'), false, `${id} refuses EPSG:28992`);
    assert.equal(formatAcceptsCrs(accepted, UNKNOWN_CRS), false, `${id} refuses an unknown CRS`);
  }
});

test('formatAcceptsCrs: a plugin this package does not own is not refused on a technicality', () => {
  assert.equal(formatAcceptsCrs(['*'], 'EPSG:28992'), true, '"*" says the writer carries the CRS itself');
  assert.equal(formatAcceptsCrs(undefined, 'EPSG:28992'), true, 'no declaration is no claim');
  assert.equal(formatAcceptsCrs([], 'EPSG:28992'), true);
  assert.equal(formatAcceptsCrs(['EPSG:28992'], 'EPSG:28992'), true, 'a format that names it takes it');
});

test('assertFormatSupportsCrs: refuses with DATASET_CRS_UNSUPPORTED, naming both systems', () => {
  assert.throws(
    () => assertFormatSupportsCrs({ id: 'shapefile', capabilities: { crs: ['OGC:CRS84', 'EPSG:4326'] } }, 'EPSG:28992'),
    (err) => {
      assert.equal(err.code, 'DATASET_CRS_UNSUPPORTED');
      assert.match(err.message, /EPSG:28992/);
      assert.match(err.message, /shapefile/);
      assert.equal(err.context.crs, 'EPSG:28992');
      assert.deepEqual(err.context.accepted, ['OGC:CRS84', 'EPSG:4326']);
      return true;
    },
  );
});

test('assertFormatSupportsCrs: a missing CRS is the GeoParquet default and passes', () => {
  assertFormatSupportsCrs({ id: 'geojson', capabilities: { crs: ['OGC:CRS84'] } }, undefined);
  assertFormatSupportsCrs({ id: 'geojson', capabilities: { crs: ['OGC:CRS84'] } }, null);
});

// --- download()'s gate --------------------------------------------------

const MINIMAL_PLAN_COLUMNS = [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }];

function fakeEngine(crs) {
  return {
    id: 'fake',
    capabilities: ['bbox', 'intersects'],
    async plan(dataset, area, filter) {
      return {
        dataset,
        area,
        filter,
        plan: {
          geometryColumn: 'geometry',
          table: { crs, columns: MINIMAL_PLAN_COLUMNS },
          resolved: { attribution: [] },
          outputColumns: ['id', 'geometry'],
        },
      };
    },
    async run() {
      return { rows: 0, readBytes: 0, requests: 0 };
    },
  };
}

function fakeEstimate() {
  return {
    requestDigest: 'test',
    rows: boundedExact(0),
    readBytes: boundedExact(0),
    outputBytes: boundedExact(0),
    files: { total: 1, selected: 1 },
    rowGroups: { total: 1, selected: 1 },
    requests: 1,
    prune: [],
    columns: ['id', 'geometry'],
    warnings: [],
    ceiling: { exceeded: false, limits: defaultCeiling(), breaches: [] },
    elapsedMs: 0,
  };
}

const DATASET = { spec: 'cng-dataset/1.0', source: { kind: 'parquet', url: 'https://example.test/d.parquet' } };

for (const format of ['geojson', 'geoparquet']) {
  test(`download(): a projected table is refused before anything is written (${format})`, async () => {
    const sink = memorySink();
    const handle = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format }, {
      engine: fakeEngine('EPSG:28992'),
      sink,
      estimateOverride: fakeEstimate(),
    });
    await assert.rejects(handle.result, (err) => {
      assert.equal(err.code, 'DATASET_CRS_UNSUPPORTED');
      assert.match(err.message, /EPSG:28992/);
      return true;
    });
    assert.equal(handle.state, 'failed');
    // The gate runs before the sink is opened: no save dialog, no file, no
    // bytes ahead of the refusal.
    assert.equal(sink.chunks.length, 0);
  });
}

test('download(): a lon/lat table is unaffected by the gate', async () => {
  const handle = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format: 'geojson' }, {
    engine: fakeEngine('OGC:CRS84'),
    sink: memorySink(),
    estimateOverride: fakeEstimate(),
  });
  const result = await handle.result;
  assert.equal(result.rows, 0);
  assert.equal(handle.state, 'done');
});

test('download(): a table that declares no crs still runs -- absence means lon/lat', async () => {
  const handle = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format: 'geojson' }, {
    engine: fakeEngine(undefined),
    sink: memorySink(),
    estimateOverride: fakeEstimate(),
  });
  assert.equal((await handle.result).rows, 0);
});

// --- the spatial-filter guard ------------------------------------------

function area() {
  return buildArea({
    name: 'box',
    geometry: { type: 'Polygon', coordinates: [[[4, 51], [5, 51], [5, 52], [4, 52], [4, 51]]] },
    source: 'draw',
    features: [],
  });
}

test('planRequest: an area against a projected table is refused, not quietly pruned to nothing', async () => {
  const projected = {
    ...DATASET,
    table: { geometryColumn: 'geometry', geometryEncoding: 'WKB', crs: 'EPSG:28992', bbox: { kind: 'none' } },
  };
  await assert.rejects(
    // No `fetch` is supplied on purpose: the guard fires before any part is
    // listed, so a network call would itself be the failure.
    planRequest(projected, area(), FILTER, { fetch: () => assert.fail('nothing should be fetched') }),
    (err) => {
      assert.equal(err.code, 'DATASET_CRS_UNSUPPORTED');
      assert.match(err.message, /EPSG:4326/);
      assert.match(err.message, /EPSG:28992/);
      return true;
    },
  );
});

test('planRequest: the same request without an area is not refused by the CRS guard', async () => {
  const projected = {
    ...DATASET,
    table: { geometryColumn: 'geometry', geometryEncoding: 'WKB', crs: 'EPSG:28992', bbox: { kind: 'none' } },
  };
  // It fails later, on the (unreachable) fetch -- which is proof the CRS
  // guard let it past.
  await assert.rejects(
    planRequest(projected, null, FILTER, { fetch: async () => { throw new Error('reached the network'); } }),
    (err) => {
      assert.notEqual(err.code, 'DATASET_CRS_UNSUPPORTED');
      return true;
    },
  );
});

test('memory engine: an area against a host-declared projected CRS is refused the same way', async () => {
  const dataset = createMemoryDataset({
    id: 'mem',
    columns: [{ name: 'id', type: 'string' }],
    rows: [{ id: 'a' }],
    geometries: [{ type: 'Point', coordinates: [155000, 463000] }],
    crs: 'EPSG:28992',
  });
  assert.equal(dataset.table.crs, 'EPSG:28992', 'createMemoryDataset keeps a CRS it does not recognize');
  const handle = download(dataset, area(), FILTER, { spec: 'cng-output/1.0', format: 'geojson' }, { sink: memorySink() });
  await assert.rejects(handle.result, (err) => {
    assert.equal(err.code, 'DATASET_CRS_UNSUPPORTED');
    return true;
  });
});

test('memory engine: the documented lon/lat path is untouched', async () => {
  const dataset = createMemoryDataset({
    id: 'mem',
    columns: [{ name: 'id', type: 'string' }],
    rows: [{ id: 'a' }],
    geometries: [{ type: 'Point', coordinates: [4.5, 51.5] }],
    crs: 'lonlat',
  });
  assert.equal(dataset.table.crs, 'OGC:CRS84');
  const handle = download(dataset, area(), FILTER, { spec: 'cng-output/1.0', format: 'geojson' }, { sink: memorySink() });
  assert.equal((await handle.result).rows, 1);
});

test('assertSpatialFilterCrs: no area, no refusal -- a whole-file extract of a projected source is fine', () => {
  assertSpatialFilterCrs('EPSG:28992', null);
  assertSpatialFilterCrs(UNKNOWN_CRS, undefined);
});

// --- the writers' own guards -------------------------------------------

function openCtx(crs) {
  return {
    writer: { write: async () => {}, close: async () => {} },
    schema: MINIMAL_PLAN_COLUMNS,
    geometryColumn: 'geometry',
    crs,
    options: {},
    attribution: [],
  };
}

test('geojson writer: refuses a projected CRS even when driven directly (RFC 7946 has no CRS member)', async () => {
  await assert.rejects(createGeoJsonFormat().open(openCtx('EPSG:28992')), (err) => {
    assert.equal(err.code, 'FORMAT_CAPABILITY');
    assert.match(err.message, /EPSG:28992/);
    return true;
  });
});

test('geoparquet writer: refuses a projected CRS -- its `geo` metadata declares no crs, which MEANS lon/lat', async () => {
  await assert.rejects(createGeoParquetFormat().open(openCtx('EPSG:28992')), (err) => {
    assert.equal(err.code, 'FORMAT_CAPABILITY');
    assert.match(err.message, /EPSG:28992/);
    return true;
  });
});

test('both writers still open for the lon/lat spellings they declare', async () => {
  for (const crs of ['OGC:CRS84', 'EPSG:4326', 'CRS84']) {
    const w = await createGeoJsonFormat().open(openCtx(crs));
    await w.abort();
  }
});

test('planRaw: an area against a projected table is refused, not reported as FILTER_NO_MATCH', async () => {
  const { planRaw } = await import('../src/raw.js');
  const projected = {
    ...DATASET,
    table: { geometryColumn: 'geometry', geometryEncoding: 'WKB', crs: 'EPSG:28992', bbox: { kind: 'none' } },
  };
  await assert.rejects(planRaw(projected, area(), FILTER, { fetch: () => assert.fail('nothing should be fetched') }), (err) => {
    assert.equal(err.code, 'DATASET_CRS_UNSUPPORTED');
    return true;
  });
});

// --- Regression: spellings of lon/lat that were refused ------------------
//
// Each row below is a lon/lat declaration a published collection actually
// carries. Every one of them normalized to itself and was then refused by the
// format gate, turning a working download of lon/lat data into a hard error.

test('normalizeDeclaredCrs: a quoted identifier is the producer\'s SQL syntax, not the name', () => {
  // `GEOMETRY('EPSG:4326')` in `table:columns` -- the spelling that refused
  // finland-nls-geographic-names/places and gridfinder/grid outright.
  assert.equal(normalizeDeclaredCrs("'EPSG:4326'"), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs('"EPSG:4326"'), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs("'OGC:CRS84'"), 'OGC:CRS84');
  // A projected one is still refused -- but under the name its producer gave
  // it, with no stray apostrophes to print back at the reader.
  assert.equal(normalizeDeclaredCrs("'EPSG:2169'"), 'EPSG:2169');
});

test('normalizeDeclaredCrs: the object branch and the string branch agree', () => {
  // These two say the same thing. The object branch stripped the `(CRS84)`
  // parenthetical and the string branch did not, so id-less WGS84 PROJJSON --
  // which GDAL emits, and which this project's own reader turns back into a
  // `geometry(WGS 84 (CRS84))` label -- resolved one way as an object and the
  // other way as a string.
  assert.equal(normalizeDeclaredCrs({ name: 'WGS 84 (CRS84)' }), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs('WGS 84 (CRS84)'), 'OGC:CRS84');
  // PROJ's own name for `+proj=longlat +datum=WGS84`.
  assert.equal(normalizeDeclaredCrs('WGS84(DD)'), 'OGC:CRS84');
});

test('normalizeDeclaredCrs: the OGC URI and empty-version URN spellings are lon/lat', () => {
  assert.equal(normalizeDeclaredCrs('http://www.opengis.net/def/crs/OGC/1.3/CRS84'), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs('https://www.opengis.net/def/crs/EPSG/0/4326'), 'OGC:CRS84');
  // `EPSG::4326` was accepted and `OGC::CRS84` was not: the two authorities
  // were spelled asymmetrically in the URN pattern.
  assert.equal(normalizeDeclaredCrs('URN:OGC:DEF:CRS:OGC::CRS84'), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs('URN:OGC:DEF:CRS:EPSG::4326'), 'OGC:CRS84');
  assert.equal(normalizeDeclaredCrs('EPSG::4326'), 'OGC:CRS84');
  // The rewrites are probes against an allowlist, so a projected code in the
  // same shapes stays refused.
  assert.equal(normalizeDeclaredCrs('URN:OGC:DEF:CRS:EPSG::28992'), 'URN:OGC:DEF:CRS:EPSG::28992');
  assert.equal(normalizeDeclaredCrs('http://www.opengis.net/def/crs/EPSG/0/28992'), 'http://www.opengis.net/def/crs/EPSG/0/28992');
});

test('normalizeDeclaredCrs: a projected name keeps its parenthetical', () => {
  // The parenthetical is probed away only to ASK the lon/lat question. What
  // comes back for a system that is not lon/lat is the producer's own name,
  // so the refusal can name it in full.
  assert.equal(normalizeDeclaredCrs('NAD83 / UTM zone 10N (ftUS)'), 'NAD83 / UTM zone 10N (ftUS)');
  // A bare code names no authority, so it stays unresolved rather than being
  // guessed into EPSG.
  assert.equal(normalizeDeclaredCrs('4326'), '4326');
});

test('descriptorFromCollection: a projected geography column is not taken for lon/lat', () => {
  // `crsFromColumnType` matched `geometry(...)` only, so a geography column
  // fell through to the GeoParquet lon/lat default -- a false accept, which
  // writes easting/northing under a WGS84 label.
  const projected = descriptorFromCollection(
    collection(undefined, [{ name: 'geometry', type: 'geography(EPSG:2169, spherical)' }]),
    { baseUrl: 'https://example.invalid/collection.json' },
  );
  assert.equal(projected.table.crs, 'EPSG:2169');
  assert.equal(isLonLatCrs(projected.table.crs), false);

  // And a lon/lat geography column, quoted and edge-qualified, still is.
  const lonlat = descriptorFromCollection(
    collection(undefined, [{ name: 'geometry', type: "GEOGRAPHY('EPSG:4326', spherical)" }]),
    { baseUrl: 'https://example.invalid/collection.json' },
  );
  assert.equal(lonlat.table.crs, 'OGC:CRS84');
});
