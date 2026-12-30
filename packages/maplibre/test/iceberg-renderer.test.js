import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LayerManager } from '../src/layer-manager.js';
import {
  icebergRenderer,
  provideIcebergTable,
  providedIcebergTable,
  viewBbox,
  readOptionsFrom,
  sampleNote,
  DEFAULT_MAX_FEATURES,
  VIEW_DEBOUNCE_MS,
} from '../src/renderers/iceberg.js';
import { setIcebergModules, clearIcebergModules } from '../src/iceberg-loader.js';
import { createFakeMap } from './helpers/fake-map.js';

// The `iceberg` renderer, driven through a real LayerManager over the fake
// map, with `@cngeo/stac` stubbed: no icebird, no network, no Parquet. What a
// real table does is @cngeo/stac's business and is measured against live
// tables there; what is pinned here is the renderer's contract with the
// manager and with a control -- when a read happens, what reaches the map,
// and which failures take the layer down.

const URL_A = 'https://example.org/warehouse/dams/metadata/v4.metadata.json';
const SOURCE_ID = 'cng-layer-dams--data';

const SNAPSHOTS = [
  { id: '300', timestamp: '2026-03-01T00:00:00.000Z', operation: 'append', rows: 20000, files: 3, current: true, schemaId: 0, sequence: 3 },
  { id: '200', timestamp: '2026-02-01T00:00:00.000Z', operation: 'append', rows: 13333, files: 2, current: false, schemaId: 0, sequence: 2 },
  { id: '100', timestamp: '2026-01-01T00:00:00.000Z', operation: 'append', rows: 6666, files: 1, current: false, schemaId: 0, sequence: 1 },
];

const point = (x, y) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [x, y] }, properties: {} });

/** A `features()` result of the shape @cngeo/stac returns. */
function result(features, extra = {}) {
  return {
    type: 'FeatureCollection',
    features,
    complete: true,
    truncated: false,
    reason: null,
    limit: DEFAULT_MAX_FEATURES,
    counts: { features: features.length, rowsScanned: features.length, rowsAvailable: 20000, filesRead: 1, filesSelected: 3, filesTotal: 3, filesPruned: 0, outsideBbox: 0, droppedFeatures: 0 },
    snapshotId: '300',
    geometryColumn: 'geometry',
    crs: 'OGC:CRS84',
    reprojectedFrom: null,
    missingFields: [],
    hasDeletes: false,
    read: { requests: 1, bytes: 1234 },
    ...extra,
  };
}

/**
 * A stand-in for `@cngeo/stac`'s Iceberg half. `reads` records every
 * `features()` call's options, so a test can say what was asked for and
 * whether a read happened at all.
 */
function fakeReader(options = {}) {
  const reads = [];
  const opened = [];
  let closed = 0;
  const table = {
    snapshots: SNAPSHOTS,
    currentSnapshotId: '300',
    formatVersion: 3,
    resolveSnapshotId: (id) => (id != null && SNAPSHOTS.some((s) => s.id === String(id)) ? String(id) : '300'),
    rowCount: () => 20000,
    schema: ({ snapshotId } = {}) => ({ schemaId: 0, fields: [{ name: 'geometry', type: 'geometry', crs: 'OGC:CRS84' }], geometry: { name: 'geometry', crs: 'OGC:CRS84' }, geometryColumns: ['geometry'], snapshotId }),
    features: async (opts) => {
      reads.push(opts);
      return (options.features ?? (() => result([point(0, 0)])))(opts, reads.length);
    },
    close: () => {
      closed += 1;
    },
  };
  const mod = {
    openIcebergTable: async (url, opts) => {
      opened.push([url, opts]);
      if (options.openFails) throw options.openFails;
      return table;
    },
    openIcebergTableWith: async () => table,
    resolveIcebergInput: async () => ({ kind: 'table', url: URL_A, tables: [] }),
  };
  setIcebergModules(mod);
  return { table, reads, opened, closed: () => closed };
}

const manager = (map) => new LayerManager(map, { renderers: { iceberg: icebergRenderer } });

const spec = (extra = {}) => ({
  spec: 'cng-layer/1.0',
  id: 'dams',
  title: 'Dams',
  kind: 'iceberg',
  source: { url: URL_A, ...(extra.source ?? {}) },
  attribution: [],
  ...extra,
});

