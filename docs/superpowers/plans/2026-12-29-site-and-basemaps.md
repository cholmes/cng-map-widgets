# Portolan basemaps, a basemap chooser, and a widget-first site — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put every demo on a Portolan basemap, ship a basemap chooser (satellite included) as a widget in `@cngeo/maplibre`, and rebuild the site so the widgets are the first thing on it.

**Architecture:** A `role: 'basemap'` slot in `LayerManager` pins one entry to index 0 and anchors its deck layer beneath the whole style. `createBasemapModel()` holds the style list and the current pick and is testable in Node; `BasemapControl` is a thin view over it, matching `createIcebergModel`/`IcebergControl`. Satellite is one chooser entry that does two things when picked: `map.setStyle()` with the hybrid overlay, plus a `cog` layer of the Sentinel-2 quarterly mosaic beneath it.

**Tech Stack:** Vanilla ES modules, no build step. MapLibre GL, deck.gl + deck.gl-raster (via the committed bundle), `ol-mapbox-style` for the two OpenLayers demos. Tests: `node --test`. Browser checks: Playwright via `examples/*/verify.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-28-site-and-basemaps-design.md`

## Global Constraints

- No change to `@cngeo/spec`. The basemap role is an `add()` option, never a `LayerSpec` field.
- No rework of `LayerControl`'s internals. It gains exactly one method, `setBasemapStyleUrl(url)`.
- No new package. Everything ships from `@cngeo/maplibre`.
- **No unit test in `packages/maplibre` builds a DOM for a control.** Control behaviour is verified in a real browser by `examples/*/verify.mjs`. Unit tests cover only what needs no DOM. (Stated verbatim in `packages/maplibre/test/iceberg-control.test.js`.)
- Style URLs are `https://tiles.portolan-sdi.org/basemaps/styles/{name}.json`. The service is keyless and CORS-open, rate-limited to 3,000 requests per 5 minutes per IP.
- The satellite COG is pinned, not discovered: `https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/quarter=2025.Q4/overview.tif`
- Required satellite credit, exact text: `Copernicus Sentinel data 2017-2025`
- Satellite is sharp to about zoom 9 (305.7 m/px at full resolution). The chooser row carries that note **permanently**, not only once selected.
- `readPixels` on a MapLibre canvas returns all zeros even when the map draws correctly (no `preserveDrawingBuffer`). Screenshots are the only pixel evidence that works.
- Site copy: Google developer documentation style — second person, present tense, active voice, sentence case headings.
- Baseline to hold: `npm test` at 2467 of 2467. The two live source.coop Iceberg tests fail intermittently when that host is slow; re-run before believing them.

## Review Focus

Five things the spec implies that no task's own happy path exercises. Each has its test added to the task that owns the code.

1. **A style URL that 404s or serves HTML.** The spec says a failed style "leaves the previous basemap in place and reports the failure, rather than dropping the map to nothing." A `fetch` that resolves 404 is not a thrown error — the model must treat a non-OK response as a failure. *(Task 2)*
2. **`select()` called again before the first style loads.** Clicking two rows quickly leaves two `style.load` handlers racing; the loser must not write to state or leave an orphaned imagery layer. *(Task 2)*
3. **A basemap entry added while the manager already holds layers at index 0.** `add(spec, { role: 'basemap' })` inserts at 0 and must push the existing bottom layer up, not land above it. *(Task 1)*
4. **`applyPanelOrder` with the basemap filtered out of the panel's list.** The adapter stops reporting the basemap row, so `applyPanelOrder`'s `current` includes an id the panel never mentions; the slot-refill arithmetic must not shift the basemap off index 0. *(Task 3)*
5. **A satellite pick on a page whose browser has no WebGL2.** `cog` layers are refused with `LAYER_UNSUPPORTED` there. The chooser must report that the satellite basemap is unavailable rather than leave the hybrid overlay drawing over nothing. *(Task 2)*

---

### Task 1: The `role: 'basemap'` slot in `LayerManager`

