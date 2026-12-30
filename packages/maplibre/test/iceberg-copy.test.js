import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '@cngeo/extract-core';
import { COPY_MAX_ROWS } from '@cngeo/extract-core';
import { LayerManager } from '../src/layer-manager.js';
import { icebergRenderer, copyOptionsFrom, copyNote, VIEW_DEBOUNCE_MS } from '../src/renderers/iceberg.js';
import { copyStatusOf, icebergStatusOf } from '../src/iceberg-model.js';
import { setIcebergModules, setCopyEngineModules, clearIcebergModules } from '../src/iceberg-loader.js';
import { createFakeMap } from './helpers/fake-map.js';

// An `iceberg` layer with `source.copy`: the rows are read ONCE and held, and
// every later question -- a map move, a filter, a sort -- is answered from
// them. The copy ENGINE here is the real one (`@cngeo/extract-core`), because
// the claims being tested are about what it answers; only the table and the
// `CopySource` that reads it are stand-ins.
//
// The claim this file exists for is the zero-network one, and it is pinned by
// counting calls: `reads` (the fake `CopySource.read`) and `tableReads`
// (`table.features`, the read-per-view path) must both stay where they were
// across a move, a filter and a sort.

const URL_A = 'https://example.org/warehouse/dams/metadata/v4.metadata.json';
const SOURCE_ID = 'cng-layer-dams--data';

const SNAPSHOTS = [
  { id: '300', timestamp: '2026-03-01T00:00:00.000Z', operation: 'append', rows: 20000, files: 3, current: true, schemaId: 0, sequence: 3 },
  { id: '100', timestamp: '2026-01-01T00:00:00.000Z', operation: 'append', rows: 6666, files: 1, current: false, schemaId: 0, sequence: 1 },
];

const COLUMNS = [
  { name: 'id', type: 'string' },
  { name: 'score', type: 'double' },
];

const at = (x, y) => ({ type: 'Point', coordinates: [x, y] });

/**
 * Rows inside the default test view ([-10, 40, 10, 50]) and one well outside
 * it, so a local view filter has something to leave out.
 */
const INSIDE = [
  { row: { id: 'a', score: 3 }, geometry: at(0, 45) },
  { row: { id: 'b', score: 1 }, geometry: at(5, 44) },
  { row: { id: 'c', score: 2 }, geometry: at(-5, 46) },
];
const OUTSIDE = [{ row: { id: 'far', score: 9 }, geometry: at(170, -40) }];

const batchOf = (items) => ({ rows: items.map((i) => i.row), geometries: items.map((i) => i.geometry) });

/**
 * A stand-in for `@cngeo/stac`, with `icebergCopySource`. `options.batches`
 * is a list of batches the source hands over, one awaited `onBatch` each, so
 * a test can watch the map fill as the read runs.
 */
function fakeReader(options = {}) {
  const reads = [];
  const tableReads = [];
  const describes = [];
  let closed = 0;
  const table = {
    snapshots: SNAPSHOTS,
    currentSnapshotId: '300',
    formatVersion: 3,
    resolveSnapshotId: (id) => (id != null && SNAPSHOTS.some((s) => s.id === String(id)) ? String(id) : '300'),
    rowCount: () => (options.tableRowCount === undefined ? 20000 : options.tableRowCount),
    extent: async () => [-180, -90, 180, 90],
    schema: ({ snapshotId } = {}) => ({ schemaId: 0, fields: [...COLUMNS, { name: 'geometry', type: 'geometry', crs: 'OGC:CRS84' }], geometry: { name: 'geometry', crs: 'OGC:CRS84' }, snapshotId }),
    features: async (opts) => {
      tableReads.push(opts);
      return { type: 'FeatureCollection', features: [], complete: true, counts: { features: 0, rowsAvailable: 20000, filesPruned: 0, filesTotal: 1 }, read: { requests: 1, bytes: 1 } };
    },
    close: () => {
      closed += 1;
    },
  };
  const mod = {
    openIcebergTable: async () => table,
    openIcebergTableWith: async () => table,
    resolveIcebergInput: async () => ({ kind: 'table', url: URL_A, tables: [] }),
    icebergCopySource: (forTable, opts) => {
      const n = reads.length;
      reads.push(opts);
      return {
        id: 'iceberg',
        describe: async () => {
          describes.push(opts);
          return { columns: COLUMNS, geometryColumn: 'geometry', crs: 'OGC:CRS84', totalRows: 20000, totalRowsExact: true };
        },
        read: async (request) => {
          const batches = (options.batches ?? (() => [batchOf([...INSIDE, ...OUTSIDE])]))(opts, n);
          for (const batch of batches) {
            const more = await request.onBatch(batch);
            options.onProgress?.();
            if (!more) return { complete: false, rowLimited: true, totalRows: 20000, totalRowsExact: true };
          }
          return { complete: options.complete !== false, totalRows: 20000, totalRowsExact: true, ...(options.result ?? {}) };
        },
      };
    },
  };
  if (!options.withoutCopySource) setIcebergModules(mod);
  else setIcebergModules({ openIcebergTable: mod.openIcebergTable, openIcebergTableWith: mod.openIcebergTableWith, resolveIcebergInput: mod.resolveIcebergInput });
  setCopyEngineModules(engine);
  return { table, reads, tableReads, describes, closed: () => closed };
}

