import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LayerManager } from '../src/layer-manager.js';
import { createControlAdapter, applyPanelOrder } from '../src/layer-control-adapter.js';
import { LayerControl } from '../src/layer-control.js';
import { createFakeMap } from './helpers/fake-map.js';

// The mapping between LayerManager (the truth, bottom-first) and the panel
// (opengeos' maplibre-gl-layer-control, which lists top-first and talks to
// non-MapLibre layers through a CustomLayerAdapter). Pure: no DOM.

const vector = (id, extra = {}) => ({ spec: 'cng-layer/1.0', id, kind: 'geojson', source: { data: { type: 'FeatureCollection', features: [] } }, ...extra });
const raster = (id) => ({ spec: 'cng-layer/1.0', id, kind: 'cog', source: { url: `https://example.org/${id}.tif` } });

const fakeRenderer = (ctx) => {
  const id = `cng-layer-${ctx.slug}`;
  return {
    async add() {
      ctx.map.addSource(id, { type: 'geojson' });
      ctx.map.addLayer({ id, type: 'fill', source: id });
    },
    remove() {
      ctx.map.removeLayer(id);
      ctx.map.removeSource(id);
    },
    setVisible() {},
    setOpacity() {},
    styleLayerIds: () => [id],
  };
};

async function setup(ids = ['a', 'b', 'c']) {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { geojson: fakeRenderer, cog: fakeRenderer } });
  for (const id of ids) await manager.add(id === 'img' ? raster(id) : vector(id, { title: `Layer ${id.toUpperCase()}`, bbox: [0, 0, 1, 1] }));
  return { map, manager, adapter: createControlAdapter(manager) };
}

test('the adapter identifies itself and lists layers top-first', async () => {
  const { adapter } = await setup();
  assert.equal(adapter.type, 'cng');
  assert.deepEqual(adapter.getLayerIds(), ['c', 'b', 'a']);
});

test('layer state, name, symbol and bounds come from the manager', async () => {
  const { adapter, manager } = await setup(['a', 'img']);
  manager.setOpacity('a', 0.4);
  manager.setVisible('a', false);
  assert.deepEqual(adapter.getLayerState('a'), { visible: false, opacity: 0.4, name: 'Layer A' });
  assert.equal(adapter.getName('a'), 'Layer A');
  assert.equal(adapter.getSymbolType('a'), 'fill');
  assert.equal(adapter.getSymbolType('img'), 'raster');
  assert.deepEqual(adapter.getBounds('a'), [0, 0, 1, 1]);
  assert.equal(adapter.getBounds('img'), null);
  assert.equal(adapter.getLayerState('nope'), null);
  assert.equal(adapter.getName('nope'), 'nope');
});

test('visibility, opacity and removal go through the manager', async () => {
  const { adapter, manager } = await setup();
  adapter.setVisibility('a', false);
  adapter.setOpacity('a', 0.25);
  assert.deepEqual([manager.get('a').visible, manager.get('a').opacity], [false, 0.25]);
  adapter.removeLayer('b');
  assert.deepEqual(manager.list().map((e) => e.id), ['a', 'c']);
});

test('onLayerChange reports add and remove, and its unsubscribe stops it', async () => {
  const { adapter, manager } = await setup(['a']);
  const seen = [];
  const off = adapter.onLayerChange((event, id) => seen.push([event, id]));
  await manager.add(vector('b'));
  manager.setOpacity('b', 0.5); // not an add or a remove: not reported
  manager.remove('a');
  off();
  manager.remove('b');
  assert.deepEqual(seen, [['add', 'b'], ['remove', 'a']]);
});

test('applyPanelOrder makes the manager match the order the panel reports (top-first)', async () => {
  const { manager, map } = await setup();
  applyPanelOrder(manager, ['a', 'c', 'b']); // a on top
  assert.deepEqual(manager.list().map((e) => e.id), ['b', 'c', 'a']);
  assert.deepEqual(map.ours(), ['cng-layer-b', 'cng-layer-c', 'cng-layer-a']);
  applyPanelOrder(manager, ['c', 'b', 'a']); // back to the original
  assert.deepEqual(manager.list().map((e) => e.id), ['a', 'b', 'c']);
});

test('applyPanelOrder ignores ids it does not know, and layers the panel left out stay put relative to each other', async () => {
  const { manager } = await setup();
  applyPanelOrder(manager, ['Background', 'a', 'user-drawn-layer', 'c']); // b not mentioned
  const order = manager.list().map((e) => e.id);
  assert.ok(order.indexOf('a') > order.indexOf('c'), 'a is above c, as reported');
  assert.deepEqual([...order].sort(), ['a', 'b', 'c']);
});

// The basemap slot (Task 1's `role: 'basemap'`): the panel has its own
// "Background" row for it (built from `basemapStyleUrl`, see
// layer-control.js), so telling it about the same layer through the
// adapter would make it a second, removable, fadeable row.

async function setupWithBasemap(ids = ['a', 'b']) {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { geojson: fakeRenderer, cog: fakeRenderer } });
  await manager.add(vector('sat', { title: 'Satellite' }), { role: 'basemap' });
  for (const id of ids) await manager.add(vector(id, { title: `Layer ${id.toUpperCase()}` }));
  return { map, manager, adapter: createControlAdapter(manager) };
}