**Files:**
- Modify: `packages/maplibre/src/layer-manager.js` (`add()` JSDoc + `_add()` ~line 324, `move()` ~line 189, `_public()` ~line 667, `_applyOrder()` ~line 578, `_anchor()` ~line 537)
- Test: `packages/maplibre/test/layer-manager.test.js`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `manager.add(spec, { role: 'basemap' })` — `role` joins `visible`, `opacity`, `index` in the options object. Any value other than `'basemap'` is ignored.
  - `manager.list()` entries carry `role: 'basemap'` on that one entry and **omit the key entirely** on every other (matching how `_public()` already treats `error`, `note` and `bbox`).
  - Internal: `entry.role`, and a private `_basemapEntry()` returning the entry or `undefined`.

- [ ] **Step 1: Write the failing tests**

Add to `packages/maplibre/test/layer-manager.test.js`, using the existing `vector`/`raster` spec helpers, `styleRenderer`/`deckRenderer` and `createFakeMap`:

```js
test('a basemap entry is pinned to index 0 and reported with its role', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { geojson: styleRenderer(), cog: deckRenderer() } });
  await manager.add(vector('data'));
  await manager.add(raster('sat'), { role: 'basemap' });
  assert.deepEqual(manager.list().map((e) => e.id), ['sat', 'data']);
  assert.equal(manager.list()[0].role, 'basemap');
  assert.ok(!('role' in manager.list()[1]));
});

test('nothing can displace the basemap from index 0', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { geojson: styleRenderer(), cog: deckRenderer() } });
  await manager.add(raster('sat'), { role: 'basemap' });
  await manager.add(vector('a'));
  await manager.add(vector('b'));
  manager.move('sat', 2);                       // the basemap's own move
  assert.equal(manager.list()[0].id, 'sat');
  manager.move('b', 0);                         // another entry claiming the bottom
  assert.deepEqual(manager.list().map((e) => e.id), ['sat', 'b', 'a']);
  await manager.add(vector('c'), { index: 0 }); // an add claiming the bottom
  assert.deepEqual(manager.list().map((e) => e.id), ['sat', 'c', 'b', 'a']);
});

test('a basemap added under existing layers goes beneath them', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { geojson: styleRenderer(), cog: deckRenderer() } });
  await manager.add(vector('a'));
  await manager.add(vector('b'));
  await manager.add(raster('sat'), { role: 'basemap' });
  assert.deepEqual(manager.list().map((e) => e.id), ['sat', 'a', 'b']);
});

test("a basemap entry's deck layer is anchored beneath the whole style", async () => {
  const map = createFakeMap();                  // basemap layers: background, water, labels
  const manager = new LayerManager(map, { renderers: { geojson: styleRenderer(), cog: deckRenderer() } });
  await manager.add(raster('sat'), { role: 'basemap' });
  await manager.add(raster('scene'));
  const [sat, scene] = manager.deckLayers();
  assert.equal(sat.props.beforeId, 'background');   // the style's FIRST layer
  assert.equal(scene.props.beforeId, 'labels');     // the usual anchor, under the labels
});

test('adding a second basemap replaces the first', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map, { renderers: { cog: deckRenderer() } });
  await manager.add(raster('sat'), { role: 'basemap' });
  await manager.add(raster('other'), { role: 'basemap' });
  assert.deepEqual(manager.list().map((e) => e.id), ['other']);
  assert.equal(manager.list()[0].role, 'basemap');
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/maplibre/test/layer-manager.test.js`
Expected: FAIL — `role` is undefined on `list()` entries and the pin assertions report the basemap at a non-zero index.

- [ ] **Step 3: Implement the slot in `packages/maplibre/src/layer-manager.js`**

Five edits:

1. `add()`'s JSDoc options type gains `role?: 'basemap'`.
2. `_add()`: set `entry.role = options.role === 'basemap' ? 'basemap' : undefined`. When it is a basemap, remove any existing basemap entry first (`this.remove(existing.id)`) and force `at = 0`; otherwise compute `at` as today and clamp it to `>= 1` when a basemap entry exists.
3. `move()`: return without an event when `id` is the basemap, and clamp `to` to `>= 1` when a basemap entry exists.
4. `_public()`: spread `...(entry.role ? { role: entry.role } : {})`.
5. `_applyOrder()`: handle the basemap entry outside the running-`slot` walk — give it `entry.beforeId = <the style's first layer the manager does not own>` and leave `slot` alone. Add a private helper beside `_anchor()` that returns `getStyle().layers.find((l) => !String(l.id).startsWith('cng-layer-'))?.id`.