const manager = (map) => new LayerManager(map, { renderers: { iceberg: icebergRenderer } });

const spec = (source = {}) => ({
  spec: 'cng-layer/1.0',
  id: 'dams',
  title: 'Dams',
  kind: 'iceberg',
  source: { url: URL_A, copy: true, ...source },
  attribution: [],
});

function mapWithBounds(box = [-10, 40, 10, 50]) {
  const map = createFakeMap();
  map.getBounds = () => ({ getWest: () => box[0], getSouth: () => box[1], getEast: () => box[2], getNorth: () => box[3] });
  map.lookAt = (next) => {
    map.getBounds = () => ({ getWest: () => next[0], getSouth: () => next[1], getEast: () => next[2], getNorth: () => next[3] });
  };
  return map;
}

const drawnIds = (map) => (map.getSource(SOURCE_ID)?.data.features ?? []).map((f) => f.properties.id);
const settle = (ms = VIEW_DEBOUNCE_MS + 120) => new Promise((resolve) => setTimeout(resolve, ms));

/** An `Area` the copy engine will accept. */
const area = (bbox, extra = {}) => ({ type: 'Area', name: 'test', crs: 'EPSG:4326', bbox, bboxes: [bbox], ...extra });

afterEach(() => {
  clearIcebergModules();
});

// --- opting in -------------------------------------------------------------

test('the first fill is sized to the table: the whole of a small one, the view of a big one', async () => {
  // Copying the whole of a 58-million-row table would spend both rails on an
  // arbitrary first slice and hand back a sample of unknown position. The
  // same read bounded by the view prunes files and row groups and comes back
  // a subset whose edge the reader can see.
  const small = fakeReader();
  const map = mapWithBounds([-5, 45, 5, 48]);
  const stack = manager(map);
  await stack.add(spec({ copy: { maxRows: 50000 }, rowCount: 20000 }));
  assert.equal(small.reads.length, 1);
  let state = stack.handle('dams').state;
  assert.equal(state.definition.area, null, 'it fits: no box, and every view is then free');
  assert.equal(state.copy.scope, 'entire');

  clearIcebergModules();
  const big = fakeReader();
  const map2 = mapWithBounds([-5, 45, 5, 48]);
  const stack2 = manager(map2);
  await stack2.add({ ...spec({ copy: { maxRows: 1000 }, rowCount: 58352900 }), id: 'fires' });
  state = stack2.handle('fires').state;
  assert.ok(state.definition.area, 'it does not fit: the copy is of the view');
  assert.deepEqual(state.definition.area.bbox, [-5, 45, 5, 48]);
  assert.equal(state.copy.scope, 'subset', 'an edge the reader can see, not a sample');
  assert.deepEqual(big.reads[0] ? Object.keys(big.reads[0]).includes('snapshotId') : false, true);
});

