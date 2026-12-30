// A plugin format, driven by `download()` over an in-memory dataset
// (`@cngeo/extract-core`'s `source.kind: 'memory'`).
//
// This package's other tests drive `format.open()` directly, which proves
// the writer. What it cannot prove is the thing a host actually wants:
// that rows it has already decoded reach a *registered plugin* through the
// ordinary download pipeline, with no parquet file anywhere. That seam --
// memory engine -> download() -> registry -> this writer -> sink -- is
// what this file covers, and the CSV writer is the cheapest format to
// cover it with (no wasm, no spool, no CDN fetch).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDataset, download, getFormat, memorySink, registerFormat } from '@cngeo/extract-core';
import { createCsvFormat } from '../src/csv.js';

if (!getFormat('csv')) registerFormat(createCsvFormat());

const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

const ROWS = [
  { id: 'a', pop: 10 },
  { id: 'b', pop: 20 },
];
const GEOMETRIES = [
  { type: 'Point', coordinates: [-122.6, 45.5] },
  { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
];

function textOf(result) {
  return Buffer.concat(result.sink.chunks.map((c) => Buffer.from(c))).toString('utf8');
}

test('csv from an in-memory dataset: the host\'s rows and GeoJSON geometries, as WKT', async () => {
  const dataset = createMemoryDataset({
    id: 'mem',
    columns: [{ name: 'id', type: 'string' }, { name: 'pop', type: 'int64' }],
    rows: ROWS,
    geometries: GEOMETRIES,
    crs: 'lonlat',
  });

  const handle = download(dataset, null, FILTER, { format: 'csv', filename: 'mem.csv' }, { sink: memorySink() });
  const result = await handle.result;

  assert.equal(result.rows, 2);
  assert.equal(result.requests, 0, 'nothing was read over the network');

  const lines = textOf(result).trim().split('\n');
  assert.equal(lines.length, 3, 'a header and two rows');
  assert.match(lines[0], /^id,pop,/);
  assert.match(lines[1], /^a,10,/);
  assert.match(lines[1], /POINT\s*\(-122\.6 45\.5\)/, 'the GeoJSON geometry reached the writer and became WKT');
  assert.match(lines[2], /POLYGON\s*\(\(0 0/);
});