The index-0 invariant has one owner: a private `_clampIndex(index)` used by both `_add()` and `move()`.

- [ ] **Step 4: Run the whole package's tests**

Run: `node --test packages/maplibre/test/*.test.js`
Expected: PASS, including the existing order, drag and `setStyle` tests.

- [ ] **Step 5: Commit**

```bash
git add packages/maplibre/src/layer-manager.js packages/maplibre/test/layer-manager.test.js
git commit -m "feat(maplibre): a basemap slot pinned to the bottom of the stack"
```

---

### Task 2: `createBasemapModel()` and `PORTOLAN_BASEMAPS`

**Files:**
- Create: `packages/maplibre/src/basemap-model.js`
- Create: `packages/maplibre/test/basemap-model.test.js`
- Modify: `packages/maplibre/test/helpers/fake-map.js` (add `setStyle`)
- Modify: `packages/maplibre/src/index.js` (exports)

**Interfaces:**
- Consumes: Task 1's `manager.add(spec, { role: 'basemap' })` and `list()[n].role`.
- Produces:
  - `createBasemapModel({ map, manager, basemaps, initial, layerControl }) -> { get state, on(listener), select(id), destroy() }`
    - `state`: `{ current: string|null, basemaps: Descriptor[], status: 'idle'|'loading'|'ready'|'failed', note: string|null, error: CngError|null }`
    - `on(listener)` returns an unsubscribe function. `select(id)` returns a promise.
    - Throws `LAYER_INVALID` with `context.field: 'map'` / `'manager'` when either is missing, matching `createIcebergModel`.
  - `PORTOLAN_BASEMAPS` — a frozen array of five descriptors, ids `portolan-positron`, `portolan-paper`, `portolan-bright`, `portolan-dark`, `satellite`.
  - `basemapStatusOf(state) -> { tone: 'info'|'error', line: string }`, matching `icebergStatusOf`/`catalogStatusOf`.
  - Descriptor shape: `{ id, title, styleUrl, imagery?: { url, attribution, sharpToZoom, note } }`.

- [ ] **Step 1: Teach the fake map `setStyle`**

`packages/maplibre/test/helpers/fake-map.js` has `simulateSetStyle()` but no `setStyle`. Add `setStyle(url)` that records the url (readable as `map.styleUrl`), logs the call, and does **not** fire `style.load` by itself — the existing `simulateSetStyle()` stays the way a test says the new style arrived. This keeps the race in Review Focus 2 drivable from a test.

- [ ] **Step 2: Write the failing tests**

`packages/maplibre/test/basemap-model.test.js`. Use `createFakeMap` and a stub manager recording `add`/`remove` calls (a real `LayerManager` with `deckRenderer` works too and is preferred for the imagery assertions):

