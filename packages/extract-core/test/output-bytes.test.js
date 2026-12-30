// Item 7: `FormatPlugin.estimateBytes(schema, rows, ctx)` -- the additive
// third argument carrying the dataset's own average geometry bytes per
// row, and the path that number takes from parquet footer statistics into
// `Estimate.outputBytes` and both ceiling checks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { createGeoJsonFormat, estimateGeoJsonBytes } from '../src/formats/geojson.js';
import { createGeoParquetFormat, estimateGeoParquetBytes } from '../src/formats/geoparquet.js';
import { avgColumnBytesPerRow } from '../src/prune.js';
import { finalizeEstimate } from '../src/estimate.js';
import { download } from '../src/download.js';
import { memorySink } from '../src/sinks.js';
import { UNBOUNDED_BYTES } from '../src/ceiling.js';
import { openFakeHostedParquet, enginePlanFor } from './helpers/fake-parquet-host.js';

const SCHEMA = [{ name: 'id', type: 'string' }, { name: 'confidence', type: 'float32' }, { name: 'geometry', type: 'geometry' }];
const ROWS = { min: 0, max: 1000, estimate: 800, exact: false };
const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

// --- avgColumnBytesPerRow: the footer-metadata half --------------------

function rg(index, numRows, cols) {
  const columns = new Map();
  for (const [path, [comp, uncomp]] of Object.entries(cols)) {
    columns.set(path, { statistics: undefined, totalCompressedSize: comp, totalUncompressedSize: uncomp });
  }
  return { index, rowStart: index * numRows, rowEnd: index * numRows + numRows, numRows, columns };
}

test('avgColumnBytesPerRow uses UNCOMPRESSED size, so the model does not depend on the source codec', () => {
  const groups = [rg(0, 100, { geometry: [1_000, 50_000] }), rg(1, 100, { geometry: [2_000, 70_000] })];
  // (50_000 + 70_000) / 200 rows, not (1_000 + 2_000) / 200
  assert.equal(avgColumnBytesPerRow(groups, 'geometry'), 600);
});

test('avgColumnBytesPerRow sums a struct geometry column\'s leaf chunks under its top-level name', () => {
  const groups = [rg(0, 10, { 'geometry.x': [1, 100], 'geometry.y': [1, 100], other: [1, 9999] })];
  assert.equal(avgColumnBytesPerRow(groups, 'geometry'), 20);
});

test('avgColumnBytesPerRow returns null when the column is absent or the groups hold no rows', () => {
  assert.equal(avgColumnBytesPerRow([rg(0, 100, { other: [1, 2] })], 'geometry'), null);
  assert.equal(avgColumnBytesPerRow([], 'geometry'), null);
  assert.equal(avgColumnBytesPerRow([rg(0, 0, { geometry: [0, 0] })], 'geometry'), null);
});

// Reviewer finding 3: an index built with `--no-uncompressed` (or without
// `--stats`'s cousin, the uncompressed-size column) carries NO uncompressed
// figure at all for a chunk -- `decodeRowGroups` (parquet-io.js) must then
// hand this function `totalUncompressedSize: null`, not `0`, for that
// chunk. Reading it as 0 silently told `genericOutputBytesModel`/a format's
// `estimateBytes` the geometry is zero bytes, instead of "unknown, fall
// back to the per-row constant" -- measured in the repro as 1,485 bytes
// modelled where the footer path (which always has the real figure) models
// 2,117.
test('avgColumnBytesPerRow returns null (not 0) when no chunk had an uncompressed size at all', () => {
  const groups = [rg(0, 100, { geometry: [1_000, null] }), rg(1, 100, { geometry: [2_000, null] })];
  assert.equal(avgColumnBytesPerRow(groups, 'geometry'), null, 'unknown, not zero');
});

// --- the per-format geometry term --------------------------------------

test('geojson estimateBytes adds a geometry term from ctx.avgGeometryBytes', () => {
  const withGeom = estimateGeoJsonBytes(SCHEMA, ROWS, { avgGeometryBytes: 745.2 });
  // 3 cols * 25 + 745.2 * 1.55 + 40 = 75 + 1195.06 = 1270.06 per row
  assert.ok(Math.abs(withGeom.estimate / ROWS.estimate - 1270.06) < 0.5, `got ${withGeom.estimate / ROWS.estimate}/row`);
  assert.equal(withGeom.exact, false);
  // and it is what the measured output needs: 795 FTW rows wrote 963,287
  const ftw = estimateGeoJsonBytes(SCHEMA, { min: 795, max: 795, estimate: 795, exact: true }, { avgGeometryBytes: 745.2 });
  const ratio = ftw.estimate / 963_287;
  assert.ok(ratio > 0.9 && ratio < 1.2, `expected the FTW GeoJSON model within -10%/+20% of the 963,287 bytes written, got ratio ${ratio.toFixed(3)}`);
});