// `copy: true` is the common case, and `copyOptionsFrom(true)` is `{}` -- so
// reading the rail as "no rail" turned the rule above OFF for exactly the
// spec a panel writes: a 58-million-row table was copied whole.
test('`copy: true` is bounded by the engine\'s own row rail, not by nothing', async () => {
  const reader = fakeReader();
  const map = mapWithBounds([-5, 45, 5, 48]);
  const m = manager(map);
  await m.add(spec({ copy: true, rowCount: engine.COPY_MAX_ROWS + 1 }));

  const state = m.handle('dams').state;
  assert.ok(state.definition.area, 'over the engine rail: the copy is of the view');
  assert.deepEqual(state.definition.area.bbox, [-5, 45, 5, 48]);
  assert.equal(reader.reads.length, 1);

  // And a table UNDER that rail is still taken whole.
  clearIcebergModules();
  fakeReader();
  const m2 = manager(mapWithBounds([-5, 45, 5, 48]));
  await m2.add({ ...spec({ copy: true, rowCount: 20000 }), id: 'small' });
  assert.equal(m2.handle('small').state.definition.area, null);
});

test("the spec's own rowCount decides the first fill when the table publishes none", async () => {
  // `source.rowCount` is what the JSDoc names as the input, but the sizing
  // read it off `readOptionsFrom()`'s result, which has no such field -- so a
  // count a publisher had declared was ignored whenever the snapshot summary
  // carried none, and the table was assumed big.
  fakeReader({ tableRowCount: null });
  const stack = manager(mapWithBounds([-5, 45, 5, 48]));
  await stack.add(spec({ copy: { maxRows: 50000 }, rowCount: 20000 }));
  const state = stack.handle('dams').state;
  assert.equal(state.definition.area, null, "the spec said 20,000, which fits the 50,000 rail");
  assert.equal(state.copy.scope, 'entire');
});

test('a table that states no row count is assumed big, and the view bounds the copy', async () => {
  fakeReader();
  const map = mapWithBounds([10, 50, 20, 55]);
  const stack = manager(map);
  // No `rowCount` on the spec, and the fake table reports 20,000 from its
  // summary -- so a rail below that must still bound the first fill.
  await stack.add(spec({ copy: { maxRows: 100 } }));
  const state = stack.handle('dams').state;
  assert.deepEqual(state.definition.area.bbox, [10, 50, 20, 55]);
});

test('the facts about the READ land on `state.result`, as they do without a copy', async () => {
  // A copy is still a read of a table. What that read pruned and what it cost
  // is not re-derivable from the rows it produced, and a panel should not have
  // to ask which path a layer took to show "1 of 4 files skipped".
  const facts = { counts: { features: 3, filesPruned: 3, filesTotal: 4, rowGroupsRead: 5, rowGroupsTotal: 91 }, crs: 'OGC:CRS84', reprojectedFrom: 'EPSG:3566', read: { requests: 7, bytes: 1234 } };
  fakeReader({ result: { table: facts } });
  const map = mapWithBounds();
  const stack = manager(map);
  await stack.add(spec());

  const state = stack.handle('dams').state;
  assert.deepEqual(state.result, facts, 'verbatim, not a second rendering of it');
  assert.equal(state.result.counts.filesPruned, 3);
  assert.equal(state.result.reprojectedFrom, 'EPSG:3566', 'a reprojection the copy itself cannot report');
  // And the copy's own honesty surface is still separate from it.
  assert.equal(state.copy.scope, 'entire');
  // The copy holds every row; the view draws the ones in sight. Two numbers,
  // both exact, and not the same number.
  assert.ok(state.view.count < state.copy.rows, 'the view is a question asked of the copy');
});


test('copyOptionsFrom: absent or false is the read-per-view path, `true` is the engine defaults', () => {
  assert.equal(copyOptionsFrom({}), null);
  assert.equal(copyOptionsFrom({ copy: false }), null);
  assert.equal(copyOptionsFrom({ copy: 'yes' }), null);
  assert.deepEqual(copyOptionsFrom({ copy: true }), {});
});

test('copyOptionsFrom keeps only positive, finite rails', () => {
  assert.deepEqual(copyOptionsFrom({ copy: { budget: 1024, maxRows: 500.9 } }), { budget: 1024, maxRows: 500 });
  assert.deepEqual(copyOptionsFrom({ copy: { budget: 0, maxRows: -1 } }), {});
  assert.deepEqual(copyOptionsFrom({ copy: { budget: Infinity, maxRows: NaN } }), {});
});