```js
test('a model with no map or no manager is refused, not built', () => { /* LAYER_INVALID, context.field */ });
test('the initial pick is reported without touching the map', () => { /* state.current === initial, no setStyle call */ });
test('picking a style calls setStyle and reaches ready', async () => { /* status loading -> ready, map.styleUrl */ });
test('picking satellite adds its imagery with role basemap, and the credit is exact', async () => {
  // manager.list()[0].role === 'basemap'
  // attribution text === 'Copernicus Sentinel data 2017-2025'
});
test('picking a style with no imagery removes the previous imagery layer', async () => { /* list() has no basemap entry */ });
test('the satellite note is on the descriptor, readable before it is picked', () => {
  const sat = PORTOLAN_BASEMAPS.find((b) => b.id === 'satellite');
  assert.match(sat.imagery.note, /zoom 9/);
  assert.equal(sat.imagery.sharpToZoom, 9);
});
test('a style that 404s leaves the previous basemap and reports failed', async () => {
  // REVIEW FOCUS 1: fetch resolves with { ok: false, status: 404 } -- not a throw
  // state.status === 'failed', state.current unchanged, state.error is a CngError
});
test('a superseded select never writes to the state', async () => {
  // REVIEW FOCUS 2: select('a') then select('b') before either style loads;
  // the late 'a' resolution leaves state.current === 'b' and adds no imagery layer
});
test('satellite on a browser that cannot draw a COG reports failed, not a blank hybrid', async () => {
  // REVIEW FOCUS 5: manager.add rejects LAYER_UNSUPPORTED
  // state.status === 'failed', the note says the imagery could not be drawn
});
test('a layerControl is kept in step with the picked style', async () => {
  // a stub with setBasemapStyleUrl records the url it was last given
});
test('basemapStatusOf turns each status into a line a panel can show', () => {
  // idle/loading/ready -> tone 'info'; failed -> tone 'error' and the error's message
  // satellite ready -> the line carries the zoom note
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `node --test packages/maplibre/test/basemap-model.test.js`
Expected: FAIL — `Cannot find module '../src/basemap-model.js'`.

- [ ] **Step 4: Implement `packages/maplibre/src/basemap-model.js`**

Follow `iceberg-model.js`'s shape: a `listeners` Set, a mutable `state`, an `emit()` that copies, a `modelState()`, and a returned object with a `get state()`.

Two things the signature does not determine:

- **Detecting that a style loaded.** `map.setStyle(url)` is fire-and-forget. Listen for one `style.load`, and guard it with a token so a superseded `select()` is dropped (Review Focus 2). Before calling `setStyle`, `fetch(styleUrl, { method: 'GET' })` and reject a non-OK response as `LAYER_LOAD_FAILED` — a 404 resolves rather than throws (Review Focus 1), and this is also what keeps the previous basemap on the map, since `setStyle` is never reached.
- **Ordering imagery against the style.** Add the imagery layer *after* the style load resolves, since `setStyle` would drop it. Remove the outgoing imagery layer *before* `setStyle`.

The imagery `LayerSpec` the model builds:

```js
{
  spec: 'cng-layer/1.0',
  id: 'cng-basemap-imagery',
  title: descriptor.title,
  kind: 'cog',
  source: { url: descriptor.imagery.url },
  attribution: descriptor.imagery.attribution,
}
```

`PORTOLAN_BASEMAPS`, with `styleUrl` built from `https://tiles.portolan-sdi.org/basemaps/styles/{name}.json`:

| id | title | style name |
|---|---|---|
| `portolan-positron` | Positron | `portolan-positron` |
| `portolan-paper` | Paper | `portolan-paper` |
| `portolan-bright` | Bright | `portolan-bright` |
| `portolan-dark` | Dark | `portolan-dark` |
| `satellite` | Satellite | `portolan-hybrid` + imagery |

The satellite descriptor's `imagery` is the block quoted verbatim in the spec's section 2, including `sharpToZoom: 9` and the note text.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `node --test packages/maplibre/test/basemap-model.test.js`
Expected: PASS

- [ ] **Step 6: Export from `packages/maplibre/src/index.js`**

Add beside the other model exports:

```js
export { createBasemapModel, basemapStatusOf, PORTOLAN_BASEMAPS } from './basemap-model.js';
```

- [ ] **Step 7: Commit**

```bash
git add packages/maplibre/src/basemap-model.js packages/maplibre/test/basemap-model.test.js packages/maplibre/test/helpers/fake-map.js packages/maplibre/src/index.js
git commit -m "feat(maplibre): a basemap model, with satellite from the Sentinel-2 quarterly mosaics"
```

---

### Task 3: Keeping `LayerControl` in step

**Files:**
- Modify: `packages/maplibre/src/layer-control.js:51` and `:110`
- Modify: `packages/maplibre/src/layer-control-adapter.js` (`getLayerIds`, `applyPanelOrder`)
- Test: `packages/maplibre/test/layer-control-adapter.test.js`

**Interfaces:**
- Consumes: Task 1's `role` on `list()` entries.
- Produces: `layerControl.setBasemapStyleUrl(url)` — what `createBasemapModel`'s `layerControl` option calls.