/** The fake map plus the `getBounds` a real map has; the helper models only the style. */
function mapWithBounds(box = [-10, 40, 10, 50]) {
  const map = createFakeMap();
  map.getBounds = () => ({ getWest: () => box[0], getSouth: () => box[1], getEast: () => box[2], getNorth: () => box[3] });
  return map;
}

const settle = (ms = VIEW_DEBOUNCE_MS + 120) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for something the renderer does on its own, rather than guessing at microtask ticks. */
async function until(condition, label = 'condition', ms = 2000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

afterEach(() => {
  clearIcebergModules();
});

// --- the pure helpers ------------------------------------------------------

test('viewBbox reads the map bounds as [w, s, e, n]', () => {
  assert.deepEqual(viewBbox(mapWithBounds([-10, 40, 10, 50])), [-10, 40, 10, 50]);
});

// A box wider than the world, or one that wraps the antimeridian (west >
// east), is no narrowing at all -- and taken literally it would prune every
// data file and draw nothing.
test('a world-wrapping or antimeridian view widens to the whole world rather than pruning everything', () => {
  assert.deepEqual(viewBbox(mapWithBounds([-200, -80, 200, 80])), [-180, -80, 180, 80]);
  assert.deepEqual(viewBbox(mapWithBounds([170, -20, -170, 20])), [-180, -20, 180, 20]);
});

// MapLibre keeps panning past 180 in ORDERED, out-of-range coordinates --
// west 170, east 190 for a view straddling the antimeridian -- which passes
// both guards above and used to be CLAMPED to [170, 180]: half the view
// dropped, its features never read, and the read still reporting `complete`.
test('bounds that run past 180 are wrapped, not clipped to it', () => {
  assert.deepEqual(viewBbox(mapWithBounds([170, -20, 190, 20])), [-180, -20, 180, 20], 'it crosses the antimeridian: no narrowing');
  assert.deepEqual(viewBbox(mapWithBounds([190, 10, 200, 20])), [-170, 10, -160, 20], 'a wholly wrapped view is the same box in range');
  assert.deepEqual(viewBbox(mapWithBounds([-200, 10, -190, 20])), [160, 10, 170, 20]);
});

test('a map that cannot say where it is looking gives no bbox, not a broken one', () => {
  assert.equal(viewBbox(createFakeMap()), null);
  assert.equal(viewBbox({ getBounds: () => ({ getWest: () => NaN, getSouth: () => 0, getEast: () => 1, getNorth: () => 2 }) }), null);
});

test('readOptionsFrom defaults the limit and keeps only field names', () => {
  assert.deepEqual(readOptionsFrom({}), { limit: DEFAULT_MAX_FEATURES, fields: [], geometryColumn: undefined });
  const read = readOptionsFrom({ maxFeatures: 250.7, fields: ['id', 7, null, 'name'], geometryColumn: 'geom' });
  assert.equal(read.limit, 250);
  assert.deepEqual(read.fields, ['id', 'name']);
  assert.equal(read.geometryColumn, 'geom');
});

test('sampleNote says nothing when the whole table was drawn', () => {
  assert.equal(sampleNote(result([point(0, 0)])), null);
  assert.equal(sampleNote(null), null);
});

test('sampleNote calls a truncated read a sample, and names the row total', () => {
  const note = sampleNote(result([point(0, 0)], { complete: false, truncated: true, counts: { ...result([]).counts, features: 5000, rowsAvailable: 519723 } }));
  assert.match(note, /first 5,000 features/);
  assert.match(note, /519,723 rows/);
  assert.match(note, /a sample, not the whole table/);
});

test('sampleNote reports pruned files on a read that WAS complete', () => {
  const note = sampleNote(result([point(0, 0)], { counts: { ...result([]).counts, features: 18, filesPruned: 7, filesTotal: 8 } }));
  assert.match(note, /7 of 8 data files skipped/);
});

// --- adding ----------------------------------------------------------------

test('add() draws the features the reader returned as a geojson source, and the layer is ready', async () => {
  const reader = fakeReader({ features: () => result([point(1, 2), point(3, 4)]) });
  const map = mapWithBounds();
  const m = manager(map);
  const entry = await m.add(spec());

  assert.equal(entry.status, 'ready');
  assert.equal(map.getSource(SOURCE_ID).type, 'geojson');
  assert.deepEqual(map.getSource(SOURCE_ID).data.features.map((f) => f.geometry.coordinates), [[1, 2], [3, 4]]);
  assert.deepEqual(map.ours(), ['cng-layer-dams--fill', 'cng-layer-dams--line', 'cng-layer-dams--circle']);
  assert.deepEqual(m.list().map((e) => [e.id, e.status]), [['dams', 'ready']]);
  assert.equal(reader.opened.length, 1);
  assert.equal(reader.opened[0][0], URL_A);
});

test('the first read is told the view, the limit and the fields the spec asked for', async () => {
  const reader = fakeReader();
  await manager(mapWithBounds([-10, 40, 10, 50])).add(spec({ source: { url: URL_A, maxFeatures: 100, fields: ['id'], snapshotId: '200' } }));
  assert.equal(reader.reads.length, 1);
  const [read] = reader.reads;
  assert.deepEqual(read.bbox, [-10, 40, 10, 50]);
  assert.equal(read.limit, 100);
  assert.deepEqual(read.fields, ['id']);
  assert.equal(read.snapshotId, '200');
  assert.ok(read.signal, 'a read is always cancellable');
});

test('followView: false reads with no bbox and listens for no movement', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  await manager(map).add(spec({ source: { url: URL_A, followView: false } }));
  assert.equal(reader.reads[0].bbox, undefined);
  assert.equal(map.listenerCount('moveend'), 0);
});

