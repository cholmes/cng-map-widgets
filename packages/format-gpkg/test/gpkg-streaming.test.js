// Behavioral tests for the per-batch-insert restructure (bigger-downloads
// task 9): `writeBatch` must insert rows into the open sql.js database
// immediately, retaining no row data of its own, and `close()` must only
// patch the two metadata values (`gpkg_geometry_columns.geometry_type_name`,
// `gpkg_contents`' bbox) that are not knowable until every batch has been
// seen. `writer._db` is a test-only probe (not part of the FormatPlugin
// contract) exposing the live sql.js `Database` so these tests can inspect
// state between `writeBatch` calls, before `close()` runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initializedSqlJs } from './helpers/sqljs-setup.js';
import { createGpkgFormat } from '../src/gpkg-writer.js';
import { encodeRows, encodeBatch, newGpkgState, gpkgPlan } from '../src/gpkg-schema.js';
import { geojsonToWkb } from '../src/wkb.js';

function makeCtx(schema, options = {}) {
  let written;
  return {
    ctx: {
      writer: { write: async (buf) => { written = buf; }, close: async () => {} },
      schema,
      geometryColumn: 'geometry',
      crs: options.crs ?? 'EPSG:4326',
      options: { layerName: options.layerName ?? 'features' },
      attribution: [],
    },
    get written() { return written; },
  };
}

function pointBatch(ids) {
  return {
    rows: ids.length,
    columns: { id: ids },
    geometry: ids.map((_, i) => geojsonToWkb({ type: 'Point', coordinates: [i, i] })),
  };
}

function polygonBatch(count) {
  const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
  return {
    rows: count,
    columns: { id: Array.from({ length: count }, (_, i) => `p${i}`) },
    geometry: Array.from({ length: count }, () => geojsonToWkb({ type: 'Polygon', coordinates: [ring] })),
  };
}

function lineBatch(count) {
  return {
    rows: count,
    columns: { id: Array.from({ length: count }, (_, i) => `l${i}`) },
    geometry: Array.from({ length: count }, () => geojsonToWkb({ type: 'LineString', coordinates: [[0, 0], [1, 1]] })),
  };
}

async function openDbFromBytes(SQL, bytes) {
  return new SQL.Database(bytes);
}

/**
 * A batch whose geometry is read through getters, each of which calls
 * `onRead(i)` first. That is how a test can see how much of a batch had
 * been encoded at the moment a given row was reached -- the difference
 * between encoding lazily and collecting the whole batch up front.
 */
function observedPointBatch(ids, onRead) {
  const geometry = [];
  ids.forEach((_, i) => {
    Object.defineProperty(geometry, i, {
      enumerable: true,
      get() {
        onRead(i);
        return geojsonToWkb({ type: 'Point', coordinates: [i, i] });
      },
    });
  });
  return { rows: ids.length, columns: { id: ids }, geometry };
}

const schema = [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }];

test('rows are inserted during writeBatch, not held until close', async () => {
  const SQL = await initializedSqlJs;
  const format = createGpkgFormat(SQL);
  const { ctx } = makeCtx(schema);
  const writer = await format.open(ctx);

  await writer.writeBatch(pointBatch(['a']));
  await writer.writeBatch(pointBatch(['b']));

  // The two rows are already in the open database, before close() ever runs.
  const [{ values }] = writer._db.exec('SELECT COUNT(*) FROM features');
  assert.equal(values[0][0], 2);

  await writer.close();
});

test('geometry_type_name is corrected at close from the geometries seen', async () => {
  const SQL = await initializedSqlJs;

  // All polygons -> the GeoPackage-spec upper-case name, 'POLYGON'.
  {
    const format = createGpkgFormat(SQL);
    const session = makeCtx([{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }], { layerName: 'polys' });
    const writer = await format.open(session.ctx);
    await writer.writeBatch(polygonBatch(2));
    await writer.writeBatch(polygonBatch(1));
    await writer.close();
    const db = await openDbFromBytes(SQL, session.written);
    const [{ values }] = db.exec('SELECT geometry_type_name FROM gpkg_geometry_columns');
    assert.equal(values[0][0], 'POLYGON');
    db.close();
  }

  // Mixed polygon + line -> 'GEOMETRY'.
  {
    const format = createGpkgFormat(SQL);
    const session = makeCtx([{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }], { layerName: 'mixed' });
    const writer = await format.open(session.ctx);
    await writer.writeBatch(polygonBatch(1));
    await writer.writeBatch(lineBatch(1));
    await writer.close();
    const db = await openDbFromBytes(SQL, session.written);
    const [{ values }] = db.exec('SELECT geometry_type_name FROM gpkg_geometry_columns');
    assert.equal(values[0][0], 'GEOMETRY');
    db.close();
  }
});

