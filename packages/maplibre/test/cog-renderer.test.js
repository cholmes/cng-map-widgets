import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { LayerManager } from '../src/layer-manager.js';
import { cogRenderer, normalizedRescale, stretchFromArray, rescalingCogLayer, cogSupportsStretch, STRETCH_PERCENTILES } from '../src/renderers/cog.js';
import { DECK_REQUIRED_EXPORTS, setDeckModules, clearDeckModules } from '../src/deck-loader.js';
import { createFakeMap, fakeDeckModules } from './helpers/fake-map.js';

// The COG renderer through a real LayerManager, with deck.gl stubbed by a
// COGLayer that records the props it was built with. That the props DRAW is
// experiments/e12-deck-bundle's finding and examples/layers-demo's check.

const URL_A = 'https://example.org/a.tif';
const cog = (id = 'img', url = URL_A) => ({ spec: 'cng-layer/1.0', id, kind: 'cog', source: { url } });
const overlayLayers = (map) => map.controls.find((c) => c.props && 'layers' in c.props).props.layers;

beforeEach(() => {
  clearDeckModules();
  setDeckModules(fakeDeckModules(DECK_REQUIRED_EXPORTS));
});

test('contributes one COGLayer carrying the url, visibility, opacity and slot', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  const entry = await manager.add(cog(), { opacity: 0.6 });
  assert.equal(entry.status, 'ready');
  const [layer] = overlayLayers(map);
  assert.equal(layer.constructor.name, 'COGLayer');
  assert.equal(layer.props.id, 'cng-layer-img');
  assert.equal(layer.props.source, URL_A);
  assert.equal(layer.props.visible, true);
  assert.equal(layer.props.opacity, 0.6);
  assert.equal(layer.props.beforeId, 'labels');
});

// deck.gl diffs layers by id and props: a changed `source` reopens the file.
test('the layer id and source are the same on every rebuild', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  await manager.add(cog());
  const first = overlayLayers(map)[0];
  manager.setOpacity('img', 0.2);
  manager.setVisible('img', false);
  const second = overlayLayers(map)[0];
  assert.notEqual(second, first); // a fresh layer object, as deck.gl expects
  assert.equal(second.props.id, first.props.id);
  assert.equal(second.props.source, first.props.source);
  assert.deepEqual([second.props.opacity, second.props.visible], [0.2, false]);
});

test('a load failure of deck.gl rejects with DECK_LOAD_FAILED and leaves the entry in error', async () => {
  clearDeckModules();
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer }, loadDeck: async () => { const { CngError } = await import('@cngeo/spec'); throw new CngError('offline', 'DECK_LOAD_FAILED'); } });
  await assert.rejects(manager.add(cog()), (e) => e.code === 'DECK_LOAD_FAILED' && e.retryable === true);
  assert.equal(manager.get('img').status, 'error');
  assert.equal(manager.get('img').error.code, 'DECK_LOAD_FAILED');
});

// Found by the Phase 1 review, live: a 404 .tif and a Float32 COG both sat in
// the list as `ready` with nothing drawn and nothing said. deck.gl reports
// "cannot open" and "cannot draw" through the layer's onError, not onTileError.
test('a file deck.gl cannot open or cannot draw turns the layer into an error', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  const errors = [];
  manager.on('error', (e) => errors.push(e));
  await manager.add(cog());
  const handled = overlayLayers(map)[0].props.onError(new Error("Can't draw the source in COGLayer: Inferring render pipeline for non-unsigned integers not yet supported"));
  assert.equal(handled, true, 'returning true tells deck.gl the error was handled');
  const entry = manager.get('img');
  assert.equal(entry.status, 'error');
  assert.equal(entry.error.code, 'LAYER_LOAD_FAILED');
  assert.match(entry.error.message, /non-unsigned integers/);
  assert.equal(errors.length, 1);
  assert.deepEqual(overlayLayers(map), []);
});

test('a tile error is recorded as a note on the layer, not thrown', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  await manager.add(cog());
  overlayLayers(map)[0].props.onTileError(new Error('403 Forbidden'));
  assert.match(manager.get('img').note, /403 Forbidden/);
});

// --- projections and the decode pool ------------------------------------------------

