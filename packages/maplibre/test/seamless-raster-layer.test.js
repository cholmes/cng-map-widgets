// The seamless raster layer on a map: which tiers are in the LayerManager at
// which zoom, one read serving two tiers, the budget refusal, and the
// "now showing source data" state.
//
// The map is `createFakeMap` (an ordered style, real `addLayer`/`moveLayer`)
// and the search is a stub in `ImagerySearch`'s shape -- which is also how
// `imagery-search-model.js` is tested, and the reason that object is injected
// rather than imported.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeMap, fakeDeckModules } from './helpers/fake-map.js';
import { LayerManager } from '../src/layer-manager.js';
import { createSelectionStore } from '../src/selection-store.js';
import { createSeamlessRasterLayer } from '../src/seamless-raster-layer.js';
import { DECK_REQUIRED_EXPORTS } from '../src/deck-loader.js';
import '../src/index.js'; // registers the built-in renderers

const BOUNDS = { toArray: () => [[-1, 50], [1, 52]] };

/** A ladder like the one `seamlessTiers` builds for FTW 2024 with no tiles service. */
function ladder(overrides = {}) {
  return {
    id: 'ftw-raster-2024',
    title: 'FTW 2024',
    collectionUrl: 'https://example.org/collection.json',
    mosaic: { overlap: false, asset: 'data', sliceProperty: null, sliceType: 'integer', series: 'ftw', slices: [2023, 2024] },
    selection: { slice: 2024, sort: { by: 'datetime', order: 'desc' }, where: [] },
    zooms: { native: 16, item: 10, footprint: 7 },
    seamless: false,
    skipped: [],
    attribution: [{ text: 'FTW', shareAlike: false }],
    tiers: [
      {
        tier: 'overview',
        source: 'cog',
        minzoom: 0,
        maxzoom: 10,
        why: 'overview',
        spec: {
          spec: 'cng-layer/1.0',
          id: 'ftw-raster-2024:overview',
          title: 'overview',
          kind: 'cog',
          source: { url: 'https://example.org/overview.tif' },
          attribution: [],
        },
      },
      { tier: 'footprints', source: 'mirror', minzoom: 7, maxzoom: 22, why: 'footprints', items: { url: 'https://example.org/items.parquet', kind: 'parquet' }, budget: { maxRowGroups: 64, limit: 2000 } },
      { tier: 'items', source: 'items', minzoom: 10, maxzoom: 22, why: 'items', items: { url: 'https://example.org/items.parquet', kind: 'parquet' }, maxItems: 2, asset: 'data' },
    ],
    ...overrides,
  };
}

/** A stub in `ImagerySearch`'s shape. `rowGroups` is what its plan reports. */
function fakeSearch({ scenes = [], rowGroups = 1 } = {}) {
  const calls = [];
  let cancelled = false;
  return {
    calls,
    get cancelled() {
      return cancelled;
    },
    profile: { id: 'ftw-raster-2024', displayAsset: 'data', table: { geometryColumn: 'geometry' } },
    async warm() {},
    cancel() {
      cancelled = true;
    },
    async search(query) {
      calls.push(query);
      query.onPlan?.({ files: { total: 1, selected: 1 }, rowGroups: { total: rowGroups, selected: rowGroups }, prune: [], requests: 1 });
      if (cancelled) return { scenes: [], truncated: false, matched: 0, partial: false, plan: null };
      return { scenes, truncated: false, matched: scenes.length, partial: false, plan: null };
    },
    async layerSpecFor(scene) {
      return {
        spec: 'cng-layer/1.0',
        id: `ftw-raster-2024:${scene.id}`,
        title: scene.id,
        kind: 'cog',
        source: { url: `https://example.org/${scene.id}.tif` },
        attribution: [],
      };
    },
  };
}

const scene = (id, box) => ({ id, datetime: '2024-06-01T00:00:00Z', bbox: box, geometry: null, properties: {}, thumbnail: null, self: `https://example.org/items/${id}.json` });

function setup(options = {}) {
  const map = createFakeMap();
  map.getZoom = () => options.zoom ?? 4;
  map.getBounds = () => BOUNDS;
  const manager = new LayerManager(map, { loadDeck: async () => fakeDeckModules(DECK_REQUIRED_EXPORTS) });
  const store = createSelectionStore({ sliceProperty: options.sliceProperty ?? null, slice: 2024, slices: [2023, 2024] });
  const search = options.search ?? fakeSearch(options);
  const layer = createSeamlessRasterLayer({ map, manager, plan: options.plan ?? ladder(), store, search, ...options.layerOptions });
  return { map, manager, store, search, layer, setZoom: (z) => (map.getZoom = () => z) };
}

