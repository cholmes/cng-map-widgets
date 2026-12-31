// `source.kind: 'memory'` (src/engine-memory.js): rows a host has already
// decoded, written by the same format writers a remote download uses, over
// the same `download()` handle/progress/sink machinery. No network, no
// parquet footer, no fake engine -- the real `download()` with the real
// memory engine.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { download } from '../src/download.js';
import { estimate } from '../src/index.js';
import { createMemoryDataset, isMemoryDataset, MEMORY_BATCH_ROWS, MEMORY_SOURCE_KIND } from '../src/engine-memory.js';
import { memorySink } from '../src/sinks.js';
import { CancelledError } from '@cngeo/spec';

const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

const COLUMNS = [
  { name: 'id', type: 'string' },
  { name: 'pop', type: 'int64' },
];

/** Three rows whose geometries cover every shape this package decodes locally plus a polygon. */
const ROWS = [
  { id: 'a', pop: 10 },
  { id: 'b', pop: 20 },
  { id: 'c', pop: 30 },
];
const GEOMETRIES = [
  { type: 'Point', coordinates: [-122.6, 45.5] },
  { type: 'MultiPoint', coordinates: [[1.5, 2.5], [3.5, 4.5]] },
  { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
];

function dataset(overrides = {}) {
  return createMemoryDataset({ id: 'mem', columns: COLUMNS, rows: ROWS, geometries: GEOMETRIES, crs: 'lonlat', ...overrides });
}

function textOf(result) {
  const chunks = result.sink.chunks;
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

function decodeText(result) {
  return new TextDecoder().decode(textOf(result));
}

/** The smallest AsyncBuffer hyparquet accepts, over bytes already in hand. */
function bufferOf(bytes) {
  return { byteLength: bytes.byteLength, slice: async (start, end) => bytes.slice(start, end ?? bytes.byteLength).buffer };
}

/* ------------------------------------------------------------------ *
 * The descriptor
 * ------------------------------------------------------------------ */

test('createMemoryDataset: a descriptor whose source is the host\'s own arrays, by reference', () => {
  const d = dataset();
  assert.equal(d.source.kind, MEMORY_SOURCE_KIND);
  assert.equal(isMemoryDataset(d), true);
  assert.equal(d.source.rows, ROWS, 'the rows are not copied');
  assert.equal(d.source.geometries, GEOMETRIES);
  assert.equal(d.table.crs, 'OGC:CRS84', "'lonlat' normalizes to the CRS a format recognises");
  assert.equal(d.table.rowCount, 3);
  assert.deepEqual(
    d.table.columns.map((c) => c.name),
    ['id', 'pop', 'geometry'],
    'the geometry column is declared even when the host left it out (its rows do not carry one)',
  );
});

test('createMemoryDataset: geometries must be parallel to rows', () => {
  assert.throws(() => createMemoryDataset({ rows: ROWS, geometries: [GEOMETRIES[0]] }), (err) => err.code === 'DATASET_UNSUPPORTED');
  assert.throws(() => createMemoryDataset({ rows: 'nope' }), (err) => err.code === 'DATASET_UNSUPPORTED');
});

/* ------------------------------------------------------------------ *
 * The formats
 * ------------------------------------------------------------------ */

test('geojson from a memory dataset: every row, every geometry, no request', async () => {
  const sink = memorySink();
  const handle = download(dataset(), null, FILTER, { format: 'geojson', filename: 'mem.geojson' }, { sink });
  const result = await handle.result;

  assert.equal(result.rows, 3);
  assert.equal(result.requests, 0, 'a memory download issues no request');
  assert.equal(result.readBytes, 0);
  assert.equal(handle.state, 'done');

  const fc = JSON.parse(decodeText(result));
  assert.equal(fc.type, 'FeatureCollection');
  assert.equal(fc.features.length, 3);
  assert.deepEqual(
    fc.features.map((f) => f.properties.id),
    ['a', 'b', 'c'],
    'row order is the host array order',
  );
  assert.deepEqual(fc.features[0].geometry, GEOMETRIES[0]);
  assert.deepEqual(fc.features[1].geometry, GEOMETRIES[1]);
  assert.deepEqual(fc.features[2].geometry, GEOMETRIES[2]);
});

test('geometry passthrough fidelity: coordinates survive the writer unrounded at full precision', async () => {
  const geometry = { type: 'Point', coordinates: [-122.6789123, 45.5123456] };
  const sink = memorySink();
  const handle = download(
    createMemoryDataset({ rows: [{ id: 'p' }], geometries: [geometry] }),
    null,
    FILTER,
    { format: 'geojson' },
    { sink },
  );
  const fc = JSON.parse(decodeText(await handle.result));
  assert.deepEqual(fc.features[0].geometry, geometry, 'the host object reaches the writer unchanged');
  // The descriptor holds LIVE references, so the one thing worth asserting is
  // that the writer did not reach back into them. This compared a module-level
  // fixture the download never saw, so it could not fail whatever the engine
  // did; compare the array that was actually handed over.
  const rows = [{ id: 'p' }];
  const geometries = [{ type: 'Point', coordinates: [-122.6789123, 45.5123456] }];
  const before = JSON.stringify({ rows, geometries });
  await download(
    createMemoryDataset({ rows, geometries }),
    null,
    FILTER,
    { format: 'geojson' },
    { sink: memorySink() },
  ).result;
  assert.equal(JSON.stringify({ rows, geometries }), before, 'the host arrays are never mutated');
});

test('geoparquet from a memory dataset: reads back with the rows and geometry it was given', async () => {
  const sink = memorySink();
  const handle = download(dataset(), null, FILTER, { format: 'geoparquet', filename: 'mem.parquet' }, { sink });
  const result = await handle.result;
  assert.equal(result.rows, 3);

  const bytes = textOf(result);
  const file = bufferOf(bytes);
  const metadata = await hyparquet.parquetMetadataAsync(file);
  const rows = await hyparquet.parquetReadObjects({ file, metadata, compressors, utf8: false });
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((r) => r.id),
    ['a', 'b', 'c'],
  );
  // The writer re-encodes each geometry to real WKB bytes; a decoded
  // GeoJSON object written straight into a byte column would have crashed
  // hyparquet-writer (see geoparquet-write.test.js). hyparquet reads the
  // `geo` metadata this writer wrote and decodes the column back for us,
  // which is the round trip worth asserting: the geometry the host handed
  // over is the geometry the file holds.
  assert.deepEqual(
    rows.map((r) => r.geometry),
    GEOMETRIES,
    'every geometry survives the WKB round trip intact',
  );
  const geo = JSON.parse(metadata.key_value_metadata.find((kv) => kv.key === 'geo').value);
  assert.deepEqual([...geo.columns.geometry.geometry_types].sort(), ['MultiPoint', 'Point', 'Polygon']);
});

test('dropGeometry on a memory dataset: the geometry column is left out of the output', async () => {
  const sink = memorySink();
  const handle = download(
    dataset(),
    null,
    { ...FILTER, columns: { dropGeometry: true } },
    { format: 'geojson' },
    { sink },
  );
  const fc = JSON.parse(decodeText(await handle.result));
  assert.equal(fc.features.length, 3);
  assert.equal(fc.features[0].geometry, null, 'a dropped geometry writes null, not coordinates');
  assert.equal(fc.features[0].properties.id, 'a');
});

/* ------------------------------------------------------------------ *
 * Filters -- applied exactly as the hyparquet engine applies them
 * ------------------------------------------------------------------ */

test('a where[] predicate and a limit narrow a memory download', async () => {
  const sink = memorySink();
  const handle = download(
    dataset(),
    null,
    { ...FILTER, where: [{ col: 'pop', op: '>=', value: 20 }] },
    { format: 'geojson' },
    { sink },
  );
  const fc = JSON.parse(decodeText(await handle.result));
  assert.deepEqual(
    fc.features.map((f) => f.properties.id),
    ['b', 'c'],
  );

  const limited = download(dataset(), null, { ...FILTER, limit: 1 }, { format: 'geojson' }, { sink: memorySink() });
  const limitedResult = await limited.result;
  assert.equal(limitedResult.rows, 1);
  assert.equal(limitedResult.truncated, true);
});

test('an Area filters a memory dataset by bbox, and a row with no geometry cannot match one', async () => {
  const area = {
    id: 'box',
    geometry: null,
    filterGeometry: null,
    bbox: [-123, 45, -122, 46],
    bboxes: [[-123, 45, -122, 46]],
    vertexCount: 0,
    provenance: {},
  };
  const rows = [{ id: 'in' }, { id: 'out' }, { id: 'nogeom' }];
  const geometries = [{ type: 'Point', coordinates: [-122.6, 45.5] }, { type: 'Point', coordinates: [10, 10] }, null];
  const handle = download(createMemoryDataset({ rows, geometries }), area, FILTER, { format: 'geojson' }, { sink: memorySink() });
  const fc = JSON.parse(decodeText(await handle.result));
  assert.deepEqual(
    fc.features.map((f) => f.properties.id),
    ['in'],
  );
});

/* ------------------------------------------------------------------ *
 * The handle: events, estimate, empty, cancel
 * ------------------------------------------------------------------ */

test('progress phases and the done event fire over a memory dataset', async () => {
  const phases = [];
  const states = [];
  let doneEvent = null;
  const handle = download(dataset(), null, FILTER, { format: 'geojson' }, { sink: memorySink() });
  handle.on('progress', (p) => phases.push(p.phase));
  handle.on('state', ({ state }) => states.push(state));
  handle.on('done', (r) => {
    doneEvent = r;
  });

  const est = await handle.estimate;
  const result = await handle.result;

  assert.deepEqual(states, ['running', 'done']);
  // `planning` fires once before the sink opens and `finalizing` once after
  // the last batch; in between, `writing` (download.js, per batch handed to
  // the writer) and `reading` (the engine, per batch iterated) interleave,
  // the same pair a parquet download emits.
  assert.deepEqual([...new Set(phases)].sort(), ['finalizing', 'planning', 'reading', 'writing']);
  assert.equal(phases[0], 'planning');
  assert.equal(phases.at(-1), 'finalizing');
  assert.equal(doneEvent, result, "the 'done' payload is the resolved result");

  // The estimate is the real `finalizeEstimate` over the memory plan.
  assert.equal(est.rows.exact, true, 'with no filter, the row count is known exactly');
  assert.equal(est.rows.estimate, 3);
  assert.equal(est.requests, 0);
  assert.equal(est.readBytes.estimate, 0);
  assert.equal(est.metadataSource, 'memory');
  assert.equal(est.files.total, 0);
  assert.equal(
    est.warnings.some((w) => w.code === 'no-covering'),
    false,
    'no read to narrow, so no covering warning',
  );
  assert.ok(est.ceiling.limits.rows > 0, 'the ceiling is still computed');
});

test('estimate() routes a memory dataset without touching the network', async () => {
  const est = await estimate(dataset(), null, FILTER, { output: { format: 'geojson' } });
  assert.equal(est.rows.estimate, 3);
  assert.equal(est.requests, 0);
  assert.ok(est.outputBytes.estimate > 0, 'the format\'s own estimateBytes ran over a geometry-carrying schema');
});

test('an empty memory dataset writes an empty FeatureCollection and ends done', async () => {
  const handle = download(createMemoryDataset({ columns: COLUMNS, rows: [] }), null, FILTER, { format: 'geojson' }, { sink: memorySink() });
  const result = await handle.result;
  assert.equal(result.rows, 0);
  assert.equal(handle.state, 'done');
  const fc = JSON.parse(decodeText(result));
  assert.deepEqual(fc, { type: 'FeatureCollection', features: [] });
  const est = await handle.estimate;
  assert.equal(est.rows.estimate, 0);
  assert.equal(est.rowGroups.total, 0);
});

test('cancel mid-write ends cancelled, with CANCELLED on result -- not a data error', async () => {
  // More rows than one batch, so there is a mid-write moment to cancel in.
  const rows = Array.from({ length: MEMORY_BATCH_ROWS * 2 + 7 }, (_, i) => ({ id: `r${i}` }));
  const geometries = rows.map((_, i) => ({ type: 'Point', coordinates: [i / 1000, 1] }));
  const handle = download(createMemoryDataset({ rows, geometries }), null, FILTER, { format: 'geojson' }, { sink: memorySink() });

  let batches = 0;
  handle.on('progress', (p) => {
    if (p.phase !== 'writing') return;
    batches += 1;
    if (batches === 1) void handle.cancel('user changed their mind');
  });

  await assert.rejects(handle.result, (err) => err instanceof CancelledError && err.code === 'CANCELLED');
  await handle.cancel();
  assert.equal(handle.state, 'cancelled');
  assert.ok(batches >= 1 && batches < Math.ceil(rows.length / MEMORY_BATCH_ROWS), 'the run stopped short of every batch');
});

test('a memory dataset cannot be raw passthrough: there are no published files to copy', async () => {
  const handle = download(dataset(), null, FILTER, { format: 'parquet-raw' }, { sink: memorySink() });
  await assert.rejects(handle.result, (err) => err.code === 'FORMAT_CAPABILITY');
  assert.equal(handle.state, 'failed');
});

/* ------------------------------------------------------------------ *
 * Regressions
 * ------------------------------------------------------------------ */

test('an empty MultiLineString part does not drag its row into every area', async () => {
  // The bbox union fed an empty part's inverted sentinel back in as two real
  // corners, which made the row's box the whole world. A download clipped to
  // Australia then wrote a road in Portland. `nwb_wegen`, the dataset this
  // engine was built for, is MultiLineString.
  const australia = {
    id: 'box',
    geometry: null,
    filterGeometry: null,
    bbox: [112, -44, 154, -10],
    bboxes: [[112, -44, 154, -10]],
    vertexCount: 0,
    provenance: {},
  };
  const portland = [[-122.6, 45.5], [-122.5, 45.6]];
  const rows = [{ id: 'portland-with-empty-part' }, { id: 'portland-clean' }, { id: 'sydney' }];
  const geometries = [
    { type: 'MultiLineString', coordinates: [portland, []] },
    { type: 'MultiLineString', coordinates: [portland] },
    { type: 'MultiLineString', coordinates: [[[151.2, -33.87], [151.3, -33.8]]] },
  ];
  const handle = download(createMemoryDataset({ rows, geometries }), australia, FILTER, { format: 'geojson' }, { sink: memorySink() });
  const fc = JSON.parse(decodeText(await handle.result));
  assert.deepEqual(fc.features.map((f) => f.properties.id), ['sydney']);
});

test('a lon/lat crs alias is accepted in any case, and by every writer', async () => {
  // These all name lon/lat. A case-sensitive alias table beside the caller
  // accepted only the lowercase spellings; the rest reached `table.crs`
  // unchanged, passed `download()`'s gate, and were refused inside a writer --
  // after the sink, and so after the reader's save dialog.
  for (const crs of ['lonlat', 'LONLAT', 'LonLat', 'lon/lat', 'LONGLAT', 'wgs84', 'WGS84',
                     'crs84', 'CRS84', 'EPSG:4326', 'epsg:4326', 'OGC:CRS84', 'ogc:crs84',
                     'urn:ogc:def:crs:OGC:1.3:CRS84', "'EPSG:4326'"]) {
    const ds = createMemoryDataset({ rows: [{ id: 'a' }], geometries: [{ type: 'Point', coordinates: [1, 2] }], crs });
    assert.equal(ds.table.crs, 'OGC:CRS84', `crs ${JSON.stringify(crs)} should normalize to OGC:CRS84`);
    const handle = download(ds, null, FILTER, { format: 'geojson' }, { sink: memorySink() });
    const fc = JSON.parse(decodeText(await handle.result));
    assert.equal(fc.features.length, 1, `crs ${JSON.stringify(crs)} should write its row`);
  }
  // A projected declaration is still refused, and before the sink opens.
  const projected = createMemoryDataset({ rows: [{ id: 'a' }], geometries: [{ type: 'Point', coordinates: [1, 2] }], crs: 'EPSG:28992' });
  assert.equal(projected.table.crs, 'EPSG:28992');
  const sink = memorySink();
  await assert.rejects(
    download(projected, null, FILTER, { format: 'geojson' }, { sink }).result,
    (err) => err.code === 'DATASET_CRS_UNSUPPORTED',
  );
});

test('the read-path entry points refuse a memory dataset with a typed error', async () => {
  // Documented as not taking one. They reached `resolveDataset` anyway and
  // died on a bare `TypeError` about `undefined.replace`.
  const { queryRows, describeDataset } = await import('../src/query.js');
  const { warmParts } = await import('../src/estimate.js');
  const ds = createMemoryDataset({ rows: [{ id: 'a' }], geometries: [{ type: 'Point', coordinates: [1, 2] }] });
  for (const [name, call] of [
    ['queryRows', () => queryRows(ds, null, FILTER)],
    ['describeDataset', () => describeDataset(ds)],
    ['warmParts', () => warmParts(ds)],
  ]) {
    await assert.rejects(call(), (err) => {
      assert.equal(err.code, 'DATASET_UNSUPPORTED', `${name} should throw a typed CngError`);
      assert.equal(err.context.sourceKind, MEMORY_SOURCE_KIND);
      assert.match(err.message, new RegExp(`^${name}:`));
      return true;
    }, `${name} should reject`);
  }
});