test('geoparquet estimateBytes models geometry 1:1 with the source WKB bytes', () => {
  const e = estimateGeoParquetBytes(SCHEMA, { min: 218, max: 218, estimate: 218, exact: true }, { avgGeometryBytes: 37_094 });
  // CGAZ ADM0: 218 rows, 8,044,920 bytes actually written
  const ratio = e.estimate / 8_044_920;
  assert.ok(ratio > 0.95 && ratio < 1.1, `expected the CGAZ ADM0 GeoParquet model within 10% of what was written, got ${ratio.toFixed(3)}`);
});

test('every shipped format plugin accepts the third argument and is unchanged without it', async () => {
  const extras = await import('../../format-extras/src/index.js');
  const gpkg = await import('../../format-gpkg/src/index.js');
  const shapefile = await import('../../format-shapefile/src/index.js');
  const flatgeobuf = await import('../../format-flatgeobuf/src/index.js');

  /** @type {{ id: string, estimateBytes: Function }[]} */
  const subjects = [
    createGeoJsonFormat(),
    createGeoParquetFormat(),
    extras.createCsvFormat(),
    extras.createEsriJsonFormat(),
    extras.csvFormatDescriptor,
    extras.esriJsonFormatDescriptor,
    gpkg.gpkgFormatDescriptor,
    shapefile.createShapefileFormat(),
    shapefile.shapefileFormatDescriptor,
    flatgeobuf.flatGeobufFormatDescriptor,
  ];

  for (const s of subjects) {
    // 1. Backwards compatible: no ctx at all, no NaN, still a Bounded.
    const bare = s.estimateBytes(SCHEMA, ROWS);
    for (const k of ['min', 'max', 'estimate']) {
      assert.equal(typeof bare[k], 'number', `${s.id}.${k}`);
      assert.ok(Number.isFinite(bare[k]), `${s.id}.${k} must be finite, got ${bare[k]}`);
    }
    assert.equal(bare.exact, false, s.id);
    assert.ok(bare.min <= bare.estimate && bare.estimate <= bare.max, s.id);

    // 2. A null/absent geometry figure behaves exactly like no ctx.
    assert.deepEqual(s.estimateBytes(SCHEMA, ROWS, { avgGeometryBytes: null }), bare, s.id);
    assert.deepEqual(s.estimateBytes(SCHEMA, ROWS, {}), bare, s.id);

    // 3. A real geometry figure moves the number, monotonically.
    const small = s.estimateBytes(SCHEMA, ROWS, { avgGeometryBytes: 100 });
    const big = s.estimateBytes(SCHEMA, ROWS, { avgGeometryBytes: 10_000 });
    assert.ok(big.estimate > small.estimate, `${s.id}: a bigger geometry must model more bytes`);
    assert.ok(big.estimate / small.estimate > 10, `${s.id}: a 100x geometry must dominate the per-row total, got ${(big.estimate / small.estimate).toFixed(1)}x`);
  }
});

test('a lazy descriptor and its loaded plugin model the same bytes', async () => {
  const extras = await import('../../format-extras/src/index.js');
  const shapefile = await import('../../format-shapefile/src/index.js');
  const flatgeobuf = await import('../../format-flatgeobuf/src/index.js');
  const ctx = { avgGeometryBytes: 4_470.5 };
  const pairs = [
    [extras.csvFormatDescriptor, extras.createCsvFormat()],
    [extras.esriJsonFormatDescriptor, extras.createEsriJsonFormat()],
    [shapefile.shapefileFormatDescriptor, shapefile.createShapefileFormat()],
    [flatgeobuf.flatGeobufFormatDescriptor, flatgeobuf.createFlatGeobufFormat({ serialize: () => new Uint8Array() })],
  ];
  for (const [descriptor, plugin] of pairs) {
    assert.deepEqual(descriptor.estimateBytes(SCHEMA, ROWS, ctx), plugin.estimateBytes(SCHEMA, ROWS, ctx), descriptor.id);
  }
});

// --- the whole path, through download() --------------------------------

/** A dataset descriptor over the fake-hosted parquet file, with a declared table. */
function fakeDataset(url, fetchImpl) {
  return {
    dataset: {
      spec: 'cng-dataset/1.0',
      id: 'fake',
      title: 'fake',
      source: { kind: 'parquet', url },
      table: {
        geometryColumn: 'geometry',
        geometryEncoding: 'WKB',
        crs: 'OGC:CRS84',
        bbox: { kind: 'none' },
        columns: [
          { name: 'id', type: 'string' },
          { name: 'n', type: 'int32' },
          { name: 'cat', type: 'string' },
          { name: 'geometry', type: 'geometry' },
        ],
      },
    },
    fetch: fetchImpl,
  };
}

