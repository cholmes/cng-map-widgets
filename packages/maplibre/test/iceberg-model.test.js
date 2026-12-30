import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateLayerSpec, CngError } from '@cngeo/spec';
import { createIcebergModel, icebergSpecFromTable, icebergStatusOf, snapshotLabel, entriesFromDataTransfer, MAX_LISTED_TABLES } from '../src/iceberg-model.js';
import { providedIcebergTable } from '../src/renderers/iceberg.js';

// The headless half of IcebergControl: every decision the panel makes, with
// no DOM and no reader. The manager and the reader are stubs, so what is
// pinned here is the state machine -- which read happens, what the panel is
// told, and what a spec this model builds looks like.

const URL_A = 'https://example.org/warehouse/dams/metadata/v4.metadata.json';
const URL_B = 'https://example.org/warehouse/airports/metadata/v2.metadata.json';

/** A LayerManager stand-in: records adds, serves handles, fires change events. */
function stubManager(options = {}) {
  const handlers = new Set();
  const added = [];
  const removed = [];
  /** @type {Map<string, any>} */
  const handles = new Map();
  let entries = options.entries ?? [];
  const manager = {
    added,
    removed,
    handles,
    setEntries(next) {
      entries = next;
      manager.fire({ type: 'add', id: next.at(-1)?.id });
    },
    list: () => entries,
    handle: (id) => handles.get(id) ?? null,
    add: async (spec) => {
      if (options.addFails?.(spec)) throw new CngError(`no: ${spec.id}`, 'LAYER_LOAD_FAILED', {});
      added.push(spec);
      entries = [...entries, { id: spec.id, title: spec.title, kind: 'iceberg', status: 'ready', visible: true, spec }];
      manager.fire({ type: 'add', id: spec.id });
      return entries.at(-1);
    },
    remove: (id) => {
      removed.push(id);
      entries = entries.filter((e) => e.id !== id);
      manager.fire({ type: 'remove', id });
    },
    on: (event, handler) => {
      if (event !== 'change') return () => {};
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    fire: (event) => {
      for (const handler of [...handlers]) handler(event);
    },
  };
  return manager;
}

/** A renderer session stand-in, with the stable identity the real one has. */
function stubHandle(state = {}) {
  const listeners = new Set();
  const own = { status: 'ready', snapshots: [], snapshotId: null, followView: true, result: null, error: null, ...state };
  return {
    calls: [],
    get state() {
      return { ...own };
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change(next) {
      Object.assign(own, next);
      for (const listener of [...listeners]) listener({ ...own });
    },
    listenerCount: () => listeners.size,
    setSnapshot(id) {
      this.calls.push(['setSnapshot', id]);
      return Promise.resolve();
    },
    setFollowView(on) {
      this.calls.push(['setFollowView', on]);
      return Promise.resolve();
    },
    refresh() {
      this.calls.push(['refresh']);
      return Promise.resolve();
    },
  };
}

const table = (url, extra = {}) => ({ url, title: url.split('/').at(-3), ...extra });

// --- icebergSpecFromTable --------------------------------------------------

test('a table becomes a valid iceberg LayerSpec identified by host and path', () => {
  const spec = icebergSpecFromTable(table(URL_A));
  assert.deepEqual(validateLayerSpec(spec), spec, 'whatever this model builds must be a valid spec');
  assert.equal(spec.kind, 'iceberg');
  assert.equal(spec.id, 'example.org/warehouse/dams/metadata/v4.metadata.json');
  assert.equal(spec.source.url, URL_A);
});

test('two different tables never claim one layer id', () => {
  assert.notEqual(icebergSpecFromTable(table(URL_A)).id, icebergSpecFromTable(table(URL_B)).id);
});

test('a title falls back to the table id, then to the last path segment', () => {
  assert.equal(icebergSpecFromTable({ url: URL_A, title: 'Dams of the world' }).title, 'Dams of the world');
  assert.equal(icebergSpecFromTable({ url: URL_A, tableId: 'fixtures.dams' }).title, 'fixtures.dams');
  assert.equal(icebergSpecFromTable({ url: URL_A }).title, 'v4.metadata.json');
});

test('what to read of the table is carried into the spec, with the field list capped', () => {
  const fields = Array.from({ length: 20 }, (_, i) => `c${i}`);
  const spec = icebergSpecFromTable(table(URL_A, { snapshotId: 2423705212070091269n, geometryColumn: 'geom', fields, rowCount: 20000, tableId: 'f.dams' }), { maxFeatures: 250 });
  assert.equal(spec.source.snapshotId, '2423705212070091269', 'a 64-bit id stays a string');
  assert.equal(spec.source.geometryColumn, 'geom');
  assert.equal(spec.source.fields.length, 12, 'a wide table does not become 200 feature properties');
  assert.equal(spec.source.rowCount, 20000);
  assert.equal(spec.source.maxFeatures, 250);
  assert.deepEqual(validateLayerSpec(spec), spec);
});

test('followView: false is the only form worth writing down', () => {
  assert.equal(icebergSpecFromTable(table(URL_A), { followView: false }).source.followView, false);
  assert.equal('followView' in icebergSpecFromTable(table(URL_A), { followView: true }).source, false);
});

test('a dropped table names itself instead of carrying a URL, and still validates', () => {
  const spec = icebergSpecFromTable({ local: true, ref: 'dropped:ch-aerodromes', title: 'ch-aerodromes', rowCount: 87 });
  assert.equal(spec.source.local, true);
  assert.equal(spec.source.ref, 'dropped:ch-aerodromes');
  assert.equal('url' in spec.source, false);
  assert.deepEqual(validateLayerSpec(spec), spec);
});

// --- snapshotLabel ---------------------------------------------------------

test('a snapshot label reads as a commit: when, what, how much', () => {
  const label = snapshotLabel({ id: '1', timestamp: '2026-03-01T12:30:00.000Z', operation: 'append', rows: 20000, files: 3, current: true });
  assert.equal(label, '2026-03-01 12:30:00Z · append · 20,000 rows · 3 files · current');
});

test('a snapshot whose writer published no summary gets no invented zeros', () => {
  const label = snapshotLabel({ id: '1', timestamp: null, operation: null, rows: null, files: null, current: false });
  assert.equal(label, 'no timestamp');
  assert.doesNotMatch(label, /0/);
});

test('one file is "1 file", not "1 files"', () => {
  assert.match(snapshotLabel({ id: '1', timestamp: '2026-01-01T00:00:00Z', operation: 'append', rows: 1, files: 1, current: false }), /1 file$/);
});

// --- icebergStatusOf -------------------------------------------------------

const baseState = { input: '', status: 'idle', kind: null, tables: [], selected: [], skipped: [], truncated: false, error: null, layers: [], activeId: null };

test('with nothing open, the status line says what can be pasted or dropped', () => {
  assert.match(icebergStatusOf(baseState), /Paste the URL .*or drop one/);
});

test('resolving, and a resolve that failed, each say so', () => {
  assert.match(icebergStatusOf({ ...baseState, status: 'resolving' }), /Looking for Iceberg tables/);
  assert.equal(icebergStatusOf({ ...baseState, status: 'error', error: new CngError('No metadata/version-hint.text', 'ICEBERG_METADATA_NOT_FOUND', {}) }), 'No metadata/version-hint.text');
});

test('a resolved catalog counts what it found, what it skipped and whether the list was cut', () => {
  assert.match(icebergStatusOf({ ...baseState, status: 'resolved', tables: [] }), /No Iceberg tables found there/);
  assert.equal(icebergStatusOf({ ...baseState, status: 'resolved', tables: [table(URL_A)] }), '1 table found.');
  assert.equal(
    icebergStatusOf({ ...baseState, status: 'resolved', tables: [table(URL_A), table(URL_B)], skipped: [{ url: 'x', reason: 'no iceberg asset' }], truncated: true }),
    '2 tables found, 1 skipped (list cut).',
  );
});

test('a layer being read, and one that failed, each say so', () => {
  const layers = [{ id: 'a', title: 'Dams', status: 'loading' }];
  assert.equal(icebergStatusOf({ ...baseState, layers, activeId: 'a' }), 'Reading Dams…');
  const failed = [{ id: 'a', title: 'Dams', status: 'error', error: new CngError('that snapshot is gone', 'ICEBERG_READ_FAILED', {}) }];
  assert.equal(icebergStatusOf({ ...baseState, layers: failed, activeId: 'a' }), 'that snapshot is gone');
});

test('a complete read is counted plainly; a sample says so and names the row total', () => {
  const counts = { features: 87, rowsAvailable: 87, filesPruned: 0, filesTotal: 1 };
  assert.equal(icebergStatusOf({ ...baseState, activeId: 'a', layers: [{ id: 'a', title: 'T', status: 'ready', result: { complete: true, counts } }] }), '87 features.');

  const sampled = { features: 5000, rowsAvailable: 519723, filesPruned: 2, filesTotal: 9 };
  const line = icebergStatusOf({ ...baseState, activeId: 'a', layers: [{ id: 'a', title: 'T', status: 'ready', result: { complete: false, counts: sampled } }] });
  assert.match(line, /5,000 features of 519,723 rows \(a sample\)/);
  assert.match(line, /2\/9 files skipped/);
});

test('one feature is "1 feature"', () => {
  const counts = { features: 1, rowsAvailable: 1, filesPruned: 0, filesTotal: 1 };
  assert.equal(icebergStatusOf({ ...baseState, activeId: 'a', layers: [{ id: 'a', title: 'T', status: 'ready', result: { complete: true, counts } }] }), '1 feature.');
});

// --- the model: resolving --------------------------------------------------

test('createIcebergModel refuses to exist without a manager', () => {
  assert.throws(() => createIcebergModel({}), (err) => err.code === 'LAYER_INVALID');
});

test('resolve() records what was found, and ticks a single table so Add is one click', async () => {
  const manager = stubManager();
  const asked = [];
  const model = createIcebergModel({
    manager,
    resolveInput: async (input, opts) => {
      asked.push([input, opts.maxCollections]);
      return { kind: 'collection', url: input, tables: [table(URL_A)] };
    },
  });
  const state = await model.resolve(URL_A);
  assert.equal(state.status, 'resolved');
  assert.equal(state.kind, 'collection');
  assert.deepEqual(state.selected, [URL_A]);
  assert.deepEqual(asked, [[URL_A, MAX_LISTED_TABLES]]);
  model.destroy();
});

test('resolve() leaves several tables unticked: which to add is the reader\'s choice', async () => {
  const model = createIcebergModel({
    manager: stubManager(),
    resolveInput: async () => ({ kind: 'catalog', url: 'https://example.org/catalog.json', tables: [table(URL_A), table(URL_B)], skipped: [{ url: 'x', reason: 'not iceberg' }], truncated: false }),
  });
  const state = await model.resolve('https://example.org/catalog.json');
  assert.equal(state.tables.length, 2);
  assert.deepEqual(state.selected, []);
  assert.equal(state.skipped.length, 1);
  model.destroy();
});

test('a superseded resolve never writes to the state', async () => {
  let release;
  const model = createIcebergModel({
    manager: stubManager(),
    resolveInput: (input, opts) =>
      input === 'slow'
        ? new Promise((resolve, reject) => {
            opts.signal.addEventListener('abort', () => reject(new CngError('cancelled', 'CANCELLED', {})));
            release = () => resolve({ kind: 'table', url: 'slow', tables: [table(URL_A, { title: 'STALE' })] });
          })
        : Promise.resolve({ kind: 'table', url: input, tables: [table(URL_B, { title: 'fresh' })] }),
  });
  const first = model.resolve('slow');
  const second = await model.resolve('fast');
  release();
  await first;

  assert.equal(second.tables.length, 1);
  assert.equal(model.state.tables[0].title, 'fresh');
  assert.equal(model.state.status, 'resolved');
  model.destroy();
});

test('a resolve that fails leaves the coded error on the state, and does not throw', async () => {
  const error = new CngError('no table there', 'ICEBERG_METADATA_NOT_FOUND', {});
  const model = createIcebergModel({
    manager: stubManager(),
    resolveInput: async () => {
      throw error;
    },
  });
  const state = await model.resolve('https://example.org/nope');
  assert.equal(state.status, 'error');
  assert.equal(state.error, error);
  model.destroy();
});

test('toggle and selectAll pick what to add, and never tick a table that cannot be read', async () => {
  const model = createIcebergModel({
    manager: stubManager(),
    resolveInput: async () => ({ kind: 'catalog', url: 'c', tables: [table(URL_A), table(URL_B, { unsupported: 'a rest catalog may need credentials' })] }),
  });
  await model.resolve('c');
  model.toggle(URL_A);
  assert.deepEqual(model.state.selected, [URL_A]);
  model.toggle(URL_A);
  assert.deepEqual(model.state.selected, []);
  model.selectAll(true);
  assert.deepEqual(model.state.selected, [URL_A]);
  model.selectAll(false);
  assert.deepEqual(model.state.selected, []);
  model.destroy();
});

// --- the model: adding -----------------------------------------------------

test('a panel asked for working copies puts `copy` on every spec it adds', async () => {
  // The panel is how tables get opened, so a `copy` it cannot pass on is a
  // copy a reader can never have.
  const manager = stubManager();
  const model = createIcebergModel({
    manager,
    copy: { budget: 8 * 1024 * 1024, maxRows: 50000 },
    resolveInput: async () => ({ kind: 'catalog', url: 'c', tables: [table(URL_A), table(URL_B)] }),
  });
  await model.resolve('c');
  model.selectAll(true);
  await model.add();

  assert.deepEqual(manager.added.map((s) => s.source.copy), [
    { budget: 8 * 1024 * 1024, maxRows: 50000 },
    { budget: 8 * 1024 * 1024, maxRows: 50000 },
  ]);
  model.destroy();
});

test('`copy: true` is carried as true, and no copy at all leaves the field off', () => {
  const entry = table(URL_A, { rowCount: 20000 });
  assert.equal(icebergSpecFromTable(entry, { copy: true }).source.copy, true);
  assert.equal('copy' in icebergSpecFromTable(entry, {}).source, false, 'read-per-view stays the default');
  assert.equal('copy' in icebergSpecFromTable(entry, { copy: false }).source, false);
  // A dropped table is the same promise through the other branch.
  assert.equal(icebergSpecFromTable({ local: true, ref: 'drop-1' }, { copy: true }).source.copy, true);
});

test('add() carries the reader\'s caps onto every spec, bytes as well as rows', async () => {
  // `maxBytes` is the cap that matters on a table whose rows are megabytes
  // each -- a row limit is no protection there. It was reaching the spec from
  // a model built by hand but not from `new IcebergControl({ maxBytes })`,
  // which built its model with `maxFeatures` alone.
  const manager = stubManager();
  const model = createIcebergModel({
    manager,
    maxFeatures: 250,
    maxBytes: 8 * 1024 * 1024,
    resolveInput: async () => ({ kind: 'catalog', url: 'c', tables: [table(URL_A), table(URL_B)] }),
  });
  await model.resolve('c');
  model.selectAll(true);
  await model.add();

  assert.deepEqual(manager.added.map((s) => s.source.maxFeatures), [250, 250]);
  assert.deepEqual(manager.added.map((s) => s.source.maxBytes), [8 * 1024 * 1024, 8 * 1024 * 1024]);
  model.destroy();
});

test('add() adds every ticked table and clears the list it was choosing from', async () => {
  const manager = stubManager();
  const model = createIcebergModel({ manager, resolveInput: async () => ({ kind: 'catalog', url: 'c', tables: [table(URL_A), table(URL_B)] }) });
  await model.resolve('c');
  model.selectAll(true);
  const { added, skipped } = await model.add();

  assert.equal(added.length, 2);
  assert.deepEqual(skipped, []);
  assert.deepEqual(manager.added.map((s) => s.kind), ['iceberg', 'iceberg']);
  assert.deepEqual(model.state.tables, [], 'the choice is over');
  assert.deepEqual(model.state.selected, []);
  model.destroy();
});

test('one table that cannot be added does not stop the others, and is reported', async () => {
  const manager = stubManager({ addFails: (spec) => spec.source.url === URL_A });
  const model = createIcebergModel({ manager, resolveInput: async () => ({ kind: 'catalog', url: 'c', tables: [table(URL_A), table(URL_B)] }) });
  await model.resolve('c');
  model.selectAll(true);
  const { added, skipped } = await model.add();

  assert.equal(added.length, 1);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /no: /);
  assert.equal(manager.added.length, 1);
  model.destroy();
});

// --- the model: following the manager --------------------------------------

test('a layer added anywhere on the map shows up in the model, with its session state', () => {
  const manager = stubManager();
  const handle = stubHandle({ status: 'ready', snapshots: [{ id: '300', timestamp: null, operation: 'append', rows: 1, files: 1, current: true }], snapshotId: '300' });
  manager.handles.set('dams', handle);
  const model = createIcebergModel({ manager });
  assert.deepEqual(model.state.layers, []);

  manager.setEntries([{ id: 'dams', title: 'Dams', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } }]);

  assert.equal(model.state.layers.length, 1);
  assert.equal(model.state.activeId, 'dams');
  assert.equal(model.state.layers[0].snapshotId, '300');
  model.destroy();
});

