import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { CngError } from '@cngeo/spec';
import { createBasemapModel, basemapStatusOf, PORTOLAN_BASEMAPS, STYLE_LOAD_SAFETY_MS } from '../src/basemap-model.js';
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

/** Resolve pending microtasks -- enough hops for an `await fetch(...)` / `await response.json()` chain to run and reach the next `await`. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const urlFor = (id) => PORTOLAN_BASEMAPS.find((b) => b.id === id).styleUrl;

/**
 * A minimal, valid-looking style document, tagged with the url it was
 * "fetched" from. `basemap-model.js` now reads and parses the body itself
 * and hands the parsed OBJECT to `map.setStyle()`, not the URL -- so this
 * tag, read back off `map.styleDoc._fetchedFrom`, is how a test still pins
 * which style ended up applied.
 */
const styleDocFor = (url) => ({ version: 8, sources: {}, layers: [], _fetchedFrom: String(url) });

/** `ok: true` with a JSON body, the shape `response.json()` expects. */
const okResponse = (url = '') => ({ ok: true, status: 200, async json() { return styleDocFor(url); } });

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
  globalThis.fetch = (url) =>
    new Promise((r) => {
      resolveFetch = () => r(okResponse(url));
    });
  const pending = model.select('portolan-dark');
  assert.equal(model.state.status, 'loading');
  resolveFetch();
  await flush();
  // `setStyle()` is fire-and-forget: the model has already called it, with
  // the fetched-and-parsed style document, WITHOUT waiting for
  // `style.load`. Asserting that here, before firing the event below, is
  // what pins "fire-and-forget" -- asserting it only after `pending`
  // settles would pass even if the model waited on some promise from
  // `setStyle()` itself, which real MapLibre has none to give.
  assert.equal(map.styleDoc._fetchedFrom, urlFor('portolan-dark'));
  map.simulateSetStyle();
  const state = await pending;
  assert.equal(state.status, 'ready');
  assert.equal(state.current, 'portolan-dark');
});

test('a style that answers 200 with an HTML error page is treated as a failure, not a hang', async () => {
  // REVIEW FOCUS 1 (fix round 1): a host serving an HTML error page under a
  // 200 status -- GitHub Pages and most proxies do this -- passes
  // `response.ok` with no indication anything is wrong. Reading the body as
  // JSON here is what turns it into an ordinary failure instead of a
  // `setStyle()` whose `style.load` would never arrive.
  const { map, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      throw new SyntaxError('Unexpected token < in JSON at position 0');
    },
  });
  const state = await model.select('portolan-dark');
  assert.equal(state.status, 'failed');
  assert.equal(state.current, 'portolan-positron');
  assert.ok(state.error instanceof CngError);
  assert.equal(
    map.calls.some(([name]) => name === 'setStyle'),
    false,
    'an unparseable body never reaches setStyle, which is what leaves the previous basemap in place',
  );
});

test('a generic `error` event during a style swap does not fail the pick -- only `style.load` (or the timeout) does', async () => {
  // Pins the real defect (fix round 2): a cold pick of the satellite
  // basemap failed about 8 times out of 11, even though the style was
  // genuinely on the map, because deck.gl's overlay raises a benign MapLibre
  // `error` event ("Cannot add layer deck-maplibre-layer-group-before:...
  // before non-existing layer") while re-adding itself during the swap, and
  // an earlier version of this code treated ANY `error` event as "could not
  // be applied" and failed the pick outright -- before `style.load`, which
  // still followed moments later, ever got a chance to resolve it the right
  // way. `style` is already a fetched, parsed JSON object by the time
  // `setStyle()` is called, so nothing about the fetch/parse failure modes
  // this listener was originally added for can surface as this event; it is
  // just noise `select()` must not react to.
  const { map, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);
  const pending = model.select('portolan-dark');
  await flush();
  assert.equal(map.styleDoc._fetchedFrom, urlFor('portolan-dark'), 'setStyle was reached');
  map.fire('error', { error: new Error('Cannot add layer deck-maplibre-layer-group-before:cng-layer-0 before non-existing layer') });
  map.simulateSetStyle();
  const state = await pending;
  assert.equal(state.status, 'ready');
  assert.equal(state.current, 'portolan-dark');
});