test('the geometry term reaches Estimate.outputBytes through download()', async () => {
  const hosted = await openFakeHostedParquet({ groups: 4, rowsPerGroup: 25 });
  // Reuse the same byte buffer through a fresh range-serving fetch so
  // download() can resolve the dataset itself.
  const { rangeFetch } = await import('./helpers/fake-parquet-host.js');
  const fetchImpl = rangeFetch(hosted.bytes);
  const { dataset } = fakeDataset('https://example.invalid/t.parquet', fetchImpl);

  const seen = [];
  const format = {
    ...createGeoJsonFormat(),
    estimateBytes(schema, rows, ctx) {
      seen.push(ctx);
      return estimateGeoJsonBytes(schema, rows, ctx);
    },
  };
  const { registerFormat } = await import('../src/registry.js');
  registerFormat({ ...format, id: 'geojson-spy' });

  const handle = download(
    dataset,
    null,
    { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } },
    { spec: 'cng-output/1.0', format: 'geojson-spy', filename: 'x.geojson' },
    { sink: memorySink(), fetch: fetchImpl, acceptCeiling: true },
  );
  const est = await handle.estimate;
  await handle.result;

  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0].avgGeometryBytes, 'number');
  assert.ok(seen[0].avgGeometryBytes > 0);
  assert.equal(seen[0].geometryColumn, 'geometry');
  // outputBytes is the format's number, geometry term included -- not the
  // generic fallback model.
  const expected = estimateGeoJsonBytes(
    [
      { name: 'id', type: 'string' },
      { name: 'n', type: 'int32' },
      { name: 'cat', type: 'string' },
      { name: 'geometry', type: 'geometry' },
    ],
    est.rows,
    seen[0],
  );
  assert.deepEqual(est.outputBytes, expected);
});

test('the improved outputBytes is what the outputBytes ceiling checks, and geoparquet is no longer bounded by memoryBudget', async () => {
  const hosted = await openFakeHostedParquet({ groups: 4, rowsPerGroup: 25 });
  const { rangeFetch } = await import('./helpers/fake-parquet-host.js');
  const fetchImpl = rangeFetch(hosted.bytes);
  const { dataset } = fakeDataset('https://example.invalid/t.parquet', fetchImpl);
  const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

  // A ceiling just under the geometry-inclusive number must now trip,
  // where the old attribute-only model would have sailed under it.
  const probe = download(dataset, null, filter, { spec: 'cng-output/1.0', format: 'geojson' }, { sink: memorySink(), fetch: fetchImpl, acceptCeiling: true });
  const probeEst = await probe.estimate;
  await probe.result;
  const geomInclusiveMax = probeEst.outputBytes.max;
  const attributesOnlyMax = 4 * 25 * probeEst.rows.max; // what `schema.length * 25` alone would have said
  assert.ok(geomInclusiveMax > attributesOnlyMax, `the geometry term must raise the number: ${geomInclusiveMax} vs ${attributesOnlyMax}`);

  const blocked = download(dataset, null, filter, { spec: 'cng-output/1.0', format: 'geojson' }, {
    sink: memorySink(),
    fetch: fetchImpl,
    ceiling: { outputBytes: attributesOnlyMax },
  });
  const blockedEst = await blocked.estimate;
  assert.ok(blockedEst.ceiling.breaches.includes('outputBytes'));
  await blocked.cancel('done asserting');

  // `geoparquet` used to be the buffering example here (`memoryFactor: 2`,
  // so a tiny `memoryBudget` forced a breach). Since GitHub issue #4 it
  // streams row groups to the sink, so `memoryBudget` no longer bounds it
  // at all: the same request that used to be refused now passes, with the
  // streaming limit. (The buffering derivation itself is covered by
  // ceiling.test.js against explicit buffering formats.)
  const streamed = download(dataset, null, filter, { spec: 'cng-output/1.0', format: 'geoparquet' }, {
    sink: memorySink(),
    fetch: fetchImpl,
    ceiling: { memoryBudget: 2_000 },
  });
  const streamedEst = await streamed.estimate;
  assert.equal(streamedEst.ceiling.breaches.includes('outputBytes'), false);
  assert.equal(streamedEst.ceiling.limits.outputBytes, UNBOUNDED_BYTES);
  const streamedResult = await streamed.result;
  assert.ok(streamedResult.rows > 0);
});