test('only iceberg layers are shown: the model ignores the rest of the stack', () => {
  const manager = stubManager({ entries: [{ id: 'basemap-ish', title: 'A COG', kind: 'cog', status: 'ready', visible: true, spec: {} }] });
  const model = createIcebergModel({ manager });
  assert.deepEqual(model.state.layers, []);
  assert.equal(model.state.activeId, null);
  model.destroy();
});

test('a session change re-renders the panel', () => {
  const manager = stubManager();
  const handle = stubHandle({ status: 'loading' });
  manager.handles.set('dams', handle);
  const model = createIcebergModel({ manager });
  manager.setEntries([{ id: 'dams', title: 'Dams', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } }]);
  const seen = [];
  model.on((state) => seen.push(state.layers[0]?.status));

  handle.change({ status: 'ready', result: { complete: true, counts: { features: 2, rowsAvailable: 2, filesPruned: 0, filesTotal: 1 } } });

  assert.deepEqual(seen, ['ready']);
  assert.equal(model.state.layers[0].result.complete, true);
  model.destroy();
});

// A layer is retried by removing it and adding it again, which makes a NEW
// renderer with a new session. A subscription kept by layer id alone stayed
// attached to the renderer that was gone.
test('a layer removed and added again is followed by its NEW session', () => {
  const manager = stubManager();
  const first = stubHandle({ status: 'error' });
  manager.handles.set('dams', first);
  const model = createIcebergModel({ manager });
  const entry = { id: 'dams', title: 'Dams', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } };
  manager.setEntries([entry]);
  assert.equal(first.listenerCount(), 1);

  manager.setEntries([]);
  assert.equal(first.listenerCount(), 0, 'the old session is let go');

  const second = stubHandle({ status: 'loading' });
  manager.handles.set('dams', second);
  manager.setEntries([entry]);
  const seen = [];
  model.on((state) => seen.push(state.layers[0]?.status));
  second.change({ status: 'ready' });

  assert.equal(second.listenerCount(), 1);
  assert.deepEqual(seen, ['ready']);
  model.destroy();
});