test('it needs a map, a manager, a plan and a store', () => {
  assert.throws(() => createSeamlessRasterLayer({}), /map, manager, plan, store/);
});

test('at low zoom only the overview is on the map, and nothing is read', async () => {
  const { manager, search, layer } = setup({ zoom: 4 });
  await layer.start();
  await manager.settled();
  assert.deepEqual(manager.list().map((e) => e.id), ['ftw-raster-2024:overview']);
  assert.equal(search.calls.length, 0, 'no tier that reads the mirror is in play');
  assert.deepEqual(layer.state.tiers, ['overview']);
  assert.equal(layer.state.showing.source, false);
  assert.match(layer.state.showing.line, /overview/);
  layer.destroy();
});

test('crossing into the footprint tier reads once and draws footprints', async () => {
  const { manager, search, layer, map, setZoom } = setup({ zoom: 4, scenes: [scene('a', [-1, 50, 0, 51]), scene('b', [0, 51, 1, 52])] });
  await layer.start();
  await manager.settled();
  assert.equal(search.calls.length, 0);
  setZoom(8);
  map.fire('moveend');
  await manager.settled();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(search.calls.length, 1);
  // One read, with the selection's own order and the geometry-less projection.
  assert.equal(search.calls[0].footprints, 'bbox');
  assert.deepEqual(search.calls[0].sort, { by: 'datetime', order: 'desc' });
  assert.equal(search.calls[0].limit, 2000);
  const ids = manager.list().map((e) => e.id);
  assert.equal(ids.includes('cng-seamless:ftw-raster-2024:footprints'), true);
  assert.equal(layer.state.footprints, 2);
  // A footprint with no geometry is drawn from its bbox -- which is the whole
  // point of reading the covering instead of the geometry column.
  const source = manager.list().find((e) => e.id === 'cng-seamless:ftw-raster-2024:footprints').spec.source.data;
  assert.equal(source.features.length, 2);
  assert.equal(source.features[0].geometry.type, 'Polygon');
  layer.destroy();
});

test('the item tier draws the scenes in view, capped, and says it is source data', async () => {
  const scenes = [scene('a', [-1, 50, 0, 51]), scene('b', [0, 51, 1, 52]), scene('c', [0, 50, 1, 51])];
  const { manager, search, layer } = setup({ zoom: 12, scenes });
  await layer.start();
  await manager.settled();
  // ONE read serves both the footprint and the item tier.
  assert.equal(search.calls.length, 1);
  const ids = manager.list().map((e) => e.id);
  assert.deepEqual(ids.filter((id) => id.includes(':item:')), ['cng-seamless:ftw-raster-2024:item:a', 'cng-seamless:ftw-raster-2024:item:b']);
  assert.equal(layer.state.items.length, 2, 'the cap is 2 in this ladder');
  assert.equal(layer.state.showing.source, true);
  assert.match(layer.state.showing.line, /Showing source data: 2 images/);
  // The per-scene link the host renders beside it.
  assert.equal(layer.state.items[0].href, 'https://example.org/items/a.json');
  layer.destroy();
});

test('zooming back out takes the item layers off again', async () => {
  const { manager, layer, setZoom, map } = setup({ zoom: 12, scenes: [scene('a', [-1, 50, 0, 51])] });
  await layer.start();
  await manager.settled();
  assert.equal(manager.list().some((e) => e.id.includes(':item:')), true);
  setZoom(4);
  map.fire('moveend');
  await manager.settled();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(manager.list().map((e) => e.id), ['ftw-raster-2024:overview']);
  assert.deepEqual(layer.state.items, []);
  layer.destroy();
});

test('a read whose plan is over budget is refused BEFORE a row is read', async () => {
  // The plan is the only thing that says a read's size in advance, and
  // `onPlan` arrives before any row: a cancel there costs the footer only.
  const { manager, search, layer } = setup({ zoom: 12, rowGroups: 900, scenes: [scene('a', [-1, 50, 0, 51])] });
  await layer.start();
  await manager.settled();
  assert.equal(search.cancelled, true);
  assert.equal(layer.state.status, 'over-budget');
  assert.match(layer.state.refused, /900 row groups.*over the 64 this tier allows/);
  assert.deepEqual(layer.state.scenes, []);
  assert.equal(manager.list().some((e) => e.id.includes('footprints')), false);
  layer.destroy();
});