- [ ] **Step 1: Write the failing tests**

```js
test('the panel is not told about the basemap entry', () => {
  // a stub manager whose list() includes a role:'basemap' entry
  // adapter.getLayerIds() omits it; getLayerState(basemapId) is null
});
test('a panel drag cannot move the basemap off the bottom', () => {
  // REVIEW FOCUS 4: applyPanelOrder(manager, ['b','a']) against ['sat','a','b']
  // issues no move that would put anything below 'sat'
});
test('setBasemapStyleUrl replaces the url the panel was built with', () => {
  // over the minimal element stub layer-control-loader.test.js uses
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test packages/maplibre/test/layer-control-adapter.test.js`
Expected: FAIL — the adapter reports the basemap id.

- [ ] **Step 3: Implement**

- `layer-control-adapter.js`: `getLayerIds()` filters `(e) => e.role !== 'basemap'`. `applyPanelOrder` builds `current` from the same filtered list, so the basemap never occupies a slot the refill can reassign.
- `layer-control.js`: add `setBasemapStyleUrl(url)` that stores `this._basemapStyleUrl = url` and, when the panel exists, hands it the new value the same way construction does at line 110. Rebuild the panel only if it offers no setter of its own.

- [ ] **Step 4: Run the package's tests**

Run: `node --test packages/maplibre/test/*.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/maplibre/src/layer-control.js packages/maplibre/src/layer-control-adapter.js packages/maplibre/test/layer-control-adapter.test.js
git commit -m "feat(maplibre): keep the layer panel in step with a basemap switch"
```

---

### Task 4: `BasemapControl`

**Files:**
- Create: `packages/maplibre/src/basemap-control.js`
- Create: `packages/maplibre/test/basemap-control.test.js`
- Modify: `packages/maplibre/src/index.js`

**Interfaces:**
- Consumes: Task 2's model.
- Produces: `new BasemapControl({ model })` with `onAdd(map)` / `onRemove()`, MapLibre's control interface. Usage: `map.addControl(new BasemapControl({ model }), 'bottom-right')`.

- [ ] **Step 1: Write the failing test**

Per the Global Constraint, this file covers only what needs no DOM — the same two things `iceberg-control.test.js` covers:

```js
test('a chooser with no model to drive is refused, not built', () => {
  assert.throws(() => new BasemapControl(), (err) => err.code === 'LAYER_INVALID' && err.context.field === 'model');
});
test('a chooser is built from a model alone', () => {
  const control = new BasemapControl({ model: { state: { current: null, basemaps: [] }, on: () => () => {} } });
  assert.equal(typeof control.onAdd, 'function');
});
```

The rows, the popover, the keyboard path and the permanent satellite note are checked in a browser by Task 6's additions to `examples/layers-demo/verify.mjs`.

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test packages/maplibre/test/basemap-control.test.js`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `packages/maplibre/src/basemap-control.js`**

A button showing `state.current`'s title, and a popover list of `state.basemaps`. Each row calls `model.select(id)`. The satellite row renders `imagery.note` as permanent secondary text on the row, not a tooltip and not conditional on being selected. Subscribe with `model.on()` in `onAdd`, unsubscribe in `onRemove`.

Keyboard and labelling follow `layer-control-a11y.js` and the other controls here: the button is a real `<button>` with `aria-expanded`, the list is `role="menu"` with `role="menuitemradio"` rows, Escape closes and returns focus to the button.

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test packages/maplibre/test/basemap-control.test.js`
Expected: PASS

- [ ] **Step 5: Export and commit**

```js
export { BasemapControl } from './basemap-control.js';
```

```bash
git add packages/maplibre/src/basemap-control.js packages/maplibre/test/basemap-control.test.js packages/maplibre/src/index.js
git commit -m "feat(maplibre): a basemap chooser control"
```

---

### Task 5: Portolan styles across every demo