test('repeated syncs do not pile up subscriptions on one session', () => {
  const manager = stubManager();
  const handle = stubHandle();
  manager.handles.set('dams', handle);
  const model = createIcebergModel({ manager });
  const entry = { id: 'dams', title: 'Dams', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } };
  for (let i = 0; i < 5; i++) manager.setEntries([entry]);
  assert.equal(handle.listenerCount(), 1);
  model.destroy();
});

test('a layer whose renderer offers no session is still listed, from the manager alone', () => {
  const manager = stubManager({ entries: [{ id: 'dams', title: 'Dams', kind: 'iceberg', status: 'error', visible: true, error: new CngError('x', 'ICEBERG_READ_FAILED', {}), spec: { source: { url: URL_A } } }] });
  const model = createIcebergModel({ manager }); // manager.handle() returns null
  assert.equal(model.state.layers.length, 1);
  assert.equal(model.state.layers[0].status, 'error');
  assert.equal(model.state.layers[0].url, URL_A);
  assert.deepEqual(model.state.layers[0].snapshots, []);
  model.destroy();
});

test('select, setSnapshot, setFollowView, refresh and remove reach the right layer', async () => {
  const manager = stubManager();
  const a = stubHandle();
  const b = stubHandle();
  manager.handles.set('a', a);
  manager.handles.set('b', b);
  const model = createIcebergModel({ manager });
  manager.setEntries([
    { id: 'a', title: 'A', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } },
    { id: 'b', title: 'B', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_B } } },
  ]);
  assert.equal(model.state.activeId, 'b', 'the one just added is the one being driven');

  model.select('a');
  assert.equal(model.state.activeId, 'a');
  model.select('nope');
  assert.equal(model.state.activeId, 'a', 'a layer that is not there is not selected');

  await model.setSnapshot('100');
  await model.setFollowView(false);
  await model.refresh();
  model.remove();

  assert.deepEqual(a.calls, [['setSnapshot', '100'], ['setFollowView', false], ['refresh']]);
  assert.deepEqual(b.calls, []);
  assert.deepEqual(manager.removed, ['a']);
  model.destroy();
});