test('a sample read puts the warning on the layer, where a panel will show it', async () => {
  fakeReader({ features: () => result([point(0, 0)], { complete: false, truncated: true, counts: { ...result([]).counts, features: 1, rowsAvailable: 58352900 } }) });
  const entry = await manager(mapWithBounds()).add(spec());
  assert.match(entry.note, /a sample, not the whole table/);
  assert.match(entry.note, /58,352,900 rows/);
});

// The documented LayerManager contract: a load failure rejects AND leaves the
// layer in the list as an error, so a panel can say what went wrong.
test('a first read that fails rejects with its own code and leaves the layer in the list as an error', async () => {
  const { CngError } = await import('@cngeo/spec');
  const coded = new CngError('The manifests could not be read', 'ICEBERG_READ_FAILED', { context: { url: URL_A } });
  fakeReader({
    features: async () => {
      throw coded;
    },
  });
  const map = mapWithBounds();
  const m = manager(map);
  await assert.rejects(m.add(spec()), (err) => err === coded && err.code === 'ICEBERG_READ_FAILED');
  assert.deepEqual(m.list().map((e) => [e.id, e.status, e.error.code]), [['dams', 'error', 'ICEBERG_READ_FAILED']]);
  assert.deepEqual(map.ours(), [], 'nothing of a failed layer is left on the map');
  assert.deepEqual(map.sourceIds(), []);
});

test('a table that cannot be opened at all fails the layer', async () => {
  const { CngError } = await import('@cngeo/spec');
  fakeReader({ openFails: new CngError('404', 'ICEBERG_READ_FAILED', {}) });
  const m = manager(mapWithBounds());
  await assert.rejects(m.add(spec()), (err) => err.code === 'ICEBERG_READ_FAILED');
  assert.equal(m.get('dams').status, 'error');
});

// The asymmetry the renderer claims: the first read IS the add, a later one is
// not. A failed snapshot change must not take away a layer that is drawing.
test('a LATER read that fails leaves the layer ready and what was drawn drawn, with the error on the session', async () => {
  const { CngError } = await import('@cngeo/spec');
  const later = new CngError('that snapshot is gone', 'ICEBERG_READ_FAILED', {});
  fakeReader({
    features: (opts, n) => {
      if (n === 1) return result([point(1, 1)]);
      throw later;
    },
  });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  const session = m.handle('dams');

  await session.setSnapshot('100');

  assert.equal(m.get('dams').status, 'ready', 'the layer stays up');
  assert.deepEqual(map.getSource(SOURCE_ID).data.features.map((f) => f.geometry.coordinates), [[1, 1]], 'what was drawn stays drawn');
  assert.equal(session.state.status, 'error');
  assert.equal(session.state.error, later);
});