**Files:**
- Modify, `https://tiles.openfreemap.org/styles/liberty` → `https://tiles.portolan-sdi.org/basemaps/styles/portolan-positron.json`: `index.html`, `examples/raster-demo/index.html`, `examples/iceberg-viewer/index.html`, `examples/address-search/index.html`, `examples/imagery-search/index.html`, `examples/layers-demo/index.html`, `examples/quickstart/index.html`, `examples/download-demo/index.html`, `examples/parquet-query/index.html`, `examples/firms-explorer/index.html`, `examples/geocoder-demo/index.html`, `examples/s2-footprints/index.html`, `examples/catalog-search/index.html`
- Modify, Carto → Portolan: `examples/seamless-raster/index.html` (positron → `portolan-positron`), `examples/timeline-firms/index.html` (dark-matter → `portolan-dark`)
- Modify, OpenLayers: `examples/upload-demo/index.html:111`, `examples/geocoder-demo/index-ol.html:52`

**Interfaces:**
- Consumes: nothing. Independent of Tasks 1–4.
- Produces: the basemap URL every later task's demos sit on.

- [ ] **Step 1: Swap the MapLibre demos**

15 files, 15 occurrences (13 OpenFreeMap Liberty, 2 Carto), verified by grep. `index.html`'s is inside a code sample, so it changes for the same reason the demos do — it is what a reader copies.

Verify the count before and after:

```bash
grep -rc "tiles.openfreemap.org\|basemaps.cartocdn.com" index.html examples/*/index.html | grep -v ':0'
```
Expected after: no output.

- [ ] **Step 2: Add `ol-mapbox-style` to the two OpenLayers demos**

Both draw `new TileLayer({ source: new OSM() })` today. Replace with `apply(map, styleUrl)` from `ol-mapbox-style`, and add one import-map line to each, beside the existing `ol/` line:

```json
"ol-mapbox-style": "https://cdn.jsdelivr.net/npm/ol-mapbox-style@13.0.1/+esm"
```

Pin the version you actually load, not this one if it has moved — check `npm view ol-mapbox-style version` and use what resolves against `ol@10.11.0`.

- [ ] **Step 3: Verify every affected demo in a browser**

```bash
python3 serve.py 8123 &
node examples/quickstart/verify.mjs 8123
node examples/address-search/verify.mjs 8123
node examples/download-demo/verify.mjs 8123
node examples/layers-demo/verify.mjs 8123
node examples/imagery-search/verify.mjs 8123
node examples/catalog-search/verify.mjs 8123
node examples/timeline-firms/verify.mjs 8123
node examples/iceberg-viewer/verify.mjs 8123
```
Expected: every script passes, zero console errors. A failure here most likely means `_anchor()` picks a different first symbol layer under Portolan than under Liberty — which the spec says to accept as cosmetic, unless a check asserts on a specific layer id.

- [ ] **Step 4: Verify the two OpenLayers demos**

The upload demo's verify script drives the OpenLayers page. Run it, and screenshot `examples/geocoder-demo/index-ol.html` to confirm the vector basemap draws rather than an empty canvas.

```bash
node examples/upload-demo/verify.mjs 8123
```
Expected: PASS, and a screenshot showing Portolan cartography.

- [ ] **Step 5: Commit**

```bash
git add index.html examples/*/index.html examples/geocoder-demo/index-ol.html
git commit -m "feat(examples): every demo draws on a Portolan basemap"
```

---

### Task 6: The chooser on the five panel demos, and proof the satellite draws

**Files:**
- Modify: `examples/layers-demo/index.html`, `examples/catalog-search/index.html`, `examples/imagery-search/index.html`, `examples/iceberg-viewer/index.html`, `examples/timeline-firms/index.html`
- Modify: `examples/layers-demo/verify.mjs` (new checks after the existing `setStyle` check at ~line 387)

**Interfaces:**
- Consumes: Tasks 1–5. `createBasemapModel`, `PORTOLAN_BASEMAPS`, `BasemapControl`, `setBasemapStyleUrl`.
- Produces: the measurement the spec defers to implementation — whether a basemap switch re-reads COG tiles.

- [ ] **Step 1: Wire the chooser into the five demos**

Each already builds a `LayerControl` with `basemapStyleUrl`. Add:

```js
const basemaps = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, initial: 'portolan-positron', layerControl: control });
map.addControl(new BasemapControl({ model: basemaps }), 'bottom-right');
```

