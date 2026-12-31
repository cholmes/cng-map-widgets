import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCsvFormat } from '../src/csv.js';
import { geometryToWkt, isDecodedGeometry } from '../src/geometry.js';

function hasCli(bin, args = ['--version']) {
  try {
    execFileSync(bin, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const HAS_DUCKDB = hasCli('duckdb', ['-c', 'SELECT 1']);

function wkbPoint(x, y) {
  const buf = new Uint8Array(21);
  const view = new DataView(buf.buffer);
  buf[0] = 1;
  view.setUint32(1, 1, true);
  view.setFloat64(5, x, true);
  view.setFloat64(13, y, true);
  return buf;
}

async function writeCsv(batches, options = {}) {
  const format = createCsvFormat();
  let text = '';
  const encoderChunks = [];
  const ctx = {
    writer: { write: (buf) => { encoderChunks.push(buf); }, close: async () => {} },
    schema: options.schema ?? [],
    geometryColumn: 'geometry',
    crs: 'EPSG:4326',
    options: options.options ?? {},
    attribution: [],
  };
  const writer = await format.open(ctx);
  for (const batch of batches) await writer.writeBatch(batch);
  const result = await writer.close();
  text = Buffer.concat(encoderChunks.map((c) => Buffer.from(c))).toString('utf8');
  return { ...result, text };
}

test('csv format: header written immediately in open(), rows streamed, WKT geometry column appended', async () => {
  const schema = [{ name: 'name', type: 'string' }, { name: 'pop', type: 'int32' }, { name: 'geometry', type: 'geometry' }];
  const batch = { rows: 2, columns: { name: ['Vaduz', 'Schaan'], pop: [5696, 6162] }, geometry: [wkbPoint(9.5215, 47.141), wkbPoint(9.5064, 47.1662)] };
  const { rows, text } = await writeCsv([batch], { schema });
  assert.equal(rows, 2);
  const lines = text.trim().split('\r\n');
  assert.equal(lines[0], 'name,pop,wkt');
  assert.equal(lines[1], 'Vaduz,5696,POINT (9.5215 47.141)');
  assert.equal(lines[2], 'Schaan,6162,POINT (9.5064 47.1662)');
});

test('csv format: a value containing the delimiter or a quote is RFC4180-escaped, not corrupted', async () => {
  const schema = [{ name: 'note', type: 'string' }, { name: 'geometry', type: 'geometry' }];
  const batch = { rows: 1, columns: { note: ['has, a comma and "quotes"'] }, geometry: [null] };
  const { text } = await writeCsv([batch], { schema });
  const lines = text.trim().split('\r\n');
  assert.equal(lines[1], '"has, a comma and ""quotes""",');
});

test('csv format: { geometry: "drop" } omits the wkt column entirely', async () => {
  const schema = [{ name: 'name', type: 'string' }, { name: 'geometry', type: 'geometry' }];
  const batch = { rows: 1, columns: { name: ['x'] }, geometry: [wkbPoint(0, 0)] };
  const { text } = await writeCsv([batch], { schema, options: { geometry: 'drop' } });
  const lines = text.trim().split('\r\n');
  assert.equal(lines[0], 'name');
  assert.equal(lines[1], 'x');
});

test('csv format: duckdb reads the file back and the WKT parses to the right geometry', { skip: !HAS_DUCKDB && 'duckdb not installed' }, async () => {
  const schema = [{ name: 'name', type: 'string' }, { name: 'geometry', type: 'geometry' }];
  const batch = { rows: 1, columns: { name: ['Vaduz'] }, geometry: [wkbPoint(9.5215, 47.141)] };
  const { text } = await writeCsv([batch], { schema });
  const dir = mkdtempSync(join(tmpdir(), 'cng-csv-'));
  const path = join(dir, 'out.csv');
  writeFileSync(path, text);
  const out = execFileSync('duckdb', ['-csv', '-c', `INSTALL spatial; LOAD spatial; SELECT name, ST_AsText(ST_GeomFromText(wkt)) FROM read_csv('${path}');`]).toString().trim();
  assert.equal(out.split('\n')[1], 'Vaduz,POINT (9.5215 47.141)');
});

test('csv format: a projected CRS is refused -- the file carries no CRS, so its numbers read as lon/lat', async () => {
  // The guard `esrijson` has always carried, added here because
  // `extract-core` used to launder every declared CRS into 'OGC:CRS84' and
  // this writer therefore never saw a projected one. `download()` now gates
  // on `capabilities.crs` before any writer opens; this is what answers when
  // the plugin is driven directly.
  const format = createCsvFormat();
  for (const crs of ['EPSG:28992', 'UNKNOWN']) {
    await assert.rejects(
      format.open({
        writer: { write: async () => {}, close: async () => {} },
        schema: [{ name: 'geometry', type: 'geometry' }],
        geometryColumn: 'geometry',
        crs,
        options: {},
        attribution: [],
      }),
      (err) => {
        assert.equal(err.code, 'FORMAT_CAPABILITY');
        assert.match(err.message, new RegExp(crs));
        return true;
      },
    );
  }
});

test('csv format: every lon/lat spelling the capability list implies still opens', async () => {
  const format = createCsvFormat();
  for (const crs of ['OGC:CRS84', 'EPSG:4326', 'CRS84', '']) {
    const writer = await format.open({
      writer: { write: async () => {}, close: async () => {} },
      schema: [{ name: 'geometry', type: 'geometry' }],
      geometryColumn: 'geometry',
      crs,
      options: {},
      attribution: [],
    });
    await writer.abort();
  }
});

test('csv: a GeometryCollection and an empty geometry write parseable WKT', () => {
  // `isDecodedGeometry` matched only on `coordinates`, so a GeometryCollection
  // took the WKB path and died on `Offset is outside the bounds of the
  // DataView`; and an empty geometry formatted its missing coordinates as
  // `POINT (undefined undefined)`, which no WKT reader parses.
  assert.equal(
    geometryToWkt({ type: 'GeometryCollection', geometries: [
      { type: 'Point', coordinates: [1, 1] },
      { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
    ] }),
    'GEOMETRYCOLLECTION (POINT (1 1), LINESTRING (0 0, 1 1))',
  );
  assert.equal(geometryToWkt({ type: 'Point', coordinates: [] }), 'POINT EMPTY');
  assert.equal(geometryToWkt({ type: 'Polygon', coordinates: [] }), 'POLYGON EMPTY');
  assert.equal(geometryToWkt({ type: 'GeometryCollection', geometries: [] }), 'GEOMETRYCOLLECTION EMPTY');
  // A decoded collection is recognized as decoded, not coerced to bytes.
  assert.equal(isDecodedGeometry({ type: 'GeometryCollection', geometries: [] }), true);
  assert.equal(isDecodedGeometry(new Uint8Array([1, 2])), false);
});