// --- the session -----------------------------------------------------------

test('the session carries the snapshots and the snapshot being read', async () => {
  fakeReader();
  const m = manager(mapWithBounds());
  await m.add(spec());
  const session = m.handle('dams');
  assert.deepEqual(session.state.snapshots.map((s) => s.id), ['300', '200', '100']);
  assert.equal(session.state.snapshotId, '300', 'the current one, when the spec named none');
  assert.equal(session.state.rowCount, 20000);
  assert.equal(session.state.title, 'Dams');
  assert.ok(session.state.schema.geometry, 'the schema at that snapshot');
});

test('handle() is one object per layer, so a subscriber can tell a re-added layer apart', async () => {
  fakeReader();
  const m = manager(mapWithBounds());
  await m.add(spec());
  assert.equal(m.handle('dams'), m.handle('dams'));
  m.remove('dams');
  await m.add(spec());
  assert.notEqual(m.handle('dams'), null);
});

test('setSnapshot re-reads that snapshot and swaps what is drawn', async () => {
  const reader = fakeReader({ features: (opts, n) => result([point(n, n)], { snapshotId: opts.snapshotId }) });
  const m = manager(mapWithBounds());
  await m.add(spec());
  const session = m.handle('dams');
  const changes = [];
  session.on((s) => changes.push(s.status));

  await session.setSnapshot('100');

  assert.equal(reader.reads.length, 2);
  assert.equal(reader.reads[1].snapshotId, '100');
  assert.equal(session.state.snapshotId, '100');
  assert.ok(changes.includes('loading') && changes.at(-1) === 'ready', `saw ${changes.join(',')}`);
});

test('setSnapshot to the snapshot already shown reads nothing', async () => {
  const reader = fakeReader();
  const m = manager(mapWithBounds());
  await m.add(spec());
  await m.handle('dams').setSnapshot('300');
  assert.equal(reader.reads.length, 1);
});

test('an unknown snapshot id falls back to the current one rather than failing', async () => {
  const reader = fakeReader();
  const m = manager(mapWithBounds());
  await m.add(spec());
  await m.handle('dams').setSnapshot('999999');
  assert.equal(reader.reads.length, 2);
  assert.equal(reader.reads[1].snapshotId, '300');
});

test('setFollowView(false) stops listening for movement and re-reads everywhere', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  assert.equal(map.listenerCount('moveend'), 1);

  await m.handle('dams').setFollowView(false);

  assert.equal(map.listenerCount('moveend'), 0);
  assert.equal(reader.reads.length, 2);
  assert.equal(reader.reads[1].bbox, undefined, 'no bbox: the limit is the only bound now');

  await m.handle('dams').setFollowView(true);
  assert.equal(map.listenerCount('moveend'), 1);
  assert.deepEqual(reader.reads.at(-1).bbox, [-10, 40, 10, 50]);
});

test('setFollowView to what it already is reads nothing', async () => {
  const reader = fakeReader();
  const m = manager(mapWithBounds());
  await m.add(spec());
  await m.handle('dams').setFollowView(true);
  assert.equal(reader.reads.length, 1);
});

test('refresh re-reads the same snapshot', async () => {
  const reader = fakeReader();
  const m = manager(mapWithBounds());
  await m.add(spec());
  await m.handle('dams').refresh();
  assert.equal(reader.reads.length, 2);
  assert.equal(reader.reads[1].snapshotId, '300');
});

// --- following the view ----------------------------------------------------

test('panning re-reads with the new view once the map settles', async () => {
  const reader = fakeReader();
  const map = mapWithBounds([-10, 40, 10, 50]);
  const m = manager(map);
  await m.add(spec());

  map.getBounds = () => ({ getWest: () => 1, getSouth: () => 2, getEast: () => 3, getNorth: () => 4 });
  map.fire('moveend');
  assert.equal(reader.reads.length, 1, 'not yet: a pan is not a read');
  await settle();

  assert.equal(reader.reads.length, 2);
  assert.deepEqual(reader.reads[1].bbox, [1, 2, 3, 4]);
});