`timeline-firms` uses `initial: 'portolan-dark'`, and its control goes somewhere other than `bottom-right`: the timeline is at `bottom-left` and the deck credits box is already at `bottom-right`. `top-right` under the layer panel is the obvious free corner — check what each map actually has before placing it.

- [ ] **Step 2: Write the failing browser checks**

In `examples/layers-demo/verify.mjs`, after the existing `setStyle` check:

```js
check('the chooser lists five basemaps, and the satellite row carries its zoom note unprompted', …);
check('picking satellite draws imagery beneath the hybrid overlay', …);
// Two deck groups, the satellite's before the style's FIRST layer:
//   getLayersOrder()[0] === 'deck-maplibre-layer-group-before:<first style layer>'
// and the satellite layer reaches status 'ready' with no console error.
check('the satellite layer is not a removable row in the layer panel', …);
check('switching back to a style with no imagery removes the satellite layer', …);
```

Take a screenshot at the satellite step and assert on the deck layer order and statuses — **not** `readPixels`, which returns zeros here.

- [ ] **Step 3: Run them to verify they fail**

Run: `python3 serve.py 8123 & node examples/layers-demo/verify.mjs 8123`
Expected: the new checks FAIL (no chooser in the page yet if Step 1 is not done; otherwise they name what is missing).

- [ ] **Step 4: Measure whether a basemap switch re-reads COG tiles**

The spec records this as an inference, not a measurement, and asks the implementation to settle it. Count requests to `data.source.coop` across a switch with Playwright's `page.on('request')`: add the satellite, note the count, switch to Positron and back, and compare.

- If the count climbs by roughly a full screen of tiles, the inference holds. Add a line to the spec's "what a switch costs" saying so with the number, and note it on the three COG demos' cards.
- If it does not climb, deck.gl is keeping the tile cache. Correct the spec: delete the open question and say what was measured.

Either way the spec stops carrying an unverified claim.

- [ ] **Step 5: Run every affected demo's verify script**

```bash
node examples/layers-demo/verify.mjs 8123
node examples/catalog-search/verify.mjs 8123
node examples/imagery-search/verify.mjs 8123
node examples/iceberg-viewer/verify.mjs 8123
node examples/timeline-firms/verify.mjs 8123
```
Expected: all pass, zero console errors.

- [ ] **Step 6: Commit**

```bash
git add examples/*/index.html examples/layers-demo/verify.mjs docs/superpowers/specs/2026-12-28-site-and-basemaps-design.md
git commit -m "feat(examples): a basemap chooser on the five panel demos"
```

---

### Task 7: The site — a catalogue that leads with the widgets

**Files:**
- Modify: `index.html` (213 lines today: the pitch page)
- Create: `docs/developers.html` or `developers.html` — one page, linked once from the root. Put it where the links resolve under both `serve.py` and the `/cng-map-widgets/` Pages prefix.
- Replace: `examples/index.html` (487 lines) with a relative redirect
- Create: `llms.txt` at the repo root

**Interfaces:**
- Consumes: the 15 demos' existing `screenshot.png` files, which `examples/index.html` already references. Reuse them; do not regenerate.
- Produces: the site a visitor and an agent both land on.

- [ ] **Step 1: Rebuild `index.html` as the catalogue**

A sticky sidebar, four groups, a short row of cards per group, each card a screenshot, a sentence and a demo link. The pitch compresses to a few lines above it. Groups and membership, exactly as the spec fixes them:

- **Find an area** — quickstart, geocoder-demo, address-search, upload-demo
- **Get the data out** — download-demo, raster-demo, parquet-query
- **Show it on a map** — layers-demo, imagery-search, catalog-search, seamless-raster, timeline-firms, iceberg-viewer
- **At scale** — firms-explorer, s2-footprints

`layers-demo`'s card says it is where the basemap chooser is shown.

No "See it running" gate: every card links straight to its demo. The visual design of the sidebar and cards is yours, within the existing palette.

- [ ] **Step 2: Move the developer material to its own page**