test('an overlap:true collection draws ONE scene: the pick, else the first in order', async () => {
  // "selection is the whole problem" -- `mosaic:default.sortby` has already
  // put the right one first, and the reader can choose another.
  const scenes = [scene('a', [-1, 50, 0, 51]), scene('b', [0, 51, 1, 52])];
  const plan = ladder({ mosaic: { ...ladder().mosaic, overlap: true } });
  const { manager, store, layer } = setup({ zoom: 12, scenes, plan });
  await layer.start();
  await manager.settled();
  assert.deepEqual(layer.state.items.map((i) => i.id), ['a']);
  store.select('b');
  await manager.settled();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(layer.state.items.map((i) => i.id), ['b']);
  layer.destroy();
});

test('a new selection re-reads; a hover does not', async () => {
  const { manager, search, store, layer } = setup({ zoom: 12, scenes: [scene('a', [-1, 50, 0, 51])] });
  await layer.start();
  await manager.settled();
  assert.equal(search.calls.length, 1);
  store.hover('a');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(search.calls.length, 1, 'hovering reads nothing');
  store.setTime({ start: '2024-01-01' });
  await manager.settled();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(search.calls.length, 2);
  assert.deepEqual(search.calls[1].time, { start: '2024-01-01', closed: '[)' });
  layer.destroy();
});

test('a pan inside one tier that does not move the view reads nothing again', async () => {
  const { manager, search, layer, map } = setup({ zoom: 12, scenes: [scene('a', [-1, 50, 0, 51])] });
  await layer.start();
  await manager.settled();
  map.fire('moveend');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(search.calls.length, 1);
  layer.destroy();
});