test('a flurry of moveends is one read, and it aborts the read in flight', async () => {
  let release;
  const reader = fakeReader({
    features: (opts, n) =>
      n === 1
        ? result([point(0, 0)])
        : new Promise((resolve, reject) => {
            opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
            release = () => resolve(result([point(9, 9)]));
          }),
  });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());

  map.fire('moveend');
  await settle();
  assert.equal(reader.reads.length, 2, 'one read is now in flight');
  const inFlight = reader.reads[1].signal;

  for (let i = 0; i < 5; i++) map.fire('moveend');
  await settle();

  assert.equal(reader.reads.length, 3, 'five moveends collapsed into one further read');
  assert.equal(inFlight.aborted, true, 'the read that was in flight was abandoned');
  assert.equal(typeof release, 'function');
});

// --- removing --------------------------------------------------------------

test('remove takes the layers and source away, stops listening and aborts the read', async () => {
  const reader = fakeReader();
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());
  map.fire('moveend');
  await settle();
  const signal = reader.reads.at(-1).signal;

  m.remove('dams');

  assert.deepEqual(map.ours(), []);
  assert.deepEqual(map.sourceIds(), []);
  assert.equal(map.listenerCount('moveend'), 0);
  assert.equal(reader.closed(), 1, 'a table this renderer opened is closed');
  // That read had already landed, so there was nothing left to abort -- which
  // is the point: `reading` is forgotten when a read finishes. The abort of a
  // read still in flight is pinned by the two tests above.
  assert.equal(signal.aborted, false);
});

test('removing a layer while its first read is in flight leaves nothing on the map, and aborts it', async () => {
  let release;
  const reader = fakeReader({
    features: (opts) =>
      new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
        release = () => resolve(result([]));
      }),
  });
  const map = mapWithBounds();
  const m = manager(map);
  const pending = m.add(spec());
  await until(() => reader.reads.length === 1);
  const seen = reader.reads[0].signal;
  m.remove('dams');
  const entry = await pending; // removed while loading is not a failure

  assert.equal(entry.id, 'dams');
  assert.deepEqual(m.list(), []);
  assert.deepEqual(map.ours(), []);
  assert.deepEqual(map.sourceIds(), []);
  assert.equal(seen.aborted, true);
  assert.equal(typeof release, 'function');
});

// --- the progressive draw --------------------------------------------------

/** Watch every `setData` the renderer makes on its own source. */
function watchSetData(map) {
  const drawn = [];
  const addSource = map.addSource.bind(map);
  map.addSource = (id, def) => {
    addSource(id, def);
    const source = map.getSource(id);
    source.setData = (data) => {
      source.data = data;
      drawn.push(data.features.length);
    };
  };
  return drawn;
}

// Every mid-stream draw hands MapLibre the WHOLE growing collection, which it
// re-serializes and re-indexes: one draw per batch is quadratic in the
// features read. The result's own draw is never throttled, so nothing read is
// left undrawn.
test('a read in flight redraws at most once per throttle window; the result always lands', async () => {
  const batches = [[point(1, 1)], [point(2, 2)], [point(3, 3)], [point(4, 4)], [point(5, 5)]];
  const reader = fakeReader({
    features: async (opts) => {
      const all = [];
      for (const batch of batches) {
        all.push(...batch);
        await opts.onFeatures(batch);
      }
      return result(all);
    },
  });
  const map = mapWithBounds();
  const drawn = watchSetData(map);
  const m = manager(map);
  await m.add(spec());

  assert.equal(reader.reads.length, 1);
  assert.equal(drawn.length, 2, 'one throttled mid-stream draw, then the result');
  assert.deepEqual(drawn, [1, 5]);
  assert.equal(map.getSource(SOURCE_ID).data.features.length, 5, 'everything read is drawn');
});

// --- opening the table -----------------------------------------------------