// E12: the first NAIP scene (EPSG:26910) made a request to epsg.io for its
// projection. The definitions have to be in place before a layer opens a file.
test('the cog renderer registers projections before building its first layer', async () => {
  const mods = fakeDeckModules(DECK_REQUIRED_EXPORTS);
  const knownWhenBuilt = [];
  mods.COGLayer = class COGLayer {
    constructor(props) {
      this.props = props;
      this.id = props.id;
      knownWhenBuilt.push(mods.proj4.defs('EPSG:26910'));
    }
  };
  clearDeckModules();
  setDeckModules(mods);
  const manager = new LayerManager(createFakeMap(), { renderers: { cog: cogRenderer } });
  await manager.add(cog());
  assert.ok(knownWhenBuilt.length > 0);
  assert.equal(knownWhenBuilt[0], '+proj=utm +zone=10 +datum=NAD83 +units=m +no_defs');
});

/** Run `body` with a `Worker` global whose instances behave as `behaviour` says. */
async function withWorker(behaviour, body) {
  const had = 'Worker' in globalThis;
  const before = globalThis.Worker;
  const started = [];
  globalThis.Worker = class FakeWorker {
    constructor(url, options) {
      if (behaviour === 'throws') throw new DOMException('Refused to create a worker from blob:', 'SecurityError');
      started.push({ url: String(url), options });
      this.terminated = false;
      queueMicrotask(() => (behaviour === 'starts' ? this.onmessage?.({ data: 1 }) : this.onerror?.(new Event('error'))));
    }
    terminate() {
      this.terminated = true;
    }
  };
  try {
    return await body(started);
  } finally {
    if (had) globalThis.Worker = before;
    else delete globalThis.Worker;
  }
}

test('where a module worker starts from a Blob URL, every layer shares the default worker pool', async () => {
  await withWorker('starts', async (started) => {
    const map = createFakeMap();
    const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
    await manager.add(cog('a'));
    await manager.add(cog('b', 'https://example.org/b.tif'));
    const [a, b] = overlayLayers(map);
    assert.equal(a.props.pool.kind, 'default-worker-pool');
    assert.equal(b.props.pool, a.props.pool, 'one pool for the page');
    assert.equal(started.length, 1, 'probed once, not per layer');
    assert.match(started[0].url, /^blob:/);
    assert.equal(started[0].options.type, 'module');
  });
});

// A page whose Content-Security-Policy forbids `blob:` workers: some browsers
// throw from the constructor, others fire `error` on the worker.
test('where a Blob worker cannot start, layers decode on the main thread instead of drawing nothing', async () => {
  for (const behaviour of ['throws', 'errors']) {
    await withWorker(behaviour, async () => {
      clearDeckModules();
      setDeckModules(fakeDeckModules(DECK_REQUIRED_EXPORTS));
      const map = createFakeMap();
      const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
      const entry = await manager.add(cog());
      assert.equal(entry.status, 'ready');
      const { pool } = overlayLayers(map)[0].props;
      assert.equal(pool.kind, 'decoder-pool', behaviour);
      assert.deepEqual(pool.options, {}, 'no createWorker: DecoderPool then decodes on the main thread');
    });
  }
});

test('with no Worker at all (Node, an old webview) the main-thread pool is used', async () => {
  assert.equal(typeof globalThis.Worker, 'undefined');
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  await manager.add(cog());
  assert.equal(overlayLayers(map)[0].props.pool.kind, 'decoder-pool');
});

test('the pool is the same object on every rebuild, so deck.gl does not see a changed prop', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  await manager.add(cog());
  const first = overlayLayers(map)[0].props.pool;
  manager.setOpacity('img', 0.3);
  assert.equal(overlayLayers(map)[0].props.pool, first);
});

// --- the display range of a file that carries none of its own ------------------
//
// A uint16 band reaches the shader as DN / 65535. A 2016 DigitalGlobe
// panchromatic scene in OpenAerialMap holds DNs around 450-1200, which is
// under 2% of that -- black, on a layer that is `ready` and whose tiles all
// load. These are the three pieces that fix it: the arithmetic, the
// measurement, and the pipeline stage.

test('normalizedRescale: digital numbers become the fraction of the texture range the shader sees', () => {
  assert.deepEqual(normalizedRescale([0, 65535], 16), [0, 1]);
  const [lo, hi] = normalizedRescale([508, 1010], 16);
  assert.ok(Math.abs(lo - 508 / 65535) < 1e-12 && Math.abs(hi - 1010 / 65535) < 1e-12);
  assert.deepEqual(normalizedRescale([0, 255], 8), [0, 1]);
  // Nothing it cannot express.
  assert.equal(normalizedRescale([5, 5], 16), null);
  assert.equal(normalizedRescale([10, 5], 16), null);
  assert.equal(normalizedRescale([0, 100], 32), null);
  assert.equal(normalizedRescale(null, 16), null);
  assert.equal(normalizedRescale([0, 100], NaN), null);
});