Import maps, jsDelivr pinning, Node and bundler injection, `serve.py` and its `python3 -m http.server` warning, and the per-demo verify commands — all of today's `examples/index.html` "Verifying them yourself" table included. The root page links to it once.

- [ ] **Step 3: Redirect `examples/index.html`**

A relative redirect to the root catalogue, so old links work under `serve.py` and under the Pages path prefix alike. A `<meta http-equiv="refresh">` plus a visible link for anyone the refresh does not carry.

- [ ] **Step 4: Write `llms.txt`**

At the repo root, following the pattern `tiles.portolan-sdi.org/llms.txt` uses: what the packages are, the import map, where the recipes are, and the live catalog URLs. Point it at `AGENTS.md`, which stays where it is. The site is served under `/cng-map-widgets/`, not a domain root, so the root page links it visibly rather than relying on anyone guessing the path. The wording is yours.

- [ ] **Step 5: Check every link resolves**

From three places, because GitHub Pages serves this under a path prefix: the root page, `examples/` (the redirect), and a demo subdirectory.

```bash
python3 serve.py 8123 &
# then: fetch index.html, developers page, llms.txt and every demo link, and
# assert each returns 200 and that no href is absolute to a localhost path
```
Expected: no 404s, and no link that only works at a domain root.

- [ ] **Step 6: Commit**

```bash
git add index.html examples/index.html llms.txt developers.html
git commit -m "feat(site): the landing page is the widget catalogue"
```

---

### Task 8: Language and documentation

**Files:**
- Modify: `index.html`, the developer page, `llms.txt` (humanizer pass)
- Modify: `AGENTS.md` (recipe 6)
- Modify: `packages/maplibre/README.md`

**Interfaces:**
- Consumes: every earlier task.
- Produces: the documented surface — `role` on `list()`, the new exports, and how to bump the satellite quarter.

- [ ] **Step 1: Humanizer pass over the site copy**

Invoke the `humanizer` skill in file mode over the root page, the developer page and `llms.txt`. Google developer documentation style: second person, present tense, active voice, sentence case headings. Prose only — leave code blocks, import maps, commands, paths and link targets alone.

- [ ] **Step 2: Update `AGENTS.md` recipe 6**

Recipe 6 is the layer-stack recipe. Add:

- `add(spec, { role: 'basemap' })` and the index-0 invariant, in the recipe's "Hard rules" list.
- `role: 'basemap'` in the `manager.list()` field list, which today reads `[{ id, title, kind, visible, opacity, status, error?, note?, attribution, spec }]`.
- The chooser in the browser snippet: `createBasemapModel`, `PORTOLAN_BASEMAPS`, `BasemapControl`.
- The satellite's pinned quarter and the collection URL to bump it from.

Every snippet in `AGENTS.md` is executed by `docs/verify-snippets.mjs`. A snippet that needs a browser says which Playwright script covers it — the chooser's is `examples/layers-demo/verify.mjs`.

- [ ] **Step 3: Update `packages/maplibre/README.md`**

The new exports, the descriptor shape, the five shipped styles, the other seven named so a host can add one in a line, and how to bump the pinned quarter from `https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/collection.json`.

- [ ] **Step 4: Verify the docs' snippets still run**

Run: `node docs/verify-snippets.mjs agents widgets`
Expected: PASS

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: 2467 + the new tests, zero failures. Re-run if the two live source.coop Iceberg tests fail — that host is intermittently slow and `AGENTS.md` says to expect it.

- [ ] **Step 6: Commit**

```bash
git add AGENTS.md packages/maplibre/README.md index.html developers.html llms.txt
git commit -m "docs: the basemap slot, the chooser, and a site that reads like a person wrote it"
```

---

## Notes for the executor

- Tasks 1–4 are a chain: each needs the one before it. Task 5 is independent of all of them and can be done at any point. Tasks 6–8 need 1–5.
- The spec's "what is left to the builder" list is real latitude, not an oversight: the sidebar and card design, where `BasemapControl` sits on each map, the `llms.txt` wording, and whether `_anchor()` picks a different label layer under Portolan (cosmetic — accept what Positron gives rather than pinning an anchor).
- Spikes in this work are throwaway. Delete them; do not commit them.