// A layer with no `copy` must behave exactly as it did: that is what keeps
// the read-per-view tests in iceberg-renderer.test.js meaningful.
test('without `copy` the layer reads the table per view and holds nothing', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add({ ...spec(), source: { url: URL_A } });
  assert.equal(reader.tableReads.length, 1, 'the ordinary read happened');
  assert.equal(reader.reads.length, 0, 'no copy was taken');
  assert.equal(m.handle('dams').state.copy, null);
  assert.equal(m.handle('dams').state.copying, false);
});

// --- the first fill --------------------------------------------------------

test('add() fills the copy once and draws it, with no read-per-view read at all', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  const entry = await m.add(spec());

  assert.equal(entry.status, 'ready');
  assert.equal(reader.reads.length, 1, 'one fill');
  assert.equal(reader.tableReads.length, 0, '`features()` is not how a copy is read');
  // The view narrows what is DRAWN, not what was read: all four rows are
  // held, and the one in the Pacific is not drawn.
  assert.deepEqual(drawnIds(map).sort(), ['a', 'b', 'c']);

  const session = m.handle('dams');
  assert.equal(session.state.copy.rows, 4, 'every row read is held');
  assert.equal(session.state.copy.scope, 'entire');
  assert.equal(session.state.copy.complete, true);
  assert.equal(session.state.view.count, 3, 'and the count of what is drawn is exact');
  assert.deepEqual(session.state.view.bounds, [-5, 44, 5, 46]);
  assert.equal(session.state.coverage, 'inside');
});

test('the fill is told the snapshot, the fields and the byte budget the spec named', async () => {
  const reader = fakeReader();
  await manager(mapWithBounds()).add(spec({ fields: ['id'], maxBytes: 4096, snapshotId: '100' }));
  const [opts] = reader.reads;
  assert.equal(opts.snapshotId, '100');
  assert.deepEqual(opts.fields, ['id']);
  assert.equal(opts.maxBytes, 4096);
});

// `fields: []` is not "no preference" to the copy source -- it is a projection
// of nothing, and a copy with no attribute columns is one every local filter
// and sort finds empty. A spec that names no fields must omit the key.
test('a spec that names no fields asks for no projection at all, not an empty one', async () => {
  const reader = fakeReader();
  await manager(mapWithBounds()).add(spec());
  assert.ok(!('fields' in reader.reads[0]), `fields was ${JSON.stringify(reader.reads[0].fields)}`);
});

// A table of 15 MB rows takes seconds a file; a map that shows nothing until
// the last one looks broken. The copy path has to keep the streaming draw the
// read-per-view path has.
test('batches are drawn as they arrive, so the map fills as the read runs', async () => {
  /** What was on the map at each progress tick, i.e. after each batch. */
  const seen = [];
  const reader = fakeReader({
    batches: () => [batchOf([INSIDE[0]]), batchOf([INSIDE[1]]), batchOf([INSIDE[2]])],
    onProgress: () => seen.push(drawnIds(map).length),
  });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());

  assert.equal(reader.reads.length, 1);
  assert.deepEqual(seen, [1, 2, 3], 'the map grew one batch at a time, not once at the end');
  assert.deepEqual(drawnIds(map).sort(), ['a', 'b', 'c']);
});

test('a fill that cannot load the copy source fails the layer with a reader code', async () => {
  fakeReader({ withoutCopySource: true });
  const m = manager(mapWithBounds());
  await assert.rejects(m.add(spec()), (err) => err.code === 'ICEBERG_READER_UNAVAILABLE' && /icebergCopySource/.test(err.message));
  assert.equal(m.get('dams').status, 'error');
});

// --- the whole point: a move costs nothing --------------------------------

test('a map move re-filters the copy and redraws, with NO further read of any kind', async () => {
  const reader = fakeReader();
  const map = mapWithBounds([-10, 40, 10, 50]);
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');
  assert.deepEqual(drawnIds(map).sort(), ['a', 'b', 'c']);

  // Pan to a box that holds exactly one of the held rows.
  map.lookAt([4, 43, 6, 45]);
  map.fire('moveend');

  assert.deepEqual(drawnIds(map), ['b'], 'redrawn from memory, synchronously');
  assert.equal(session.state.view.count, 1);
  assert.equal(reader.reads.length, 1, 'the copy was NOT filled again');
  assert.equal(reader.tableReads.length, 0, 'and the table was not read either');

  // And again, across the debounce the read-per-view path would have used.
  map.lookAt([160, -50, 180, -30]);
  map.fire('moveend');
  await settle();

  assert.deepEqual(drawnIds(map), ['far']);
  assert.equal(reader.reads.length, 1);
  assert.equal(reader.tableReads.length, 0);
});