test('gpkg_contents bounds are the union of all batches', async () => {
  const SQL = await initializedSqlJs;
  const format = createGpkgFormat(SQL);
  const session = makeCtx(schema, { layerName: 'pts' });
  const writer = await format.open(session.ctx);

  // open() must write null bounds; a close before any batch still has to
  // produce a valid (if degenerate) gpkg_contents row, but here we check
  // the batches' union once close() has run.
  await writer.writeBatch({ rows: 1, columns: { id: ['a'] }, geometry: [geojsonToWkb({ type: 'Point', coordinates: [-10, 5] })] });
  await writer.writeBatch({ rows: 1, columns: { id: ['b'] }, geometry: [geojsonToWkb({ type: 'Point', coordinates: [20, -3] })] });
  await writer.close();

  const db = await openDbFromBytes(SQL, session.written);
  const [{ values }] = db.exec('SELECT min_x, min_y, max_x, max_y FROM gpkg_contents');
  assert.deepEqual(values[0], [-10, -3, 20, 5]);
  db.close();
});

test('abort() after open() closes the database and leaves nothing behind', async () => {
  const SQL = await initializedSqlJs;
  const format = createGpkgFormat(SQL);
  const { ctx } = makeCtx(schema);
  const writer = await format.open(ctx);
  await writer.writeBatch(pointBatch(['a']));

  await writer.abort();

  // The underlying sql.js Database is closed; any further use throws.
  assert.throws(() => writer._db.exec('SELECT 1'));
});

// Whole-branch review item 9 (one-liners, format-gpkg abort guard): since
// bigger-downloads task 9, `db`/`insertStmt` exist from `open()` onward
// (not just inside `close()`), so a SECOND release call -- `abort()` after
// a successful `close()`, or `abort()` called twice -- would otherwise
// call sql.js's `free()`/`close()` on an already-freed statement/database.
// Both must be a no-op, not a throw.
test('abort() after a successful close() is a no-op, not a double-free', async () => {
  const SQL = await initializedSqlJs;
  const format = createGpkgFormat(SQL);
  const { ctx } = makeCtx(schema);
  const writer = await format.open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  await writer.close();

  await assert.doesNotReject(() => writer.abort());
});

test('abort() called twice is a no-op the second time', async () => {
  const SQL = await initializedSqlJs;
  const format = createGpkgFormat(SQL);
  const { ctx } = makeCtx(schema);
  const writer = await format.open(ctx);
  await writer.writeBatch(pointBatch(['a']));
  await writer.abort();

  await assert.doesNotReject(() => writer.abort());
});

// --- the fallback path must not buffer a batch of blobs ------------------
//
// `gpkg-schema.js` is shared by both writers so their output cannot drift
// apart, but it offers TWO shapes and only one of them belongs here.
// `encodeBatch` collects a whole batch's GeoPackage blobs into one flat
// array, which the OPFS path needs in order to cross `postMessage` as a
// single message; this path has to bind each row as it is encoded, because
// a batch is one row group and a row group of complex boundaries is
// hundreds of MB of geometry -- memory that `memoryFactor: 2.9` does not
// model, and the copy GitHub issue #3 step 1 had just removed.

test('encodeRows is lazy: it encodes and yields one row at a time', async () => {
  const plan = await gpkgPlan({ schema, geometryColumn: 'geometry', crs: 'EPSG:4326', options: {} });
  const state = newGpkgState();
  const it = encodeRows(pointBatch(['a', 'b', 'c', 'd']), plan, state);

  assert.equal(state.rows, 0, 'nothing is encoded before the first pull');
  assert.equal(it.next().done, false);
  assert.equal(state.rows, 1, 'one row encoded so far, not four');
  it.next();
  assert.equal(state.rows, 2);
  for (const _row of it) void _row; // drain
  assert.equal(state.rows, 4, 'and drained it has seen the whole batch');
});

test('encodeRows and encodeBatch accumulate identical state and identical values', async () => {
  const plan = await gpkgPlan({ schema, geometryColumn: 'geometry', crs: 'EPSG:4326', options: {} });
  const batch = pointBatch(['a', 'b', 'c']);

  const lazyState = newGpkgState();
  const lazyValues = [];
  for (const row of encodeRows(batch, plan, lazyState)) lazyValues.push(...row.map((v) => (v instanceof Uint8Array ? [...v] : v)));

  const flatState = newGpkgState();
  const { values } = encodeBatch(pointBatch(['a', 'b', 'c']), plan, flatState);
  const flatValues = values.map((v) => (v instanceof Uint8Array ? [...v] : v));

  assert.deepEqual(lazyValues, flatValues);
  assert.equal(lazyState.rows, flatState.rows);
  assert.deepEqual(lazyState.bbox, flatState.bbox);
  assert.deepEqual([...lazyState.geometryTypeCodes], [...flatState.geometryTypeCodes]);
});