test('stretchFromArray: the percentiles of band 0, with nodata left out', () => {
  // 0 is nodata and is most of the tile; the data sits between 500 and 1000.
  const data = new Uint16Array(400);
  for (let i = 0; i < 200; i++) data[i] = 500 + i * 2.5;
  const measured = stretchFromArray({ data, width: 20, height: 20 }, { nodata: 0 });
  assert.ok(measured.range[0] >= 500 && measured.range[0] < 520, `low ${measured.range[0]}`);
  assert.ok(measured.range[1] > 950 && measured.range[1] <= 1000, `high ${measured.range[1]}`);
  assert.equal(measured.valid, 200);
  assert.equal(measured.sampled, 400);
  assert.deepEqual(STRETCH_PERCENTILES, [2, 98]);
});

test('stretchFromArray: band 0 of an interleaved tile, band 0 of a separate one', () => {
  // Pixel-interleaved RGB: band 0 is every third value. Band 1 is 9000s and
  // must not reach the answer.
  const rgb = new Uint16Array(300);
  for (let i = 0; i < 100; i++) {
    rgb[i * 3] = 100 + i;
    rgb[i * 3 + 1] = 9000;
    rgb[i * 3 + 2] = 9000;
  }
  assert.ok(stretchFromArray({ data: rgb, width: 10, height: 10 }, { samplesPerPixel: 3 }).range[1] < 1000);
  // Band-separate: band 0 is the first width*height values.
  const separate = new Uint16Array(200);
  separate.fill(9000);
  for (let i = 0; i < 100; i++) separate[i] = 100 + i;
  assert.ok(stretchFromArray({ data: separate, width: 10, height: 10, layout: 'band-separate' }, { samplesPerPixel: 2 }).range[1] < 1000);
});

test('stretchFromArray: too little data, or a flat tile, measures nothing rather than guessing', () => {
  const empty = new Uint16Array(400); // all nodata
  assert.equal(stretchFromArray({ data: empty, width: 20, height: 20 }, { nodata: 0 }), null);
  const flat = new Uint16Array(400).fill(700);
  assert.equal(stretchFromArray({ data: flat, width: 20, height: 20 }), null); // high === low
  assert.equal(stretchFromArray({ data: new Uint16Array(0), width: 0, height: 0 }), null);
  assert.equal(stretchFromArray(null), null);
});

/** A deck module set whose COGLayer has the private hook the stretch appends through. */
function stretchyDeckModules() {
  const mods = fakeDeckModules(DECK_REQUIRED_EXPORTS);
  const inferred = { module: { name: 'black-is-zero' } };
  class COGLayer {
    constructor(props) {
      this.props = props;
      this.id = props.id;
      this.state = { defaultRenderTile: () => ({ renderPipeline: [inferred] }) };
    }
    _renderTileCallback() {
      return this.props.renderTile ?? this.state.defaultRenderTile;
    }
  }
  COGLayer.defaultProps = {};
  mods.COGLayer = COGLayer;
  mods.gpuModules = { LinearRescale: { name: 'linearRescale' } };
  return { mods, inferred };
}

test('rescalingCogLayer appends the stretch AFTER everything deck.gl inferred, and only when asked', () => {
  const { mods, inferred } = stretchyDeckModules();
  assert.equal(cogSupportsStretch(mods), true);
  const Layer = rescalingCogLayer(mods);
  assert.notEqual(Layer, mods.COGLayer);
  const plain = new Layer({ id: 'x', cngRescale: null });
  assert.deepEqual(plain._renderTileCallback()({}).renderPipeline, [inferred]);
  const stretched = new Layer({ id: 'x', cngRescale: [0.1, 0.4] });
  const pipeline = stretched._renderTileCallback()({}).renderPipeline;
  assert.equal(pipeline.length, 2);
  assert.equal(pipeline[0], inferred, 'the nodata test and the colour expansion still run first');
  assert.deepEqual(pipeline[1], { module: mods.gpuModules.LinearRescale, props: { rescaleMin: 0.1, rescaleMax: 0.4 } });
});