test('a flurry of moveends on a copy-backed layer is still no network', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  for (let i = 0; i < 20; i++) map.fire('moveend');
  await settle();
  assert.equal(reader.reads.length, 1);
  assert.equal(reader.tableReads.length, 0);
});

test('setFollowView(false) shows everything held, without reading anything again', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');

  await session.setFollowView(false);

  assert.deepEqual(drawnIds(map).sort(), ['a', 'b', 'c', 'far'], 'the row outside the view is drawn now');
  assert.equal(session.state.view.count, 4);
  assert.equal(reader.reads.length, 1);
  // It keeps listening: coverage is about where the map is looking whether or
  // not the view is filtering.
  assert.equal(map.listenerCount('moveend'), 1);
});

// Every row held is drawn wherever the map is, so a pan cannot change which
// features are on the map: re-querying the copy and handing MapLibre an
// identical FeatureCollection -- over every row, on every moveend -- bought a
// reader nothing but the coverage string, which is one cheap test.
test('a pan with followView false redraws nothing: only the coverage is recomputed', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');
  await session.setFollowView(false);

  const source = map.getSource(SOURCE_ID);
  let draws = 0;
  source.setData = (data) => {
    source.data = data;
    draws += 1;
  };
  const before = drawnIds(map).sort();

  map.lookAt([4, 43, 6, 45]);
  map.fire('moveend');
  map.lookAt([-5, 44, 5, 46]);
  map.fire('moveend');
  await settle();

  assert.equal(draws, 0, 'the same features cannot need redrawing');
  assert.deepEqual(drawnIds(map).sort(), before);
  assert.equal(session.state.view.count, 4, 'still everything held');
  assert.equal(reader.reads.length, 1);
  assert.equal(reader.tableReads.length, 0);
});

// --- local filter and sort -------------------------------------------------

test('setConditions filters the copy locally, exactly, and reads nothing', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');

  session.setConditions([{ column: 'score', kind: 'number', op: 'gte', value: '2' }]);

  assert.deepEqual(drawnIds(map).sort(), ['a', 'c']);
  assert.equal(session.state.view.count, 2, 'exact: the copy is the denominator');
  assert.deepEqual(session.state.conditions, [{ column: 'score', kind: 'number', op: 'gte', value: '2' }]);
  assert.equal(reader.reads.length, 1);
  assert.equal(reader.tableReads.length, 0);

  session.setConditions([]);
  assert.deepEqual(drawnIds(map).sort(), ['a', 'b', 'c']);
  assert.equal(reader.reads.length, 1);
});

// A condition naming a column the copy does not hold matches NOTHING, and the
// name is on the state so a panel can say why the map went empty.
test('a condition on a column the copy does not hold draws nothing and names the column', async () => {
  fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');

  session.setConditions([{ column: 'nope', kind: 'number', op: 'eq', value: '1' }]);

  assert.deepEqual(drawnIds(map), []);
  assert.equal(session.state.view.count, 0);
  assert.deepEqual(session.state.missingColumns, ['nope']);
});

test('setSort reorders what is drawn, locally', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');

  session.setSort({ column: 'score', direction: 'asc' });
  assert.deepEqual(drawnIds(map), ['b', 'c', 'a']);
  session.setSort({ column: 'score', direction: 'desc' });
  assert.deepEqual(drawnIds(map), ['a', 'c', 'b']);
  session.setSort(null);
  assert.deepEqual(drawnIds(map), ['a', 'b', 'c'], 'read order again');
  assert.equal(reader.reads.length, 1);
  assert.equal(reader.tableReads.length, 0);
});

