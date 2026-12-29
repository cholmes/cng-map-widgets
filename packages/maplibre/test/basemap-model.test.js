import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CngError } from '@cngeo/spec';
import { createBasemapModel, basemapStatusOf, PORTOLAN_BASEMAPS } from '../src/basemap-model.js';
import { LayerManager } from '../src/layer-manager.js';
import { DECK_REQUIRED_EXPORTS, setDeckModules, clearDeckModules } from '../src/deck-loader.js';
import { createFakeMap, fakeDeckModules } from './helpers/fake-map.js';

// The model's contract, against a fake map and a real LayerManager with a
// stand-in `cog` renderer -- the same `deckRenderer()` shape
// layer-manager.test.js uses, which is what lets the imagery assertions
// (role, attribution, the `LAYER_UNSUPPORTED` case) exercise real manager
// behaviour rather than a stub's guess at it.

beforeEach(() => {
  clearDeckModules();
  setDeckModules(fakeDeckModules(DECK_REQUIRED_EXPORTS));
});

afterEach(() => {
  clearDeckModules();
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A deck renderer standing in for the real `cog` renderer. */
const deckRenderer = () => (ctx) => ({
  async add() {
    await ctx.deck();
  },
  remove() {},
  setVisible() {},
  setOpacity() {},
  deckLayers: (state, beforeId) => [{ id: `cng-layer-${ctx.slug}`, beforeId, visible: state.visible, opacity: state.opacity }],
});

function setup(options = {}) {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: deckRenderer() } });
  const model = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, ...options });
  return { map, manager, model };
}