test('the sql.js writer binds each row as it is encoded, holding no batch of blobs', async () => {
  const SQL = await initializedSqlJs;
  const { ctx } = makeCtx(schema);
  const writer = await createGpkgFormat(SQL).open(ctx);

  // Each geometry getter asks the live database how many rows are already
  // in it. Encoding lazily means row i is read with i rows already bound;
  // collecting the batch first would read every geometry with 0 rows in
  // the table. (The insert runs inside a transaction, but these reads
  // happen on the same connection, so they see it.)
  const rowsAtRead = [];
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const batch = observedPointBatch(ids, () => {
    rowsAtRead.push(writer._db.exec('SELECT count(*) FROM "features"')[0].values[0][0]);
  });

  await writer.writeBatch(batch);

  assert.equal(rowsAtRead.length, ids.length, 'each geometry was read exactly once');
  assert.deepEqual(rowsAtRead, [0, 1, 2, 3, 4, 5, 6, 7], `rows already bound when each geometry was reached: ${rowsAtRead}`);
  await writer.abort();
});

// --- one encoder, so the two writers cannot disagree --------------------
//
// The claim the shared module exists to make good on is "the two paths
// are interchangeable for a given input". The place that was weakest is
// the values the encoder passes through untouched: sql.js and sqlite-wasm
// do not accept the same things, so anything not normalized here turns
// into two different failures (or two different columns) from one input.

test('sqliteValue normalizes every awkward type the same way for both writers', async () => {
  const schema = [
    { name: 'txt', type: 'string' },
    { name: 'n', type: 'int64' },
    { name: 'big', type: 'int64' },
    { name: 'flag', type: 'boolean' },
    { name: 'when', type: 'timestamp' },
    { name: 'nested', type: 'string' },
    { name: 'list', type: 'string' },
    { name: 'missing', type: 'string' },
    { name: 'geometry', type: 'geometry' },
  ];
  const plan = await gpkgPlan({ schema, geometryColumn: 'geometry', crs: 'EPSG:4326', options: {} });
  const state = newGpkgState();
  const batch = {
    rows: 1,
    columns: {
      txt: ['hello'],
      n: [42n],
      big: [9007199254740993n], // 2^53 + 1: beyond double precision
      flag: [true],
      when: [new Date('2026-12-02T10:11:12.000Z')],
      nested: [{ a: 1, b: [2, 3] }],
      list: [[1, 2, 3]],
      missing: [undefined],
    },
    geometry: [geojsonToWkb({ type: 'Point', coordinates: [1, 2] })],
  };
  const [row] = [...encodeRows(batch, plan, state)];

  assert.equal(row[1], 'hello');
  assert.equal(row[2], 42, 'a bigint becomes a number');
  assert.equal(typeof row[3], 'number', 'even one that cannot be represented exactly');
  assert.equal(row[4], 1, 'true becomes 1');
  assert.equal(row[5], '2026-12-02T10:11:12.000Z', 'a Date becomes ISO 8601, which is GeoPackage DATETIME');
  assert.equal(row[6], '{"a":1,"b":[2,3]}', 'a struct becomes JSON text, not a bind error');
  assert.equal(row[7], '[1,2,3]', 'and so does a list');
  assert.equal(row[8], null, 'undefined becomes NULL');
});

test('a nested value round-trips through the sql.js writer as JSON text', async () => {
  // Before this, a struct column reached sql.js's binding layer and threw
  // "Wrong API use"; the OPFS path threw a different error from
  // sqlite-wasm. Now both write the same readable column.
  const SQL = await initializedSqlJs;
  const schema = [{ name: 'props', type: 'string' }, { name: 'geometry', type: 'geometry' }];
  const { ctx } = makeCtx(schema);
  const writer = await createGpkgFormat(SQL).open(ctx);
  await writer.writeBatch({
    rows: 2,
    columns: { props: [{ k: 'v' }, [1, 2]] },
    geometry: [geojsonToWkb({ type: 'Point', coordinates: [0, 0] }), geojsonToWkb({ type: 'Point', coordinates: [1, 1] })],
  });
  const { values } = writer._db.exec('SELECT "props" FROM "features" ORDER BY fid')[0];
  assert.deepEqual(values, [['{"k":"v"}'], ['[1,2]']]);
  await writer.abort();
});