test('setConditions on a layer with no copy is refused, not recorded', async () => {
  fakeReader();
  const m = manager(mapWithBounds());
  await m.add({ ...spec(), source: { url: URL_A } });
  assert.throws(() => m.handle('dams').setConditions([{ column: 'score', kind: 'number', op: 'gte', value: '2' }]), (err) => err.code === 'COPY_INVALID' && err.retryable === false);
  assert.throws(() => m.handle('dams').updateCopy({}), (err) => err.code === 'COPY_INVALID');
  // Same rule, same reason: a sort recorded on a layer with no copy was shown
  // by the panel and applied to nothing.
  assert.throws(() => m.handle('dams').setSort({ column: 'score', direction: 'desc' }), (err) => err.code === 'COPY_INVALID' && err.retryable === false);
  assert.equal(m.handle('dams').state.sort, null);
});

// --- refilling -------------------------------------------------------------

test('updateCopy is the one network action after the first fill, and drops the old rows', async () => {
  const reader = fakeReader({
    batches: (opts, n) => [batchOf(n === 0 ? [...INSIDE, ...OUTSIDE] : [INSIDE[0]])],
  });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');
  assert.equal(session.state.copy.rows, 4);

  await session.updateCopy({ area: area([-1, 44, 1, 46]) });

  assert.equal(reader.reads.length, 2, 'one more read, and only one');
  assert.equal(session.state.copy.rows, 1, 'the old rows are gone, not mixed in');
  assert.deepEqual(drawnIds(map), ['a']);
  assert.equal(session.state.copy.scope, 'subset', 'bounded by an area now');
  assert.deepEqual(session.state.definition.area.bbox, [-1, 44, 1, 46]);
});

test('setSnapshot refills: another snapshot is another table, so its rows replace the copy', async () => {
  const reader = fakeReader({
    batches: (opts) => [batchOf(opts.snapshotId === '100' ? [INSIDE[2]] : [...INSIDE, ...OUTSIDE])],
  });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());

  await m.handle('dams').setSnapshot('100');

  assert.equal(reader.reads.length, 2);
  assert.equal(reader.reads[1].snapshotId, '100');
  assert.equal(m.handle('dams').state.copy.rows, 1);
  assert.deepEqual(drawnIds(map), ['c']);
});

test('a basemap change redraws the copy without reading it again', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());

  map.simulateSetStyle();
  await m.settled();

  assert.equal(reader.reads.length, 1);
  assert.deepEqual(drawnIds(map).sort(), ['a', 'b', 'c']);
});

// --- the honesty rails -----------------------------------------------------

// `coversBbox` never says INSIDE for an incomplete copy, however the geometry
// works out -- which is what stops a reader being told "this is everything".
test('a copy the rails cut short reports PARTIAL coverage and calls itself a sample', async () => {
  fakeReader({ complete: false, result: { reason: 'the first 4 rows, stopped at the row limit', rowLimited: true } });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');

  assert.equal(session.state.copy.complete, false);
  assert.equal(session.state.copy.scope, 'sample');
  assert.equal(session.state.coverage, 'partial', 'never "inside": the copy cannot promise it');
  assert.match(m.get('dams').note, /a sample, not the whole table/);
});

test('a view that has left an area-bounded copy reads as OUTSIDE, and says so', async () => {
  fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');
  await session.updateCopy({ area: area([-10, 40, 10, 50]) });
  assert.equal(session.state.coverage, 'inside');

  map.lookAt([160, -50, 170, -40]);
  map.fire('moveend');

  assert.equal(session.state.coverage, 'outside');
  assert.match(m.get('dams').note, /outside/);
});

// --- the sentences ---------------------------------------------------------

test('copyNote states the scope, not just the count', () => {
  const base = { complete: true, scope: 'entire', rows: 20000, totalRows: 20000, totalRowsExact: true, reason: null };
  assert.match(copyNote(base, { count: 18, bounds: null }, 'inside'), /The whole table: 20,000 rows/);
  assert.match(copyNote({ ...base, scope: 'subset' }, { count: 18, bounds: null }, 'inside'), /Every row the filter selects: 20,000/);
  const sample = { ...base, complete: false, scope: 'sample', rows: 5000, reason: 'the first 5,000 rows, stopped at the row limit' };
  assert.match(copyNote(sample, { count: 18, bounds: null }, 'partial'), /a sample, not the whole table/);
  assert.match(copyNote(sample, { count: 0, bounds: null }, 'outside'), /outside the 5,000 rows that were read/);
  assert.equal(copyNote(null), null);
  // `partial` is the half-truth worth saying out loud, and the model's own
  // sentence has always said it: the note said nothing, so the layer panel and
  // the Iceberg panel disagreed about the same layer.
  assert.match(copyNote({ ...base, scope: 'subset' }, { count: 18, bounds: null }, 'partial'), /reaches past what was read/);
  assert.doesNotMatch(copyNote({ ...base, scope: 'subset' }, { count: 18, bounds: null }, 'inside'), /reaches past/);
});