/** Resolve pending microtasks -- enough hops for an `await fetch(...)` continuation to run and reach the next `await`. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const urlFor = (id) => PORTOLAN_BASEMAPS.find((b) => b.id === id).styleUrl;

test('a model with no map or no manager is refused, not built', () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: deckRenderer() } });
  assert.throws(
    () => createBasemapModel({ manager, basemaps: PORTOLAN_BASEMAPS }),
    (err) => err.code === 'LAYER_INVALID' && err.context.field === 'map',
  );
  assert.throws(
    () => createBasemapModel({ map, basemaps: PORTOLAN_BASEMAPS }),
    (err) => err.code === 'LAYER_INVALID' && err.context.field === 'manager',
  );
});

test('the initial pick is reported without touching the map', () => {
  const { map, model } = setup({ initial: 'portolan-positron' });
  assert.equal(model.state.current, 'portolan-positron');
  assert.equal(
    map.calls.some(([name]) => name === 'setStyle'),
    false,
  );
});

test('picking a style calls setStyle and reaches ready', async () => {
  const { map, model } = setup({ initial: 'portolan-positron' });
  let resolveFetch;
  globalThis.fetch = () =>
    new Promise((r) => {
      resolveFetch = r;
    });
  const pending = model.select('portolan-dark');
  assert.equal(model.state.status, 'loading');
  resolveFetch({ ok: true, status: 200 });
  await flush();
  assert.equal(map.styleUrl, urlFor('portolan-dark'));
  map.simulateSetStyle();
  const state = await pending;
  assert.equal(state.status, 'ready');
  assert.equal(state.current, 'portolan-dark');
});

test('picking satellite adds its imagery with role basemap, and the credit is exact', async () => {
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async () => ({ ok: true, status: 200 });
  const pending = model.select('satellite');
  await flush();
  map.simulateSetStyle();
  const state = await pending;
  assert.equal(state.status, 'ready');
  const entries = manager.list();
  assert.equal(entries[0].role, 'basemap');
  assert.equal(entries[0].id, 'cng-basemap-imagery');
  const credit = entries[0].attribution.find((a) => a.text === 'Copernicus Sentinel data 2017-2025');
  assert.ok(credit, 'the exact required credit text is on the layer');
});

test('picking a style with no imagery removes the previous imagery layer', async () => {
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async () => ({ ok: true, status: 200 });

  const first = model.select('satellite');
  await flush();
  map.simulateSetStyle();
  await first;
  assert.ok(manager.list().some((e) => e.role === 'basemap'), 'satellite imagery is on the map');

  const second = model.select('portolan-paper');
  await flush();
  map.simulateSetStyle();
  const state = await second;
  assert.equal(state.current, 'portolan-paper');
  assert.ok(
    !manager.list().some((e) => e.role === 'basemap'),
    'the outgoing imagery was removed',
  );
});

test('the satellite note is on the descriptor, readable before it is picked', () => {
  const sat = PORTOLAN_BASEMAPS.find((b) => b.id === 'satellite');
  assert.match(sat.imagery.note, /zoom 9/);
  assert.equal(sat.imagery.sharpToZoom, 9);
});

test('a style that 404s leaves the previous basemap and reports failed', async () => {
  const { map, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  const state = await model.select('portolan-dark');
  assert.equal(state.status, 'failed');
  assert.equal(state.current, 'portolan-positron');
  assert.ok(state.error instanceof CngError);
  assert.equal(
    map.calls.some(([name]) => name === 'setStyle'),
    false,
    '404 never reaches setStyle, which is what leaves the previous basemap in place',
  );
});

test('a superseded select never writes to the state', async () => {
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  const resolvers = new Map();
  globalThis.fetch = (url) =>
    new Promise((resolve) => {
      resolvers.set(String(url), resolve);
    });

  const a = model.select('portolan-dark'); // no imagery
  const b = model.select('satellite'); // has imagery -- and supersedes `a`

  resolvers.get(urlFor('satellite'))({ ok: true, status: 200 });
  await flush();
  assert.equal(map.styleUrl, urlFor('satellite'));
  map.simulateSetStyle();
  await b;

  // `a`'s fetch resolves only now, long after `b` has already landed.
  resolvers.get(urlFor('portolan-dark'))({ ok: true, status: 200 });
  await flush();
  await a;

  assert.equal(model.state.current, 'satellite');
  assert.equal(map.styleUrl, urlFor('satellite'), "the late 'a' resolution never called setStyle again");
  assert.equal(manager.list().filter((e) => e.role === 'basemap').length, 1, "'a' added no imagery layer of its own");
});

test('re-selecting the already-current basemap is a no-op', async () => {
  // The imagery layer this model adds always carries the same fixed id
  // (`cng-basemap-imagery`), and `LayerManager.add()`'s duplicate-id guard
  // runs before its own role-replace logic -- so a second `select('satellite')`
  // that actually re-ran the add would throw `LAYER_INVALID` (duplicate),
  // not replace anything. A no-op is the fix: re-picking what is already
  // current touches neither the map nor the manager.
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async () => ({ ok: true, status: 200 });
  const first = model.select('satellite');
  await flush();
  map.simulateSetStyle();
  await first;

  const callsBefore = map.calls.length;
  const entriesBefore = manager.list().length;
  const state = await model.select('satellite');
  assert.equal(state.current, 'satellite');
  assert.equal(map.calls.length, callsBefore, 'nothing touched the map a second time');
  assert.equal(manager.list().length, entriesBefore, 'no duplicate-id crash, and no duplicate entry');
});

test('satellite on a browser that cannot draw a COG reports failed, not a blank hybrid', async () => {
  const map = createFakeMap();
  clearDeckModules();
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const before = globalThis.document;
  // A browser with no WebGL2 at all: deck.gl would draw nothing, silently.
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    const manager = new LayerManager(map, { renderers: { cog: deckRenderer() }, loadDeck: async () => fakeDeckModules(DECK_REQUIRED_EXPORTS) });
    const model = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, initial: 'portolan-positron' });
    globalThis.fetch = async () => ({ ok: true, status: 200 });
    const pending = model.select('satellite');
    await flush();
    map.simulateSetStyle();
    const state = await pending;
    assert.equal(state.status, 'failed');
    assert.match(state.note ?? '', /imagery/i);
    assert.ok(state.error instanceof CngError);
  } finally {
    if (had) globalThis.document = before;
    else delete globalThis.document;
    clearDeckModules();
  }
});

test('a layerControl is kept in step with the picked style', async () => {
  const layerControl = { lastUrl: null, setBasemapStyleUrl(url) { this.lastUrl = url; } };
  const { map, model } = setup({ initial: 'portolan-positron', layerControl });
  globalThis.fetch = async () => ({ ok: true, status: 200 });
  const pending = model.select('portolan-dark');
  await flush();
  map.simulateSetStyle();
  await pending;
  assert.equal(layerControl.lastUrl, urlFor('portolan-dark'));
});

test('basemapStatusOf turns each status into a line a panel can show', () => {
  assert.equal(basemapStatusOf({ status: 'idle', note: null, error: null }).tone, 'info');
  assert.equal(basemapStatusOf({ status: 'loading', note: null, error: null }).tone, 'info');
  assert.equal(basemapStatusOf({ status: 'ready', note: null, error: null }).tone, 'info');

  const failed = basemapStatusOf({ status: 'failed', note: null, error: new CngError('nope', 'LAYER_LOAD_FAILED') });
  assert.equal(failed.tone, 'error');
  assert.equal(failed.line, 'nope');

  const sat = PORTOLAN_BASEMAPS.find((b) => b.id === 'satellite');
  const ready = basemapStatusOf({ status: 'ready', note: sat.imagery.note, error: null });
  assert.equal(ready.tone, 'info');
  assert.match(ready.line, /zoom 9/);
});