test('the panel is not told about the basemap entry', async () => {
  const { manager, adapter } = await setupWithBasemap();
  assert.deepEqual(manager.list().map((e) => e.id), ['sat', 'a', 'b']); // the real stack, basemap included
  assert.deepEqual(adapter.getLayerIds(), ['b', 'a']); // the panel's view: basemap omitted
  assert.equal(adapter.getLayerState('sat'), null);
  assert.deepEqual(adapter.getLayerState('a'), { visible: true, opacity: 1, name: 'Layer A' });
});

test('a panel drag cannot move the basemap off the bottom', async () => {
  // REVIEW FOCUS 4: against manager.list() === ['sat', 'a', 'b'], the panel
  // (which never heard of 'sat') reports its own unchanged order top-first.
  const { manager } = await setupWithBasemap();
  applyPanelOrder(manager, ['b', 'a']);
  assert.deepEqual(manager.list().map((e) => e.id), ['sat', 'a', 'b']);

  // A real reorder among the non-basemap layers still lands correctly --
  // this is what the offset in applyPanelOrder's slot arithmetic is for:
  // without it, 'sat' occupying `current[0]` throws off every later index.
  const { manager: manager3 } = await setupWithBasemap(['a', 'b', 'c']);
  applyPanelOrder(manager3, ['a', 'c', 'b']); // a on top, then c, then b
  assert.deepEqual(manager3.list().map((e) => e.id), ['sat', 'b', 'c', 'a']);
  assert.equal(manager3.list()[0].role, 'basemap');
});

test('setBasemapStyleUrl replaces the url the panel was built with', async () => {
  const { manager } = await setupWithBasemap([]);
  const control = new LayerControl({ manager, basemapStyleUrl: 'https://example.org/old.json' });
  assert.equal(control._basemapStyleUrl, 'https://example.org/old.json');

  // The panel does not exist yet (onAdd() never ran): only the stored value changes.
  control.setBasemapStyleUrl('https://example.org/new.json');
  assert.equal(control._basemapStyleUrl, 'https://example.org/new.json');

  // Over the minimal stub layer-control-loader.test.js uses for "the panel":
  // no DOM, just an object standing in for what `_init()` would have built.
  // 0.18.3 has no setter of its own: `basemapStyleUrl` is its own public
  // field, read by its own `fetchBasemapStyle()` at call time -- which only
  // runs again because this calls it by hand. `basemapLayerIds` is left
  // ALONE (review finding 2): the `!basemapLayerIds` guard that once made
  // clearing look necessary is in the panel's `onAdd`, long since run, and
  // `fetchBasemapStyle()` replaces the ids itself on success.
  const fetches = [];
  control._inner = {
    basemapStyleUrl: 'https://example.org/old.json',
    basemapLayerIds: ['layer-a', 'layer-b'], // what the first style populated
    fetchBasemapStyle() {
      fetches.push(this.basemapStyleUrl);
      return Promise.resolve();
    },
  };
  control.setBasemapStyleUrl('https://example.org/newer.json');
  assert.equal(control._inner.basemapStyleUrl, 'https://example.org/newer.json');
  assert.deepEqual(control._inner.basemapLayerIds, ['layer-a', 'layer-b'], 'the working ids are not thrown away before the replacement is known good');
  assert.deepEqual(fetches, ['https://example.org/newer.json']);

  // A version that DOES offer its own setter is used instead -- trusted to
  // do all of the above itself, so nothing here reaches past it.
  const calls = [];
  control._inner = { setBasemapStyleUrl: (url) => calls.push(url) };
  control.setBasemapStyleUrl('https://example.org/newest.json');
  assert.deepEqual(calls, ['https://example.org/newest.json']);
  assert.equal(control._inner.basemapStyleUrl, undefined); // the setter path, not the property one
});

test('setBasemapStyleUrl does not let a rejected refetch escape as an unhandled rejection', async () => {
  const { manager } = await setupWithBasemap([]);
  const control = new LayerControl({ manager, basemapStyleUrl: 'https://example.org/old.json' });

  // `fetchBasemapStyle()` warns and re-throws on a bad response; this
  // method is called fire-and-forget by `createBasemapModel` (it is never
  // awaited), so a rejection here must be caught, not merely delayed.
  control._inner = {
    basemapStyleUrl: 'https://example.org/old.json',
    basemapLayerIds: ['layer-a'],
    fetchBasemapStyle: () => Promise.reject(new Error('404')),
  };
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    assert.doesNotThrow(() => control.setBasemapStyleUrl('https://example.org/broken.json'));
    // Let the rejected promise actually settle before the test ends -- an
    // uncaught one here would otherwise surface as a process-level
    // unhandledRejection, not a thrown error this assertion could catch.
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    console.warn = realWarn;
  }

  // REVIEW FINDING 2: the failure must leave the panel WORKING and must be
  // reported. Before the fix, `basemapLayerIds` had already been set to
  // `null` and stayed there for the life of the page -- so the panel's
  // "Background" row stopped collapsing and every layer of the basemap style
  // (71 for Positron) could be listed as its own row -- and the rejection
  // was swallowed by a bare `.catch(() => {})`, so nothing said why.
  assert.deepEqual(control._inner.basemapLayerIds, ['layer-a'], 'the ids that still describe the style on the map are kept');
  assert.equal(control._inner.basemapStyleUrl, 'https://example.org/old.json', 'and the url is put back beside them, so the pair stays consistent');
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /broken\.json/);
});