test('a server mosaic ladder puts ONE raster source on the map and reads nothing', async () => {
  // The wall-to-wall class: no deck.gl, no mirror reads, no tier switching.
  const plan = ladder({
    seamless: true,
    tiers: [
      {
        tier: 'mosaic',
        source: 'server',
        minzoom: 0,
        maxzoom: 16,
        why: 'one server-rendered mosaic',
        spec: {
          spec: 'cng-layer/1.0',
          id: 'ftw-raster-2024:mosaic',
          title: 'mosaic',
          kind: 'raster-tiles',
          source: { tiles: ['https://tiles.example.org/raster/x/natural/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 0, maxzoom: 16 },
          attribution: [],
        },
      },
    ],
  });
  const { map, manager, search, layer, setZoom } = setup({ zoom: 3, plan });
  await layer.start();
  await manager.settled();
  assert.deepEqual(manager.list().map((e) => e.id), ['ftw-raster-2024:mosaic']);
  assert.equal(search.calls.length, 0);
  // A plain MapLibre raster source: the deck.gl overlay was never created.
  assert.equal(map.sourceIds().some((id) => id.endsWith('--raster')), true);
  assert.equal(manager.deckLayers().length, 0);
  assert.equal(layer.state.showing.tier, 'mosaic');
  assert.equal(layer.state.showing.source, false);
  setZoom(16);
  map.fire('moveend');
  await manager.settled();
  assert.equal(layer.state.showing.source, true, 'at its native ceiling the mosaic IS the source data');
  layer.destroy();
});

test('setPlan swaps one slice collection for another and takes the old layers off', async () => {
  const { manager, layer } = setup({ zoom: 4 });
  await layer.start();
  await manager.settled();
  assert.deepEqual(manager.list().map((e) => e.id), ['ftw-raster-2024:overview']);
  const next = ladder({ id: 'ftw-raster-2023', tiers: ladder().tiers.map((t) => (t.spec ? { ...t, spec: { ...t.spec, id: 'ftw-raster-2023:overview' } } : t)) });
  await layer.setPlan(next);
  await manager.settled();
  assert.deepEqual(manager.list().map((e) => e.id), ['ftw-raster-2023:overview']);
  layer.destroy();
});

test('the slice switcher says whether a switch needs another collection', async () => {
  const { layer } = setup({ zoom: 4 });
  // FTW is a series of slice collections: the slice IS the collection, and
  // fetching another is the host's job.
  assert.deepEqual(layer.slices(), { property: null, type: 'integer', series: 'ftw', values: [2023, 2024], selected: 2024, needsNewCollection: true });
  const sliced = setup({ zoom: 4, plan: ladder({ mosaic: { ...ladder().mosaic, sliceProperty: 'naip:year', series: null } }) });
  assert.equal(sliced.layer.slices().needsNewCollection, false);
  layer.destroy();
  sliced.layer.destroy();
});

test('destroy takes off every layer it owns and leaves the reader\'s alone', async () => {
  const { manager, layer } = setup({ zoom: 12, scenes: [scene('a', [-1, 50, 0, 51])] });
  await layer.start();
  await manager.settled();
  await manager.add({
    spec: 'cng-layer/1.0',
    id: 'a-layer-the-reader-added',
    title: 'theirs',
    kind: 'geojson',
    source: { data: { type: 'FeatureCollection', features: [] } },
    attribution: [],
  });
  layer.destroy();
  await manager.settled();
  assert.deepEqual(manager.list().map((e) => e.id), ['a-layer-the-reader-added']);
  assert.equal(layer.destroyed, true);
});

test('a mirror tier with no search says so instead of failing silently', async () => {
  const map = createFakeMap();
  map.getZoom = () => 12;
  map.getBounds = () => BOUNDS;
  const manager = new LayerManager(map, { loadDeck: async () => fakeDeckModules(DECK_REQUIRED_EXPORTS) });
  const layer = createSeamlessRasterLayer({ map, manager, plan: ladder(), store: createSelectionStore({}) });
  await layer.start();
  assert.equal(layer.state.status, 'error');
  assert.match(String(layer.state.error?.message), /no search was given/);
  layer.destroy();
});

test('a second moveend for the SAME view does not orphan the read in flight', async () => {
  // MapLibre fires `moveend` more than once for one movement. The first
  // version of this layer bumped a generation on every sync, so the second
  // one invalidated the read the first had started -- and then skipped
  // re-reading, because the key said that view was already answered. The
  // footprints never arrived and the state said `ready`. Caught on a real
  // map; this is that case with the timing made explicit.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const base = fakeSearch({ scenes: [scene('a', [-1, 50, 0, 51])] });
  const search = { ...base, async search(query) {
    await held;
    return base.search(query);
  } };
  const { manager, layer, map } = setup({ zoom: 12, search });
  const started = layer.start();
  await new Promise((r) => setTimeout(r, 0));
  map.fire('moveend'); // the second one, while the first read is in flight
  map.fire('moveend');
  release();
  await started;
  await manager.settled();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(layer.state.footprints, 1);
  assert.equal(layer.state.items.length, 1);
  assert.equal(layer.state.status, 'ready');
  assert.equal(search.calls.length, 1, 'and it still only read once');
  layer.destroy();
});

test('a scene that fails to resolve is reported, and the report goes away when it stops failing', async () => {
  // `state.error` is what a host shows. Leaving the last one set meant a
  // healthy map reporting a scene that failed three views ago.
  let failing = true;
  const base = fakeSearch({ scenes: [scene('a', [-1, 50, 0, 51])] });
  const search = { ...base, async layerSpecFor(s) {
    if (failing) throw new Error('that asset is not where the item says');
    return base.layerSpecFor(s);
  } };
  const { manager, layer, map, setZoom } = setup({ zoom: 12, search });
  await layer.start();
  await manager.settled();
  assert.match(String(layer.state.error?.message), /not where the item says/);
  assert.deepEqual(layer.state.items, [], 'and nothing was drawn for it');

  failing = false;
  setZoom(12.5); // a different view, so the read is not deduped
  map.fire('moveend');
  await manager.settled();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(layer.state.error, undefined, 'the stale error is cleared');
  assert.equal(layer.state.items.length, 1);
  layer.destroy();
});

test('a tier whose own layer will not load is one tier missing, not an unhandled rejection', async () => {
  // `sync` is called as `void sync(...)` from the map's events, so a
  // rejection here goes nowhere a host can see it -- and in Node it takes
  // the process down.
  const rejections = [];
  const onUnhandled = (e) => rejections.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { map, manager, layer } = setup({ zoom: 4 });
    const add = manager.add.bind(manager);
    manager.add = async (spec) => {
      if (spec.kind === 'cog') throw new Error('the overview COG would not open');
      return add(spec);
    };
    await layer.start();
    await manager.settled();
    assert.match(String(layer.state.error?.message), /would not open/);
    assert.deepEqual(layer.state.tiers, ['overview'], 'the ladder still says what it wanted');

    // And the same through the map's own event path, which awaits nothing.
    map.fire('moveend');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(rejections, []);
    layer.destroy();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a footprint layer that will not add is reported, and the count is not a lie', async () => {
  const { manager, layer } = setup({ zoom: 8, scenes: [scene('a', [-1, 50, 0, 51]), scene('b', [0, 51, 1, 52])] });
  const add = manager.add.bind(manager);
  manager.add = async (spec) => {
    if (spec.kind === 'geojson') throw new Error('the footprints would not draw');
    return add(spec);
  };
  await layer.start();
  await manager.settled();
  assert.match(String(layer.state.error?.message), /would not draw/);
  assert.equal(layer.state.footprints, 0, 'nothing is on the map, so nothing is counted');
  layer.destroy();
});