test('a style accepted by setStyle but for which style.load (and no error) ever fires times out as failed, not an unsettled promise', async () => {
  // The timeout is now the ONLY backstop for a `style.load` that never
  // arrives -- there is no longer an `error` listener to fall back on --
  // so it needs its own coverage. `mock.timers` fast-forwards past
  // `STYLE_LOAD_SAFETY_MS` without the test itself waiting a minute.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { map, model } = setup({ initial: 'portolan-positron' });
    globalThis.fetch = async (url) => okResponse(url);
    const pending = model.select('portolan-dark');
    await flush();
    assert.equal(map.styleDoc._fetchedFrom, urlFor('portolan-dark'), 'setStyle was reached -- the failure is the timeout backstop, not the fetch');
    mock.timers.tick(STYLE_LOAD_SAFETY_MS);
    const state = await pending;
    assert.equal(state.status, 'failed');
    // `current` is the NEW id, not the old one: `setStyle()` was already
    // called with Dark's document, so Dark is what the map is showing. Only
    // the WAIT failed. See the next test for what the old behaviour cost.
    assert.equal(state.current, 'portolan-dark');
    assert.ok(state.error instanceof CngError);
  } finally {
    mock.timers.reset();
  }
});

test("a style-load timeout names the basemap now on the map, not the one it replaced", async () => {
  // REVIEW FINDING 1. By the time the timeout fires, `select()` has removed
  // the outgoing satellite imagery AND handed Dark's style to `setStyle()`.
  // Reporting `current: 'satellite'` there left the button and the checked
  // row naming a basemap with no imagery under it and no style of its own on
  // the map -- and made the next pick of either style wrong. Before the fix
  // this asserted `'satellite'`: the first assertion below failed, the
  // imagery one passed (the removal was always unconditional).
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { map, manager, model } = setup({ initial: 'portolan-positron' });
    globalThis.fetch = async (url) => okResponse(url);

    const first = model.select('satellite');
    await flush();
    map.simulateSetStyle();
    await first;
    assert.ok(manager.list().some((e) => e.id === 'cng-basemap-imagery'), 'satellite imagery is on the map');

    // Now Dark, whose `style.load` never arrives.
    const pending = model.select('portolan-dark');
    await flush();
    assert.equal(map.styleDoc._fetchedFrom, urlFor('portolan-dark'), 'Dark is what setStyle was given');
    mock.timers.tick(STYLE_LOAD_SAFETY_MS);
    const state = await pending;

    assert.equal(state.status, 'failed');
    assert.equal(state.current, 'portolan-dark', 'the chooser names what is on the map, not what it replaced');
    assert.equal(state.note, null, "and Dark's note, not the satellite's");
    assert.ok(
      !manager.list().some((e) => e.id === 'cng-basemap-imagery'),
      'the satellite imagery really is gone -- which is why leaving `current` on it was a lie',
    );
  } finally {
    mock.timers.reset();
  }
});

test('picking satellite adds its imagery with role basemap, and the credit is exact', async () => {
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);
  const pending = model.select('satellite');
  await flush();
  // Pinning the ORDER, not just the end state (fix round 1, item 3): the
  // imagery must not appear on the manager until AFTER `style.load` fires,
  // since `setStyle()` would otherwise drop it along with everything else
  // the manager did not just re-add. Asserting only after `pending` settles
  // would pass under the wrong order too, since the manager entry would be
  // there either way by then.
  assert.ok(
    !manager.list().some((e) => e.role === 'basemap'),
    'no imagery yet -- the style has not loaded',
  );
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
  globalThis.fetch = async (url) => okResponse(url);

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

test("a pick leaves a basemap the HOST added alone: only the model's own imagery id is removed", async () => {
  // REVIEW FINDING 4. `LayerManager.add`'s docs invite a host to add a
  // basemap of its own with `{ role: 'basemap' }`. `select()` used to remove
  // "whatever holds role: 'basemap'", so the first pick of a style with no
  // imagery deleted it and put nothing back. Before the fix the last
  // assertion failed.
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);
  await manager.add({ spec: 'cng-layer/1.0', id: 'house-basemap', title: "the host's own", kind: 'cog', source: { url: 'https://example.org/base.tif' }, attribution: [] }, { role: 'basemap' });

  const pending = model.select('portolan-dark');
  await flush();
  map.simulateSetStyle();
  await pending;

  assert.ok(manager.list().some((e) => e.id === 'house-basemap'), "the host's own basemap is still on the map");
});

test("destroy() takes the model's own imagery off the map, not just its listeners", async () => {
  // REVIEW FINDING 8. The adapter keeps a `role: 'basemap'` entry out of the
  // panel's rows, so a satellite COG left behind by a destroyed model is on
  // the map, in no row, with no model left to remove it -- and goes on
  // reading tiles on every pan. Before the fix this assertion failed.
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);
  const pending = model.select('satellite');
  await flush();
  map.simulateSetStyle();
  await pending;
  assert.ok(manager.list().some((e) => e.id === 'cng-basemap-imagery'));

  model.destroy();
  assert.ok(!manager.list().some((e) => e.id === 'cng-basemap-imagery'), 'the imagery went with the model');
});