test('driving a layer that has no session is a no-op, not a crash', async () => {
  const manager = stubManager({ entries: [{ id: 'dams', title: 'Dams', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } }] });
  const model = createIcebergModel({ manager });
  await model.setSnapshot('100');
  await model.setFollowView(false);
  await model.refresh();
  model.destroy();
});

test('destroy() stops the model listening to anything', () => {
  const manager = stubManager();
  const handle = stubHandle();
  manager.handles.set('dams', handle);
  const model = createIcebergModel({ manager });
  manager.setEntries([{ id: 'dams', title: 'Dams', kind: 'iceberg', status: 'ready', visible: true, spec: { source: { url: URL_A } } }]);
  const seen = [];
  model.on((state) => seen.push(state));

  model.destroy();
  handle.change({ status: 'ready' });
  manager.fire({ type: 'add', id: 'other' });

  assert.deepEqual(seen, []);
  assert.equal(handle.listenerCount(), 0);
});

// --- the model: drops ------------------------------------------------------

const fileOf = (name, text) => new File([text], name, { type: 'application/json' });

test('a dropped link is resolved like a typed URL', async () => {
  const asked = [];
  const model = createIcebergModel({
    manager: stubManager(),
    resolveInput: async (input) => {
      asked.push(input);
      return { kind: 'table', url: input, tables: [table(URL_A)] };
    },
  });
  await model.drop({ entries: [], url: URL_A });
  assert.deepEqual(asked, [URL_A]);
  assert.equal(model.state.status, 'resolved');
  model.destroy();
});