test('copyStatusOf distinguishes the whole table, an area and a sample', () => {
  const view = { count: 18, bounds: null };
  const entire = copyStatusOf({ title: 'Dams', copy: { complete: true, scope: 'entire', rows: 20000, totalRows: 20000, totalRowsExact: true }, view, coverage: 'inside' });
  assert.match(entire, /The whole table: 20,000 rows held, 18 drawn\./);

  // A subset names what actually narrowed it. An area-bounded copy says so;
  // a copy narrowed by conditions ALONE is a subset too (a complete read of
  // every row a filter selects), and calling that one "this area" would name
  // a boundary it does not have.
  const area = { bbox: [-10, 40, 10, 50], bboxes: [[-10, 40, 10, 50]] };
  const subset = copyStatusOf({ title: 'Dams', definition: { area, conditions: [] }, copy: { complete: true, scope: 'subset', rows: 1200, totalRows: 20000, totalRowsExact: true }, view, coverage: 'inside' });
  assert.match(subset, /This area: 1,200 rows held, all of them/);

  const filtered = copyStatusOf({ title: 'Dams', definition: { area: null, conditions: [{ id: 1 }] }, copy: { complete: true, scope: 'subset', rows: 1200, totalRows: 20000, totalRowsExact: true }, view, coverage: 'inside' });
  assert.match(filtered, /The rows the filter selects: 1,200 rows held, all of them/);

  const both = copyStatusOf({ title: 'Dams', definition: { area, conditions: [{ id: 1 }] }, copy: { complete: true, scope: 'subset', rows: 1200, totalRows: 20000, totalRowsExact: true }, view, coverage: 'inside' });
  assert.match(both, /This area, filtered: 1,200 rows held/);

  const sample = copyStatusOf({ title: 'Dams', copy: { complete: false, scope: 'sample', rows: 5000, totalRows: 519723, totalRowsExact: true }, view, coverage: 'partial' });
  assert.match(sample, /The first 5,000 rows — a sample of 519,723, not the whole table/);
  assert.match(sample, /reaches past what was read/);

  assert.equal(copyStatusOf({ title: 'Dams', copy: null }), null);
});

// An exact count from the copy and a modelled count from the table are not the
// same kind of number, and the sentence must not let the second pass for the
// first.
test('an inexact table total is spelt "about"; the drawn count never is', () => {
  const sample = copyStatusOf({
    title: 'Dams',
    copy: { complete: false, scope: 'sample', rows: 5000, totalRows: 519723, totalRowsExact: false },
    view: { count: 18, bounds: null },
    coverage: 'partial',
  });
  assert.match(sample, /a sample of about 519,723/);
  assert.match(sample, /5,000 rows/);
  assert.doesNotMatch(sample, /about 18/);
});

test('icebergStatusOf shows the copy sentence for a copy-backed layer, and a fill is reported in rows and bytes', () => {
  const layer = { id: 'dams', title: 'Dams', status: 'ready', copy: { complete: true, scope: 'entire', rows: 20000, totalRows: 20000, totalRowsExact: true }, view: { count: 18 }, coverage: 'inside' };
  const state = { status: 'idle', tables: [], skipped: [], layers: [layer], activeId: 'dams' };
  assert.match(icebergStatusOf(state), /The whole table: 20,000 rows held/);

  const filling = { ...layer, status: 'loading', progress: { features: 1200, rows: 1200, bytes: 3 * 1024 * 1024 } };
  assert.match(icebergStatusOf({ ...state, layers: [filling] }), /Copying Dams… 1,200 rows, 3\.0 MB so far/);
});
