// A covering column that is DECLARED but cannot be read -- the real shape of
// STAC-GeoParquet, whose `bbox` is a LIST (or, as hyparquet-writer writes an
// array here, a JSON string), not the `{xmin,ymin,xmax,ymax}` struct a
// `{ kind: 'struct', column: 'bbox' }` covering promises.
//
// Two findings, both of them silent:
//
//   1. With an area, `engine-hyparquet.js` asked `rowBBox()` for every row's
//      box, got `null` from the unreadable covering, and dropped the row --
//      every row -- when the geometry had not been read (`dropGeometry`, or
//      `mode: 'bbox'`, or a degraded Area). Zero rows, no warning. A row must
//      never be dropped because its bbox was *unknowable*.
//   2. The estimate still reported `basis: 'covering bbox'` and suppressed
//      `no-covering`, so a full scan looked like a pruned read.
//
// The fix decides at plan time: once the first footer is read, a covering that
// yields no bbox for any row group (and has no native GeospatialStatistics to
// fall back to) is downgraded to `{ kind: 'none' }`, which is what makes the
// geometry be read for the row test and what makes the narration honest.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { rangeFetch, squareWkb } from './helpers/fake-parquet-host.js';
import { buildScenes, scenesDataset, scenesHost } from './helpers/scenes-fixture.js';
import { queryRows } from '../src/query.js';
import { estimate, inferTableFromSchema } from '../src/estimate.js';
import { download } from '../src/download.js';
import { memorySink } from '../src/sinks.js';

const URL_ = 'https://example.invalid/items.parquet';

/** Six rows in two row groups; `bbox` is an ARRAY column, not a struct. */
function itemsHost() {
  const ids = [];
  const bboxes = [];
  const geoms = [];
  for (let i = 0; i < 6; i++) {
    ids.push(`i${i}`);
    bboxes.push([i, 0, i + 1, 1]);
    geoms.push(squareWkb(i, 0, 1));
  }
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'id', data: ids, type: 'STRING', nullable: true },
      { name: 'bbox', data: bboxes, nullable: true },
      { name: 'geometry', data: geoms, type: 'BYTE_ARRAY', nullable: true },
    ],
    rowGroupSize: 3,
    createdBy: '@cngeo/extract-core test',
  });
  return rangeFetch(new Uint8Array(buffer));
}

/** The descriptor declares the struct covering the file does not really have. */
function itemsDataset() {
  return {
    spec: 'cng-dataset/1.0',
    id: 'items',
    source: { kind: 'parquet', url: URL_ },
    table: {
      geometryColumn: 'geometry',
      geometryEncoding: 'WKB',
      crs: 'OGC:CRS84',
      bbox: { kind: 'struct', column: 'bbox' },
      columns: [
        { name: 'id', type: 'string' },
        { name: 'bbox', type: 'struct' },
        { name: 'geometry', type: 'geometry' },
      ],
    },
    attribution: [],
  };
}

/** An Area over i0..i3 with NO filter geometry (pitfall 2: the big countries). */
function degradedArea() {
  return {
    type: 'Area',
    id: 'a',
    name: 'box',
    crs: 'EPSG:4326',
    bbox: [-1, -1, 3.5, 2],
    bboxes: [[-1, -1, 3.5, 2]],
    crossesAntimeridian: false,
    geometry: { type: 'Polygon', coordinates: [[[-1, -1], [3.5, -1], [3.5, 2], [-1, 2], [-1, -1]]] },
    filterGeometry: null,
    vertexCount: { display: 5, filter: 0 },
    provenance: { source: 'upload', combine: 'single', geometryVariant: 'unknown', attribution: [] },
  };
}

test('dropGeometry + an area + an unreadable covering still matches rows (not zero)', async () => {
  const fetchImpl = itemsHost();
  const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' }, columns: { dropGeometry: true } };
  const result = await queryRows(itemsDataset(), degradedArea(), filter, { fetch: fetchImpl, geometry: 'none' });
  assert.deepEqual(result.rows.map((r) => r.id), ['i0', 'i1', 'i2', 'i3']);
  assert.ok(!('geometry' in result.rows[0]), 'dropGeometry still keeps geometry out of the output');
});

test('download() with dropGeometry, an area and an unreadable covering writes the matching rows', async () => {
  const fetchImpl = itemsHost();
  const sink = memorySink();
  const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' }, columns: { dropGeometry: true } };
  const handle = download(itemsDataset(), degradedArea(), filter, { spec: 'cng-output/1.0', format: 'geojson' }, { sink, fetch: fetchImpl });
  const result = await handle.result;
  assert.equal(result.rows, 4);
});

test('an unreadable covering with no native statistics reports a full scan and warns no-covering', async () => {
  const fetchImpl = itemsHost();
  const est = await estimate(itemsDataset(), degradedArea(), { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' } }, { fetch: fetchImpl });
  const bboxStage = est.prune.find((s) => s.stage === 'row-group-bbox');
  assert.match(bboxStage.basis, /full scan/i);
  assert.ok(
    est.warnings.some((w) => w.code === 'no-covering'),
    `expected a no-covering warning, got ${JSON.stringify(est.warnings.map((w) => w.code))}`,
  );
});

test('a usable covering is untouched: it still prunes, says "covering bbox", and does not warn', async () => {
  const host = scenesHost(buildScenes());
  const area = { ...degradedArea(), bbox: [9, -1, 11, 2], bboxes: [[9, -1, 11, 2]] };
  const est = await estimate(scenesDataset(), area, { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } }, { fetch: host.fetch });
  const bboxStage = est.prune.find((s) => s.stage === 'row-group-bbox');
  assert.equal(bboxStage.basis, 'covering bbox');
  assert.equal(bboxStage.after, 1, 'the covering columns still prune three of four row groups');
  assert.ok(!est.warnings.some((w) => w.code === 'no-covering'));
});

test('inferTableFromSchema: a LIST column named bbox is not a struct covering', () => {
  // STAC-GeoParquet's real shape: bbox is a LIST of four doubles, which is a
  // group in the flat schema (num_children > 0) but has no xmin/ymin fields.
  const schema = [
    { name: 'root', num_children: 3 },
    { name: 'id', type: 'BYTE_ARRAY', converted_type: 'UTF8' },
    { name: 'bbox', num_children: 1, converted_type: 'LIST' },
    { name: 'list', num_children: 1, repetition_type: 'REPEATED' },
    { name: 'element', type: 'DOUBLE' },
    { name: 'geometry', type: 'BYTE_ARRAY' },
  ];
  const table = inferTableFromSchema({ schema });
  assert.deepEqual(table.columns.map((c) => c.name), ['id', 'bbox', 'geometry']);
  assert.deepEqual(table.bbox, { kind: 'none' }, 'a LIST bbox cannot be read as a covering struct');
});

test('inferTableFromSchema: a real bbox struct is still inferred as the covering', () => {
  const schema = [
    { name: 'root', num_children: 2 },
    { name: 'bbox', num_children: 4 },
    { name: 'xmin', type: 'DOUBLE' },
    { name: 'ymin', type: 'DOUBLE' },
    { name: 'xmax', type: 'DOUBLE' },
    { name: 'ymax', type: 'DOUBLE' },
    { name: 'geometry', type: 'BYTE_ARRAY' },
  ];
  assert.deepEqual(inferTableFromSchema({ schema }).bbox, { kind: 'struct', column: 'bbox' });
});