test('a drop with nothing usable in it is an error on the state, not a throw', async () => {
  const model = createIcebergModel({ manager: stubManager(), resolveInput: async () => ({ kind: 'table', url: 'x', tables: [] }) });
  const state = await model.drop({ entries: [], url: null });
  assert.equal(state.status, 'error');
  assert.equal(state.error.code, 'ICEBERG_NOT_A_TABLE');
  assert.match(state.error.message, /drop an Iceberg table folder/);
  model.destroy();
});

test('a drop that is not a table says what was dropped instead', async () => {
  const model = createIcebergModel({
    manager: stubManager(),
    classifyLocal: async () => ({ kind: 'unknown', reason: '3 files, none of them a metadata.json' }),
    openLocal: async () => assert.fail('nothing should be opened'),
    openTableWith: async () => assert.fail('nothing should be opened'),
  });
  const state = await model.drop({ entries: [{ path: 'a.txt', file: fileOf('a.txt', 'x') }] });
  assert.equal(state.status, 'error');
  assert.equal(state.error.code, 'ICEBERG_NOT_A_TABLE');
  assert.match(state.error.message, /none of them a metadata.json/);
  model.destroy();
});

// This lost the document before the fix: `resolve()` ran the `{url, document}`
// through a string coercion and resolved `''`.
test('a dropped STAC document is parsed and resolved, document and all', async () => {
  const doc = { type: 'Collection', id: 'dams', assets: {} };
  const asked = [];
  const model = createIcebergModel({
    manager: stubManager(),
    classifyLocal: async () => ({ kind: 'stac', doc: { path: 'dams/collection.json', file: fileOf('collection.json', JSON.stringify(doc)) } }),
    openLocal: async () => assert.fail('a STAC document is not a local table'),
    openTableWith: async () => assert.fail('a STAC document is not a local table'),
    resolveInput: async (input) => {
      asked.push(input);
      return { kind: 'collection', url: input?.url, tables: [table(URL_A)] };
    },
  });
  const state = await model.drop({ entries: [{ path: 'dams/collection.json', file: fileOf('collection.json', JSON.stringify(doc)) }] });

  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].document, doc, 'the parsed document reached the resolver');
  assert.equal(asked[0].url, 'dams/collection.json');
  assert.equal(state.status, 'resolved');
  assert.equal(state.tables.length, 1);
  model.destroy();
});