test('a deck.gl-raster without the hook, or without the module, draws as before instead of throwing', () => {
  const { mods } = stretchyDeckModules();
  const renamed = { ...mods, COGLayer: class { constructor(props) { this.props = props; } } };
  assert.equal(cogSupportsStretch(renamed), false);
  assert.equal(rescalingCogLayer(renamed), renamed.COGLayer);
  const noModule = { ...mods, gpuModules: {} };
  assert.equal(cogSupportsStretch(noModule), false);
  assert.equal(rescalingCogLayer(noModule), noModule.COGLayer);
});

/** A stand-in for an opened `COGSource`: the tags, and one overview that answers with a tile. */
function fakeSource({ bits = 16, samplesPerPixel = 1, nodata = 0, data, overviews = 1 } = {}) {
  const tile = { array: { data: data ?? (() => { const a = new Uint16Array(400); for (let i = 0; i < 400; i++) a[i] = 500 + (i % 200) * 2.5; return a; })(), width: 20, height: 20 } };
  const fetched = [];
  const image = { fetchTile: async (x, y, options) => { fetched.push({ x, y, options }); return tile; } };
  return {
    fetched,
    geotiff: {
      cachedPrimaryImageTags: { bitsPerSample: new Uint16Array([bits]), samplesPerPixel, nodata, photometric: 1 },
      overviews: Array.from({ length: overviews }, () => image),
    },
  };
}

/** Add a cog layer with the stretch-capable deck stub and hand its source to the layer. */
async function openedCog(spec, sourceOptions) {
  const { mods } = stretchyDeckModules();
  clearDeckModules();
  setDeckModules(mods);
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: cogRenderer } });
  await manager.add(spec);
  const source = fakeSource(sourceOptions);
  await overlayLayers(map)[0].props.onSourceLoad(source);
  // `examine` ends in ctx.redraw(), which rebuilds the overlay's layers.
  return { map, manager, source, layer: () => overlayLayers(map)[0] };
}

test('a uint16 COG that declares nothing is measured from its smallest overview and says so', async () => {
  const { manager, source, layer } = await openedCog(cog());
  assert.equal(source.fetched.length, 1, 'one tile, of the coarsest level the file publishes');
  assert.deepEqual([source.fetched[0].x, source.fetched[0].y], [0, 0]);
  const [min, max] = layer().props.cngRescale;
  // ~508..~995 of 65535, measured from the tile above.
  assert.ok(min > 500 / 65535 && min < 530 / 65535, `min ${min * 65535}`);
  assert.ok(max > 950 / 65535 && max < 1000 / 65535, `max ${max * 65535}`);
  const note = manager.get('img').note;
  assert.match(note, /Shown at \d+–\d+ \(2nd–98th percentile of [\d,]+ pixels of its smallest overview\)/);
  assert.match(note, /16-bit pixels have no display range of their own/);
});

test('a declared rescale is used as declared, and nothing is read to find it', async () => {
  const { manager, source, layer } = await openedCog({ ...cog(), source: { url: URL_A, rescale: [456, 1174] } });
  assert.deepEqual(source.fetched, [], 'the publisher said what the range is');
  assert.deepEqual(layer().props.cngRescale, [456 / 65535, 1174 / 65535]);
  assert.match(manager.get('img').note, /Shown at 456–1174, the range this scene declares/);
});

test('an 8-bit COG is left exactly as deck.gl drew it: nothing read, nothing stretched, nothing said', async () => {
  const { manager, source, layer } = await openedCog(cog(), { bits: 8 });
  assert.deepEqual(source.fetched, []);
  assert.equal(layer().props.cngRescale, null);
  assert.equal(manager.get('img').note, undefined);
});

test('a file with no overviews, or one measuring nothing, is reported rather than probed or guessed at', async () => {
  const none = await openedCog(cog(), { overviews: 0 });
  assert.equal(none.layer().props.cngRescale, null);
  assert.match(none.manager.get('img').note, /none could be measured from its overviews/);
  const flat = await openedCog(cog(), { data: new Uint16Array(400).fill(700) });
  assert.equal(flat.layer().props.cngRescale, null);
  assert.match(flat.manager.get('img').note, /none could be measured/);
});

test('more than 16 bits a sample is said plainly, not stretched wrongly', async () => {
  const { manager, layer } = await openedCog(cog(), { bits: 32 });
  assert.equal(layer().props.cngRescale, null);
  assert.match(manager.get('img').note, /32-bit samples, which this renderer cannot stretch/);
});