/** A reader whose `openIcebergTable` waits for `release()`. */
function slowReader() {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let opens = 0;
  let closed = 0;
  const table = {
    snapshots: SNAPSHOTS,
    currentSnapshotId: '300',
    formatVersion: 3,
    resolveSnapshotId: () => '300',
    rowCount: () => 20000,
    schema: () => ({ schemaId: 0, fields: [], geometry: { name: 'geometry', crs: 'OGC:CRS84' } }),
    extent: async () => [-180, -90, 180, 90],
    features: async () => result([point(0, 0)]),
    close: () => {
      closed += 1;
    },
  };
  setIcebergModules({
    openIcebergTable: async () => {
      opens += 1;
      await gate;
      return table;
    },
    openIcebergTableWith: async () => table,
    resolveIcebergInput: async () => ({ kind: 'table', url: URL_A, tables: [] }),
  });
  return { release: () => release(), opens: () => opens, closed: () => closed };
}

test('a second read that starts while the table is still opening shares the one open', async () => {
  const reader = slowReader();
  const m = manager(mapWithBounds());
  const adding = m.add(spec());
  await until(() => reader.opens() === 1, 'the first open');
  // A refresh (or a snapshot change, or a pan) before the first open lands
  // used to start a SECOND `openIcebergTable`, and only the last of the two
  // was ever closed.
  const refreshing = m.handle('dams').refresh();
  reader.release();
  await Promise.all([adding, refreshing]);

  assert.equal(reader.opens(), 1);
  m.remove('dams');
  assert.equal(reader.closed(), 1);
});

test('a layer removed while its table is opening closes the table that arrives afterwards', async () => {
  const reader = slowReader();
  const m = manager(mapWithBounds());
  const adding = m.add(spec());
  await until(() => reader.opens() === 1, 'the open');
  m.remove('dams'); // `table` is still null here: only the open itself can close it
  reader.release();
  await adding;
  await m.settled();

  assert.equal(reader.closed(), 1, 'the table that resolved into a dead renderer was closed');
  assert.deepEqual(m.list(), []);
});

// Before the fix this re-read the whole table over the network on every
// basemap change, and showed nothing in between.
test('a basemap change redraws what was read, with no further read', async () => {
  const reader = fakeReader({ features: () => result([point(5, 6)]) });
  const map = mapWithBounds();
  const m = manager(map);
  await m.add(spec());

  map.simulateSetStyle();
  await m.settled();

  assert.equal(reader.reads.length, 1, 'the features were kept, so nothing was read again');
  assert.deepEqual(map.getSource(SOURCE_ID).data.features.map((f) => f.geometry.coordinates), [[5, 6]]);
  assert.deepEqual(map.ours(), ['cng-layer-dams--fill', 'cng-layer-dams--line', 'cng-layer-dams--circle']);
});

// --- a dropped table -------------------------------------------------------

test('a local spec draws from the table the page provided, opening nothing', async () => {
  const reader = fakeReader({ features: () => result([point(7, 8)]) });
  const forget = provideIcebergTable('dropped:ch-aerodromes', reader.table);
  assert.equal(providedIcebergTable('dropped:ch-aerodromes'), reader.table);

  const map = mapWithBounds();
  const m = manager(map);
  const entry = await m.add({
    spec: 'cng-layer/1.0',
    id: 'dams',
    title: 'ch-aerodromes',
    kind: 'iceberg',
    source: { local: true, ref: 'dropped:ch-aerodromes' },
    attribution: [],
  });

  assert.equal(entry.status, 'ready');
  assert.deepEqual(map.getSource(SOURCE_ID).data.features.map((f) => f.geometry.coordinates), [[7, 8]]);
  assert.equal(reader.opened.length, 0, 'no URL was opened: the table was already in hand');

  // The page owns a dropped table: removing the layer must not close it out
  // from under whatever else is showing it.
  m.remove('dams');
  assert.equal(reader.closed(), 0);
  forget();
  assert.equal(providedIcebergTable('dropped:ch-aerodromes'), null);
});

test('a local spec whose table is gone says to drop it again', async () => {
  fakeReader();
  const m = manager(mapWithBounds());
  await assert.rejects(
    m.add({ spec: 'cng-layer/1.0', id: 'dams', title: 'Dropped table', kind: 'iceberg', source: { local: true, ref: 'dropped:nothing' }, attribution: [] }),
    (err) => err.code === 'ICEBERG_READER_UNAVAILABLE' && /[Dd]rop it again/.test(err.message),
  );
  assert.equal(m.get('dams').status, 'error');
});