test('a dropped table folder becomes one table, opened from the dropped files', async () => {
  const opened = [];
  const model = createIcebergModel({
    manager: stubManager(),
    classifyLocal: async () => ({ kind: 'table-folder', metadata: { path: 'ch-aerodromes/metadata/v1.metadata.json' }, chose: 'version-hint' }),
    openLocal: async (entries) => {
      opened.push(entries.length);
      return { metadata: { 'format-version': 3 }, tableUrl: 'https://example.org/t/ch-aerodromes', resolver: {} };
    },
    openTableWith: async (source) => ({
      source,
      rowCount: () => 87,
      currentSnapshotId: '42',
      schema: () => ({ geometry: { name: 'geometry', crs: 'OGC:CRS84' }, fields: [{ name: 'icao' }, { name: 'geometry', crs: 'OGC:CRS84' }] }),
    }),
  });
  const state = await model.drop({ entries: [{ path: 'ch-aerodromes/metadata/v1.metadata.json', file: fileOf('v1.metadata.json', '{}') }] });

  assert.deepEqual(opened, [1]);
  assert.equal(state.kind, 'local');
  assert.equal(state.tables.length, 1);
  assert.equal(state.tables[0].local, true);
  assert.equal(state.tables[0].title, 'ch-aerodromes');
  assert.equal(state.tables[0].rowCount, 87);
  assert.deepEqual(state.tables[0].fields, ['icao'], 'the geometry column is not offered as a property');
  assert.deepEqual(state.selected, [state.tables[0].url]);
  model.destroy();
});