test('destroy() after the manager is already gone does not throw', () => {
  const { manager, model } = setup({ initial: 'satellite' });
  manager.destroy();
  assert.doesNotThrow(() => model.destroy());
});

test('an idle model shows the note of the style it was told is already on the map', () => {
  // REVIEW FINDING 5, the documented half: `basemapStatusOf` returned '' for
  // 'idle', so a note set at construction was never shown until a pick.
  // `initial: 'satellite'` is itself documented as valid only where the HOST
  // added that imagery -- the model never adds it from the constructor.
  const { model } = setup({ initial: 'satellite' });
  assert.equal(model.state.status, 'idle');
  assert.match(basemapStatusOf(model.state).line, /zoom 9/);
  assert.equal(basemapStatusOf({ status: 'idle', note: null, error: null }).line, '');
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
      resolvers.set(String(url), () => resolve(okResponse(url)));
    });

  const a = model.select('portolan-dark'); // no imagery
  const b = model.select('satellite'); // has imagery -- and supersedes `a`

  resolvers.get(urlFor('satellite'))();
  await flush();
  assert.equal(map.styleDoc._fetchedFrom, urlFor('satellite'));
  map.simulateSetStyle();
  await b;

  // `a`'s fetch resolves only now, long after `b` has already landed.
  resolvers.get(urlFor('portolan-dark'))();
  await flush();
  await a;

  assert.equal(model.state.current, 'satellite');
  assert.equal(map.styleDoc._fetchedFrom, urlFor('satellite'), "the late 'a' resolution never called setStyle again");
  assert.equal(manager.list().filter((e) => e.role === 'basemap').length, 1, "'a' added no imagery layer of its own");
});

test('a select superseded while its IMAGERY is still adding never writes to the state', async () => {
  // The test above supersedes at the fetch stage, which every `stale()`
  // check in `select()` already covered. This one supersedes at the LAST
  // await -- `manager.add()` of the satellite's COG -- which is the longest
  // one and the only one that was missing a check: on a page whose only
  // deck-drawn layer is the satellite basemap, that add loads the deck.gl
  // bundle too, so the window is seconds wide, not microseconds. Without
  // the guard the state ended up `{ current: 'satellite', status: 'ready',
  // note: 'Overview mosaic…' }` written AFTER Dark's style was already on
  // the map, with no imagery anywhere -- and because `select()`
  // short-circuits on `id === current && status === 'ready'`, picking
  // Satellite again then did nothing for ever.
  const map = createFakeMap();
  let releaseAdd;
  const held = new Promise((resolve) => {
    releaseAdd = resolve;
  });
  const manager = new LayerManager(map, {
    renderers: {
      cog: (ctx) => ({
        async add() {
          await held; // stands in for the deck bundle load + the COG's first reads
          await ctx.deck();
        },
        remove() {},
        setVisible() {},
        setOpacity() {},
        deckLayers: (state, beforeId) => [{ id: `cng-layer-${ctx.slug}`, beforeId, visible: state.visible, opacity: state.opacity }],
      }),
    },
  });
  const model = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);

  const a = model.select('satellite');
  await flush();
  map.simulateSetStyle(); // satellite's style lands; its imagery add is now held
  await flush();
  assert.equal(manager.list().some((e) => e.role === 'basemap'), true, 'the held add is in the stack already');

  const b = model.select('portolan-dark'); // supersedes `a`, and has no imagery of its own
  await flush();
  map.simulateSetStyle();
  const second = await b;
  assert.equal(second.current, 'portolan-dark');

  releaseAdd(); // `a`'s imagery add resolves only now, long after `b` landed
  await flush();
  await a;

  assert.equal(model.state.current, 'portolan-dark', "the superseded satellite pick did not claim to be current");
  assert.equal(model.state.status, 'ready');
  assert.equal(model.state.note, null, 'and did not leave the satellite note on a Dark map');
  assert.equal(map.styleDoc._fetchedFrom, urlFor('portolan-dark'));
  assert.equal(manager.list().filter((e) => e.role === 'basemap').length, 0, "the abandoned add left no imagery layer behind");

  // The state being honest is what keeps the chooser usable: picking
  // Satellite again must actually re-run, not hit the already-current no-op.
  const retry = model.select('satellite');
  await flush();
  assert.equal(model.state.status, 'loading', 'satellite is selectable again');
  map.simulateSetStyle();
  await retry;
});