test('a dataset whose geometry column has no chunks still estimates (null avgGeometryBytes)', async () => {
  const hosted = await openFakeHostedParquet({ groups: 2, rowsPerGroup: 5 });
  const plan = enginePlanFor({ handle: hosted.handle });
  // No geometry column by that name -> null, and the plugins fall back.
  assert.equal(avgColumnBytesPerRow(plan.plan.perPart[0].selectedRowGroups, 'not_a_column'), null);
  const fallback = estimateGeoJsonBytes(SCHEMA, ROWS, { avgGeometryBytes: null });
  assert.deepEqual(fallback, estimateGeoJsonBytes(SCHEMA, ROWS));
});

// --- the generic floor, for a geometry term with nothing to work from ---
//
// A format that fell back to its flat per-row geometry constant is
// guessing about the quantity that usually dominates the output (measured:
// 134 kB modelled against 618 kB written, for a real CSV download). The
// generic model derives its per-row figure from `readBytes` -- the exact
// compressed size of the column chunks this plan will read, geometry
// included -- so where the format's own model is blind, it is the floor.

/** A `planRequest()`-shaped plan, with the geometry/readBytes knobs this behaviour turns on. */
function planWith({ avgGeometryBytes, outputColumns = ['id', 'geometry'], rows = 1000, readBytes = 500_000 }) {
  return {
    geometryColumn: 'geometry',
    table: { crs: 'OGC:CRS84', columns: SCHEMA },
    resolved: { attribution: [] },
    outputColumns,
    readColumns: ['id', 'geometry'],
    covering: { kind: 'none' },
    perPart: [],
    partStages: [],
    rowGroupBboxStage: { stage: 'row-group-bbox', before: 1, after: 1, basis: 'no area supplied' },
    rowGroupStatsStage: { stage: 'row-group-stats', before: 1, after: 1, basis: 'no time filter' },
    rowGroupWhereStage: { stage: 'row-group-where', before: 1, after: 1, basis: 'no where filter' },
    whereDecidable: false,
    whereStatsSeen: false,
    avgGeometryBytes,
    parts: [{ url: 'https://example.test/d.parquet' }],
    selectedParts: [{ url: 'https://example.test/d.parquet' }],
    allRowGroupsTotal: 1,
    selectedRowGroupsTotal: 1,
    maxRowsBeforeLimit: rows,
    rows: { min: rows, max: rows, estimate: rows, exact: true },
    readBytes: { min: readBytes, max: readBytes, estimate: readBytes, exact: true },
    requests: 1,
  };
}

/** A format whose geometry term is a flat guess, far under what the bytes say. */
const BLIND_FORMAT = {
  id: 'blind',
  streaming: true,
  capabilities: { nestedColumns: false, mixedGeometryTypes: true, crs: ['OGC:CRS84'] },
  estimateBytes: (schema, rows) => ({ min: rows.min * 30, max: rows.max * 30, estimate: rows.estimate * 30, exact: false }),
};

// 500,000 read bytes over 1,000 rows is 500 B/row compressed; x1.6 is the
// generic model's expansion. 800 B/row floors the format's own 30 B/row.
const GENERIC_PER_ROW = 800;

test('outputBytes is floored by the generic model when the format had no avgGeometryBytes to model geometry from', async () => {
  const est = await finalizeEstimate(planWith({ avgGeometryBytes: null }), null, FILTER, { formatOverride: BLIND_FORMAT });
  assert.equal(est.outputBytes.estimate, 1000 * GENERIC_PER_ROW);
  assert.equal(est.outputBytes.max, 1000 * GENERIC_PER_ROW);
  assert.equal(est.outputBytes.exact, false, 'a clamped number is not a measurement of anything');
});

test('a plan whose footer DID report avgGeometryBytes keeps the format\'s own measured model', async () => {
  const est = await finalizeEstimate(planWith({ avgGeometryBytes: 400 }), null, FILTER, { formatOverride: BLIND_FORMAT });
  assert.equal(est.outputBytes.estimate, 1000 * 30, 'not floored: the format had the real figure and chose this number');
});

test('dropGeometry is not floored by bytes the output will not carry', async () => {
  const plan = planWith({ avgGeometryBytes: null, outputColumns: ['id'] });
  const est = await finalizeEstimate(plan, null, { ...FILTER, columns: { dropGeometry: true } }, { formatOverride: BLIND_FORMAT });
  assert.equal(est.outputBytes.estimate, 1000 * 30);
});

test('the floor never lowers an estimate that is already above it', async () => {
  const big = {
    ...BLIND_FORMAT,
    estimateBytes: (schema, rows) => ({ min: rows.min * 5000, max: rows.max * 5000, estimate: rows.estimate * 5000, exact: false }),
  };
  const est = await finalizeEstimate(planWith({ avgGeometryBytes: null }), null, FILTER, { formatOverride: big });
  assert.equal(est.outputBytes.estimate, 1000 * 5000);
});