/** A dropped-table stand-in whose `close()` can be counted. */
function droppedTable(name = 'ch-aerodromes') {
  let closed = 0;
  return {
    name,
    closed: () => closed,
    table: {
      rowCount: () => 87,
      currentSnapshotId: '42',
      schema: () => ({ geometry: { name: 'geometry', crs: 'OGC:CRS84' }, fields: [{ name: 'icao' }, { name: 'geometry', crs: 'OGC:CRS84' }] }),
      close: () => {
        closed += 1;
      },
    },
  };
}

function dropModel(manager, opened, extra = {}) {
  return createIcebergModel({
    manager,
    classifyLocal: async () => ({ kind: 'table-folder', metadata: { path: `${opened.name}/metadata/v1.metadata.json` }, chose: 'version-hint' }),
    openLocal: async () => ({ metadata: { 'format-version': 3 }, tableUrl: `https://example.org/t/${opened.name}`, resolver: {} }),
    openTableWith: async () => opened.table,
    ...extra,
  });
}

const oneEntry = () => [{ path: 'ch-aerodromes/metadata/v1.metadata.json', file: fileOf('v1.metadata.json', '{}') }];

// The disposer `provideIcebergTable` returns was discarded, so the open table
// stayed in the renderer's module-global map for the life of the page --
// removing the layer released neither it nor the reader behind it.
test('removing a dropped layer forgets its table and closes it', async () => {
  const manager = stubManager();
  const opened = droppedTable();
  const model = dropModel(manager, opened);
  await model.drop({ entries: oneEntry() });
  await model.add();

  const id = manager.added[0].id;
  assert.equal(providedIcebergTable(manager.added[0].source.ref), opened.table, 'handed to the renderer');
  assert.equal(opened.closed(), 0);

  manager.remove(id);

  assert.equal(providedIcebergTable(manager.added[0].source.ref), null, 'and forgotten again');
  assert.equal(opened.closed(), 1);
  model.destroy();
});

// A table that was offered and never added is open with nothing holding it.
test('a dropped table that is never added is closed when the panel moves on', async () => {
  const manager = stubManager();
  const opened = droppedTable();
  const model = dropModel(manager, opened, { resolveInput: async () => ({ kind: 'table', url: URL_A, tables: [table(URL_A)] }) });
  await model.drop({ entries: oneEntry() });
  assert.equal(opened.closed(), 0);

  await model.resolve(URL_A); // the reader pastes a URL instead
  assert.equal(opened.closed(), 1);

  model.destroy();
});

test('destroy() closes a dropped table that was never added', async () => {
  const manager = stubManager();
  const opened = droppedTable();
  const model = dropModel(manager, opened);
  await model.drop({ entries: oneEntry() });
  model.destroy();
  assert.equal(opened.closed(), 1);
});