test('destroy() mid-switch drops the style.load listener, not just the writes', async () => {
  // `destroyed = true` already made every `stale()` check true, so nothing
  // was ever written after a `destroy()`. What stayed behind was the wait
  // itself: the `style.load` listener and the `STYLE_LOAD_SAFETY_MS` timer
  // were torn down only inside the promise's own `finish()`, so a model
  // destroyed during a pick held both for up to a minute. `timer.unref()`
  // covers Node; a browser has no equivalent.
  const { map, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);
  // The manager keeps a `style.load` listener of its own, so what this
  // measures is the model's one: the delta either side of the pick.
  const base = map.listenerCount('style.load');
  const pending = model.select('portolan-dark');
  await flush();
  assert.equal(map.listenerCount('style.load'), base + 1, 'the wait is attached');
  model.destroy();
  assert.equal(map.listenerCount('style.load'), base, 'and destroy() drops it');
  const state = await pending;
  assert.equal(state.current, 'portolan-positron', 'the abandoned pick still wrote nothing');
});

test('re-selecting the already-current basemap is a no-op', async () => {
  // The imagery layer this model adds always carries the same fixed id
  // (`cng-basemap-imagery`), and `LayerManager.add()`'s duplicate-id guard
  // runs before its own role-replace logic -- so a second `select('satellite')`
  // that actually re-ran the add would throw `LAYER_INVALID` (duplicate),
  // not replace anything. A no-op is the fix: re-picking what is already
  // current, and already `'ready'`, touches neither the map nor the manager.
  const { map, manager, model } = setup({ initial: 'portolan-positron' });
  globalThis.fetch = async (url) => okResponse(url);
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

function withNoWebgl2(fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const before = globalThis.document;
  // A browser with no WebGL2 at all: deck.gl would draw nothing, silently.
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  return (async () => {
    try {
      return await fn();
    } finally {
      if (had) globalThis.document = before;
      else delete globalThis.document;
      clearDeckModules();
    }
  })();
}

test('satellite on a browser that cannot draw a COG reports failed, not a blank hybrid', () =>
  withNoWebgl2(async () => {
    clearDeckModules();
    const map = createFakeMap();
    const manager = new LayerManager(map, { renderers: { cog: deckRenderer() }, loadDeck: async () => fakeDeckModules(DECK_REQUIRED_EXPORTS) });
    const model = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, initial: 'portolan-positron' });
    globalThis.fetch = async (url) => okResponse(url);
    const pending = model.select('satellite');
    await flush();
    map.simulateSetStyle();
    const state = await pending;
    assert.equal(state.status, 'failed');
    assert.equal(state.current, 'satellite', 'the style DID load -- current must say so even though the imagery failed');
    assert.match(state.note ?? '', /imagery/i);
    assert.ok(state.error instanceof CngError);
  }));

test('after an imagery failure, picking a different basemap is not blocked', () =>
  withNoWebgl2(async () => {
    // REVIEW FOCUS 2 (fix round 1): `current` moving to the failed pick's id
    // (pinned above) is only half the fix -- the other half is that
    // recovery must still work. Before this fix, `current` stayed on the
    // OLD basemap after an imagery failure, so re-picking that old basemap
    // hit the `id === state.current` no-op guard and did nothing: the user
    // was stuck looking at a blank hybrid overlay with no way back.
    clearDeckModules();
    const map = createFakeMap();
    const manager = new LayerManager(map, { renderers: { cog: deckRenderer() }, loadDeck: async () => fakeDeckModules(DECK_REQUIRED_EXPORTS) });
    const model = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, initial: 'portolan-positron' });
    globalThis.fetch = async (url) => okResponse(url);

    const first = model.select('satellite');
    await flush();
    map.simulateSetStyle();
    const failedState = await first;
    assert.equal(failedState.status, 'failed');
    assert.equal(failedState.current, 'satellite');

    const callsBefore = map.calls.filter(([name]) => name === 'setStyle').length;
    const second = model.select('portolan-positron');
    await flush();
    map.simulateSetStyle();
    const state = await second;
    const callsAfter = map.calls.filter(([name]) => name === 'setStyle').length;
    assert.equal(state.status, 'ready');
    assert.equal(state.current, 'portolan-positron');
    assert.ok(callsAfter > callsBefore, 'select(previousId) must call setStyle again, not no-op');
  }));

test('a layerControl is kept in step with the picked style', async () => {
  const layerControl = { lastUrl: null, setBasemapStyleUrl(url) { this.lastUrl = url; } };
  const { map, model } = setup({ initial: 'portolan-positron', layerControl });
  globalThis.fetch = async (url) => okResponse(url);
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