// A catalog walk still running when a folder is dropped used to land on top of
// the dropped table: the panel then offered tables from a URL nobody had asked
// about any more.
test('a drop supersedes a resolve in flight, and a superseded drop writes nothing', async () => {
  const manager = stubManager();
  const opened = droppedTable();
  let release;
  const model = dropModel(manager, opened, {
    resolveInput: (input, opts) =>
      new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new CngError('cancelled', 'CANCELLED', {})));
        release = () => resolve({ kind: 'catalog', url: input, tables: [table(URL_A, { title: 'STALE' }), table(URL_B)] });
      }),
  });
  const walking = model.resolve('https://example.org/catalog.json');
  const dropped = await model.drop({ entries: oneEntry() });
  release();
  await walking;

  assert.equal(dropped.kind, 'local');
  assert.equal(model.state.kind, 'local', 'the walk that was abandoned wrote nothing');
  assert.equal(model.state.tables.length, 1);
  assert.equal(model.state.tables[0].local, true);
  model.destroy();
});

test('a drop superseded by another drop closes the table it had already opened', async () => {
  const manager = stubManager();
  const first = droppedTable('first');
  const second = droppedTable('second');
  let release;
  const model = createIcebergModel({
    manager,
    classifyLocal: async () => ({ kind: 'table-folder', metadata: { path: 'x/metadata/v1.metadata.json' }, chose: 'version-hint' }),
    openLocal: async () => ({ metadata: { 'format-version': 3 }, tableUrl: 'https://example.org/t/x', resolver: {} }),
    openTableWith: () => {
      if (!release) {
        return new Promise((resolve) => {
          release = () => resolve(first.table);
        });
      }
      return Promise.resolve(second.table);
    },
  });
  const slow = model.drop({ entries: oneEntry() });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const fast = await model.drop({ entries: oneEntry() });
  release();
  await slow;

  assert.equal(fast.tables.length, 1);
  assert.equal(first.closed(), 1, 'the superseded drop closed what it had opened');
  assert.equal(second.closed(), 0);
  model.destroy();
});

// --- entriesFromDataTransfer -----------------------------------------------

test('a plain file drop gives one entry per file', async () => {
  const files = [fileOf('v4.metadata.json', '{}')];
  const { entries, url } = await entriesFromDataTransfer({ files, items: [], getData: () => '' });
  assert.deepEqual(entries.map((e) => e.path), ['v4.metadata.json']);
  assert.equal(url, null);
});

test('a dragged link with no files gives the URL', async () => {
  const { entries, url } = await entriesFromDataTransfer({
    files: [],
    items: [],
    getData: (type) => (type === 'text/uri-list' ? `${URL_A}\n` : ''),
  });
  assert.deepEqual(entries, []);
  assert.equal(url, URL_A);
});

// Chromium's readEntries() hands back at most 100 entries per call and must be
// called until it comes back empty. A single call silently loses files, which
// here would surface as a table whose data file "was not dropped".
test('a dropped folder is walked in full, however many batches its reader needs', async () => {
  const file = (name) => fileOf(name, '{}');
  const fileEntry = (name) => ({ isFile: true, isDirectory: false, name, file: (resolve) => resolve(file(name)) });
  const dirEntry = (name, batches) => ({
    isFile: false,
    isDirectory: true,
    name,
    createReader() {
      const queue = [...batches, []];
      return { readEntries: (resolve) => resolve(queue.shift() ?? []) };
    },
  });
  const root = dirEntry('ch-aerodromes', [
    [dirEntry('metadata', [[fileEntry('v1.metadata.json'), fileEntry('snap-1.avro')], [fileEntry('version-hint.text')]])],
    [dirEntry('data', [[fileEntry('part-0.parquet')]])],
  ]);

  const { entries, url } = await entriesFromDataTransfer({ files: [], items: [{ webkitGetAsEntry: () => root }], getData: () => '' });

  assert.deepEqual(entries.map((e) => e.path).sort(), [
    'ch-aerodromes/data/part-0.parquet',
    'ch-aerodromes/metadata/snap-1.avro',
    'ch-aerodromes/metadata/v1.metadata.json',
    'ch-aerodromes/metadata/version-hint.text',
  ]);
  assert.equal(url, null);
});

test('a drop with neither files nor items is empty, not a crash', async () => {
  assert.deepEqual(await entriesFromDataTransfer(undefined), { entries: [], url: null });
});
