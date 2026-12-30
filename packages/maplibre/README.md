# @cngeo/maplibre

The MapLibre GL half of the widgets: an accessible search box, an outline
layer, a viewport provider, an antimeridian-aware camera, a rectangle/
polygon/viewport draw tool, and a vertex editor for an existing outline.

```js
const control = new GeocoderControl({ geocoder });
map.on('load', () => map.addControl(control, 'top-left'));
```

Since 0.4.0 it is also where data is **shown**: a [layer stack](#layers)
with its panel, a [basemap chooser](#the-basemap-chooser),
and the imagery-search, catalog-search and timeline controls,
each DOM and event wiring over a headless object from
[`@cngeo/stac`](../stac/README.md) or
[`@cngeo/timeline`](../timeline/README.md).

**What this adapter deliberately does not do** (design doc §5.1): fetch an
index, rank results, simplify geometry, construct an `Area` from raw
coordinates, or hold dataset/filter state. All of that lives in
`@cngeo/geocoder-core` and `@cngeo/spec`, so it cannot drift between the MapLibre
and OpenLayers adapters. This file is DOM and event wiring.

- **Status:** experimental; on npm. See the [root README](../../README.md).
- **Normative design:** [`docs/design/widgets-architecture.md`](../../docs/design/widgets-architecture.md) §5.
- **Peer dependency:** `maplibre-gl@^4 || ^5`. Not bundled, not imported by this package — `GeocoderControl` only touches the `map` object you hand it.
- **License:** MIT.

---

## Install / import

```html
<link rel="stylesheet" href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" />
<script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>
<script type="importmap">
{
  "imports": {
    "@cngeo/spec": "/packages/spec/src/index.js",
    "@cngeo/geocoder-core": "/packages/geocoder-core/src/index.js",
    "@cngeo/maplibre": "/packages/maplibre/src/index.js"
  }
}
</script>
<script type="module">
  import { Geocoder } from '@cngeo/geocoder-core';
  import { GeocoderControl, addAreaLayer } from '@cngeo/maplibre';
</script>
```

The control's CSS is **inlined as a string** and injected once into
`document.head` under `id="cng-geocoder-style"` — no stylesheet to load, no
build step to configure, and nothing to break a zero-build page. Override by
targeting `.cng-geocoder` and its children.

From npm: `npm i @cngeo/maplibre`.

## Size

| | files | raw | gzip | gzip, comments stripped | design-doc budget (§4.5) |
|---|---|---|---|---|---|
| `@cngeo/maplibre` src | 42 | 445.3 KiB | 135.9 KiB | **72.9 KiB** | was ≤ 8 KB min+gz |
| `vendor/deck-stack.js` (deck.gl + deck.gl-raster) | 1 | 1.43 MiB | **0.43 MiB** | — | — |

Measured 2026-12-14, after the seamless raster layer. The stripped column
went *down* while the package gained three files: re-measuring the unchanged
code by the stated method gives 67.8 KiB, so the 79.2 KiB recorded here
earlier the same day was arrived at some other way, and this row is one fresh
measurement of all three columns. The budget was set when this package was
one control; it is now six controls and a headless selection store, a layer
manager and five renderers, and a page that uses only `GeocoderControl`
still downloads all 73 KiB (the design doc's §4.5
amendment says why that was accepted). The deck.gl bundle is fetched the
first time a COG or a timeline layer is added, and never otherwise.

`maplibre-gl` itself is ~200 KiB min+gz and is a peer — not counted here,
because you already have it.

---

## Minimal example

Complete, runnable, and verified:
[`examples/geocoder-simple/index.html`](../../examples/geocoder-simple/index.html).

```js
import { Geocoder } from '@cngeo/geocoder-core';
import { GeocoderControl } from '@cngeo/maplibre';

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: [10, 25],
  zoom: 2,
});

const geocoder = new Geocoder({
  indexUrl: 'https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json',
  limit: 8,
  geometry: { resolution: 'both' },
});

const control = new GeocoderControl({ geocoder, placeholder: 'Search for a place…' });

// addAreaLayer (inside onAdd) calls map.addSource/addLayer, which MapLibre
// refuses until the style has finished loading -- so add the control on 'load'.
map.on('load', () => map.addControl(control, 'top-left'));

control.on('select', ({ result, area }) => {
  // `area` is ready for @cngeo/extract-core. The outline is already drawn
  // and the camera already moved.
});
```

That is the whole integration. The control owns the combobox, the outline, the
camera, and the attribution line.

---

## API reference

The DOM behaviour here is verified end to end by Playwright rather than unit
tests — see [Tests](#tests).

### `new GeocoderControl(options?)`

Implements MapLibre's `IControl`, so `map.addControl(control, position)` works.

| option | type | default | notes |
|---|---|---|---|
| `geocoder` | `Geocoder` | — | **Required in practice.** See the gotcha below: there is no default. |
| `placeholder` | `string` | `'Search for a place…'` | |
| `debounceMs` | `number` | `80` | |
| `useViewport` | `boolean` | `true` | `false` stops passing the map's bounds to `search()`, disabling the ranking boost. |
| `limit` | `number` | the geocoder's own | Passed to each `search()`. |
| `fitBounds` | `boolean \| { padding?, maxZoom? }` | `true` | `padding` defaults to 40. |
| `outline` | `false \| AreaLayerStyle` | a sensible outline | `false` draws nothing — useful if you render the area yourself. |
| `showAttribution` | `boolean` | `true` | The design-call-#11 attribution, rendered from `Area.provenance.attribution` after the first selection — since 2026-11-13 as a compact bottom-left ⓘ button on the map (in MapLibre's `bottom-left` control corner; bottom-right is MapLibre's own attribution) that expands to a pill with the text and links. The pill starts collapsed, collapses on outside click and on each new selection, and the host is removed in `onRemove`. Keep page overlays out of the map's bottom-left corner, or the pill expands underneath them. |
| `renderItem` | `(SearchResult) => string \| Node` | the default renderer | A returned string is assigned to `innerHTML`; a `Node` is appended. |
| `geocoderOptions` | `GeocoderOptions` | — | **Not honored.** Construct the `Geocoder` yourself. |
| `upgradeNoticeStrings` | `Partial<{ upgrading, upgraded, cancelled, cancelLabel, cancelTitle }>` | English defaults | i18n override for the "loading full detail…" notice below. `upgrading` is a function of the formatted vertex label (`''` when no estimate), e.g. `(v) => v ? \`Chargement… ~${v} sommets\` : 'Chargement…'`. |

| member | notes |
|---|---|
| `control.geocoder` | The instance you passed. |
| `control.area` | The current `Area`, or `null`. |
| `onAdd(map)` / `onRemove()` | MapLibre's lifecycle. `onRemove` detaches the document click listener, unsubscribes from every geocoder event (`'select'`, `'area:upgrading'`, `'area:upgraded'`, `'area:upgrade-cancelled'`, `'results'`), clears the notice's auto-hide timer, and removes the outline layer. |
| `setArea(area)` | Draws it, fits the camera (if `fitBounds`), renders attribution. `null` clears. |
| `clear()` | Empties the input, closes the list, clears the area, emits `'clear'`. |
| `focus()` | Focuses the input. |
| `on(event, handler)` | `=> unsubscribe`. |

Events: `select` (`{ result, area }`), `results` (`SearchResult[]`),
`upgrade` (`{ area }` — a background `resolution: 'both'` upgrade landed),
`upgrade-cancelled` (`{ area }` — the user clicked Cancel on the notice
below), `clear`, `error`.

### The "loading full detail…" notice

If the `Geocoder` is constructed with (or the control's `select()` runs
with) `geometry: { resolution: 'both', upgradeDisplay: true }`, the control
shows a small notice below the combobox while the background full-resolution
fetch is in flight:

```
Loading full detail… ~69K vertices                                    ✕
```

The `✕` calls `geocoder.cancelUpgrade()`. Click it and the notice becomes
"Keeping simplified outline." (auto-hiding after ~2.6s); let it finish and
it becomes "Full detail loaded." instead, and the outline itself swaps to
the full-resolution geometry **in place — no camera move**. The vertex
number is a cheap, manifest-derived *estimate* (geocoder-core's
`estimateUpgradeOf`) — the average feature size in that boundary file, not
this feature's actual size — and is simply omitted when the manifest
doesn't declare enough to compute one.

The outline swap itself is deferred one idle slot
(`requestIdleCallback`/`setTimeout(fn, 0)`) rather than applied synchronously
inside the `'area:upgraded'` handler: at `upgradeDisplay`-scale (Canada ADM0
is ~500K vertices), `GeoJSONSource#setData()`'s structured-clone to
MapLibre's tiling worker is itself a measurable main-thread task, and
deferring it keeps that cost off of whatever the user is doing right now.
See the geocoder demo's long-task report for the measured numbers.

Without `upgradeDisplay`, the background upgrade still runs (it always has —
it's what keeps `filterGeometry` honest), but the notice never appears and
the outline never changes: there is nothing user-visible to report.

This state machine (`upgrade-notice.js`'s `upgradeNoticeReducer`/
`describeUpgradeNotice`) is pure and unit-tested without a DOM, same split
as the combobox's own `combobox-helpers.js`.

### The combobox

ARIA 1.2 combobox-with-listbox, not a div soup:
`<input role="combobox" aria-expanded aria-autocomplete="list" aria-controls
aria-activedescendant aria-busy>` plus
`<ul role="listbox"><li role="option" aria-selected>`. Arrow Up/Down wrap
around the list, Enter selects the active option, Escape closes it, and a
click outside closes it. `aria-busy` reflects an in-flight search.

The index loads **lazily on first focus** (`geocoder.load()`, `{ once: true }`)
— design call #9, because most page views never search and the index is
megabytes.

The default option renderer shows the name — with the matched substring
wrapped in `<mark>` — plus disambiguating secondary text:

```
Contra Costa  — United States · USA · County/District  [ADM2]
Bag       alt — Rajasthan · IND · Locality  [ADM4]  (+7 more)
```

Reading that line, left to right: `result.parentName ?? result.countryName`
(Overture carries one, geoBoundaries the other; never both), the ISO country
code, a human-readable level from `result.class` or `result.level`, the raw
`ADM<n>` as a small badge for anyone who thinks in admin levels, and
`(+N more)` when result diversity collapsed duplicates into this row. An
`alt` badge marks a match against an alternate-language name.

Every part of it is `textContent`, never `innerHTML`.

### `addAreaLayer(map, options?) => AreaLayerHandle`

Renders an `Area` as a fill + a line, and — when `filterGeometry` differs from
`geometry` — a dashed "ghost" of the filter geometry, so a user can *see* that
their filter was simplified.

```js
import { addAreaLayer } from '@cngeo/maplibre';

const outline = addAreaLayer(map, { lineColor: '#e8710a', fillOpacity: 0.12 });
outline.setArea(area);
outline.fit({ padding: 60 });
outline.setStyle({ lineWidth: 3 });
outline.remove();
```

| option | default |
|---|---|
| `id` | `'cng-area'` — prefixes every source/layer id, so two layers can coexist. |
| `lineColor` | `'#1a73e8'` |
| `lineWidth` | `2` |
| `lineDasharray` | — |
| `fillColor` | `'#1a73e8'` |
| `fillOpacity` | `0.08` |
| `showFilterGeometry` | `true` |
| `beforeId` | — insert below an existing layer. |

Sources and layers created, which you can also reach directly:
`<id>-display` and `<id>-filter` (GeoJSON sources), `<id>-fill`, `<id>-line`,
`<id>-filter-line`.

Reading the drawn geometry is the right way to assert in a test:

```js
map.getSource('cng-area-display')._data.features[0].geometry.type;   // 'Polygon'
```

### `viewportProvider(map) => () => BBox`

```js
import { viewportProvider } from '@cngeo/maplibre';

const getViewport = viewportProvider(map);
const results = await geocoder.search(query, { viewport: getViewport() });
```

A one-liner over `map.getBounds()` → `[west, south, east, north]`. This is the
only reason the adapter needs the map for *search* at all.

### `fitAreaBounds(map, bboxes, options?)`

Antimeridian-aware camera. MapLibre's own `fitBounds` cannot be handed a bbox
with `west > east` — it does not know it is a wrap — so for the 2-box case this
fits **the box nearer the map's current centre**, by shortest wraparound
longitude distance. A reasonable default for "I just searched for Fiji and want
to see it", with no `renderWorldCopies` tricks.

```js
fitAreaBounds(map, area.bboxes, { padding: 40, maxZoom: 12 });
```

`AreaLayerHandle.fit()` calls this for you with the current area.

### `createDrawTool(map, options?) => DrawToolHandle`

```js
import { createDrawTool } from '@cngeo/maplibre';

const drawTool = createDrawTool(map, { tools: ['rectangle', 'polygon', 'viewport'] });
drawTool.on('area', ({ area }) => { /* an Area with provenance.source === 'draw' */ });
drawTool.arm('rectangle'); // crosshair cursor; drag a rectangle; Escape disarms
drawTool.arm('polygon');   // click each corner; double-click/Enter closes; Escape cancels
drawTool.arm('viewport');  // one-shot: the current map bounds, no drag
```

`tools` defaults to `['rectangle', 'viewport']`, so `polygon` has to be asked
for. Arming one tool disarms whichever was armed before.

**Polygon.** Click each corner. Double-click, press <kbd>Enter</kbd>, or click
the first corner again to close the ring; <kbd>Esc</kbd> cancels and emits
`cancel`. Fewer than three corners will not close, and leaves the tool armed.
`doubleClickZoom` is disabled while armed and restored on disarm, and the
ordinary `click` MapLibre delivers as the first half of a double-click is
dropped rather than becoming a duplicate corner. `handle.vertices` is the
corners placed so far, and `handle.tool` is the armed tool.

`options.names` overrides the emitted Area's display name — `{ drawn }` for
the rectangle and the polygon, `{ viewport }` for the viewport tool — which a
host that has to translate those strings will want. Every emitted `Area` goes
through `@cngeo/spec`'s `buildArea`, same as every other Area this adapter
produces, with `provenance.draw.tool` naming which tool drew it.

### `createEditTool(map, area, options?) => EditToolHandle`

```js
import { createEditTool } from '@cngeo/maplibre';

const editTool = createEditTool(map, area);
editTool.on('change', ({ area: edited }) => { /* Area with provenance.source === 'edited' */ });
// ... user drags a vertex, drags a midpoint out to insert one, double-clicks one to delete it ...
const finalArea = editTool.getArea();
editTool.remove();
```

Edits the exterior ring with the most vertices (the whole geometry for a
`Polygon`; the largest component's outer ring for a `MultiPolygon`) — holes
and any other polygon pass through unedited. `provenance.edited` keeps the
parent Area's lineage (`parentAreaId`, `parentSource`, `parentCreatedAt`);
`provenance.features` is carried over from the parent verbatim so the
original `featureId` is never lost. Hand-rolled rather than built on
terra-draw — see [`src/edit-tool.js`](src/edit-tool.js)'s header for the
measured weight that comparison was based on.

---

## Layers

A layer stack for a map: styled vector tiles, server-rendered XYZ raster
tiles, COGs, GeoJSON, Apache Iceberg tables and timelines in one ordered
list, with a panel to drive it. Working example:
[`examples/layers-demo`](../../examples/layers-demo/index.html).

```js
import { LayerManager, LayerControl, urlAddProvider } from '@cngeo/maplibre';
import { layersFromCollection } from '@cngeo/stac';

const manager = new LayerManager(map);                 // the stack sits under the basemap's labels
map.addControl(new LayerControl({
  manager,
  basemapStyleUrl: STYLE_URL,                          // groups the basemap's layers under one row
  addProviders: [urlAddProvider({ layersFromCollection })],
}), 'top-right');

const url = 'https://storage.googleapis.com/carto-open-catalogs/ocha-cod-jamaica/main/parishes/collection.json';
const [parishes] = layersFromCollection(await fetch(url).then((r) => r.json()), { baseUrl: url });
await manager.add(parishes);                           // drawn with the collection's own style

await manager.add({
  spec: 'cng-layer/1.0', id: 'image', kind: 'cog',
  source: { url: 'https://example.org/scene.tif' },    // read by range request, reprojected in the browser
});
manager.move('image', 0);                              // to the bottom; the map follows
```

### `new LayerManager(map, options?)`

One bottom-first array of [`LayerSpec`s](../spec/README.md#layers) is the
truth; the map is made to agree with it.

| member | notes |
|---|---|
| `add(spec, { visible?, opacity?, index?, role? })` | `Promise<LayerEntry>`. Rejects `LAYER_INVALID` (bad spec; an id already in the stack, or one that becomes the same map id, e.g. `"a b"` and `"a/b"`) or `LAYER_UNSUPPORTED` (a `table`, an `unsupported` layer, a kind with no renderer, a PMTiles archive of raster tiles). A load failure rejects with `LAYER_LOAD_FAILED`, and the layer **stays in the list** with `status: 'error'`. Called before the map's style has loaded, it waits for it. `role: 'basemap'` pins the layer to index 0, under the whole style rather than only its labels, and replaces whatever basemap entry was already there; any other value is ignored. |
| `remove(id)` | Safe while the layer is still loading: the `add()` promise then resolves as removed (it does not reject), a renderer with a request in flight is told to `cancel()` it, and an add parked on the map's style is released rather than left pending. |
| `setVisible(id, bool)` / `setOpacity(id, 0..1)` | Opacity is clamped, and always scaled from what the layer's style defined. |
| `move(id, toIndex)` | Index in the bottom-first list, clamped. A non-finite index (`undefined`, `'top'`, `NaN`) is ignored: no reorder, no event. A basemap entry has no move, and while one exists index 0 is its seat: every other layer is clamped to 1 or above. |
| `list()` / `get(id)` | Copies: `{ id, title, kind, visible, opacity, status, role?, error?, note?, bbox?, attribution, spec }`. `role` is present only on a basemap entry. |
| `on('change' \| 'error', fn)` | Returns an unsubscribe. `change`: `{ type, id }`, type one of `add ready remove move visible opacity note error`. `error`: `{ id, error }`. |
| `attribution({ deckOnly? })` | What must be credited for the layers currently shown: each credit with its layer's `id` and `title`. |
| `settled()` | Resolves when no add or rebuild is in flight. |
| `deckLayers()` | The deck.gl layer objects currently on the map. |
| `destroy()` | Takes everything off the map. |

Options: `beforeId` — the MapLibre layer the stack sits just below (default:
the basemap's first symbol layer; `null` for above everything);
`addProtocol` — MapLibre's `addProtocol`, needed for PMTiles (default:
`globalThis.maplibregl.addProtocol`, so pass it when MapLibre is an ES-module
import); `renderers`, `loadDeck` — per-instance overrides.

A `note` is something worth telling the user that is not a failure: a
published style that could not be loaded (the layer is drawn with a default
style), a tile that failed.

**A layer can become an error after it was ready.** deck.gl reports a file it
cannot open (a 404) or cannot draw (a single-band Float32 COG has no default
rendering) some time after the layer was handed over. The entry then turns to
`status: 'error'` with the reason, `error` and `change` fire, and nothing of
it stays on the map. A PMTiles archive is checked before anything is added:
one that cannot be read is `LAYER_LOAD_FAILED`.

**Credit.** A layer's `attribution` is put on its MapLibre sources, so
MapLibre's own attribution control shows it while the layer is shown. deck.gl
layers have no source, so their credits appear in a second small box in the
same corner. The text is escaped and a credit links only to an `http(s)` URL
(`attributionHtml()` is exported for a host that wants to render credits itself).

A published style may credit its own source instead, and MapLibre's
convention is that such a string is HTML (`<a href="…">© OpenStreetMap</a>`).
That one is **sanitised**, not escaped whole and not passed through: its text
survives (escaped, with `&copy;`-style entities intact) and so do `<a>`
elements whose `href` is `http(s)`, re-emitted with `target="_blank"
rel="noopener noreferrer"`; every other tag and attribute is dropped, with
the contents of `<script>`/`<style>`. If nothing of it survives, the layer's
own credit is used after all. `sanitizeAttributionHtml()` is exported.

A browser with no WebGL2 at all cannot draw anything deck.gl draws, so a
`cog` or timeline layer there is refused with `LAYER_UNSUPPORTED` rather
than reported `ready` over an empty map. Not yet handled: a 16-bit image
shows nothing in a browser without `EXT_texture_norm16` and nothing reports
it (`deckSupport()` tells you whether the browser has either). Stretches and band composites are imagery work
for a later phase.

**What draws what.** `pmtiles-vector`, `raster-tiles` and `geojson` are
MapLibre style layers. `raster-tiles` is a server-rendered XYZ tileset as a
plain MapLibre raster source — the cheapest renderer here, and the one a
tile service's mosaic needs: no deck.gl, no reprojection, the service's own
`tileSize` (256 unless it says otherwise) and its own attribution. A `geojson` layer given a `source.url` is **fetched by the renderer**
and the parsed document becomes the source's `data`: handed to MapLibre as a
URL, a 404 or an HTML error page is reported only as a map `error` event, and
the layer sat in the list as `ready` with nothing drawn. A bad response or a
body that is not a GeoJSON document is `LAYER_LOAD_FAILED`.
`cog` is drawn by Development Seed's deck.gl-raster in one shared, interleaved
deck.gl overlay, so a raster can sit *between* two vector layers. deck.gl
arrives as one prebuilt module the first time a raster is added (446 KB gzip;
see [`vendor/README.md`](vendor/README.md)); a page with only vector layers
never loads it. `registerLayerRenderer(kind, factory)` adds or replaces a
renderer. A renderer is `{ add, remove, setVisible, setOpacity }` plus,
optionally, `styleLayerIds()`, `deckLayers(state, beforeId)`, `handle()` and
`cancel()` — the last called in place of `remove()` when the layer is removed
while its `add()` is still in flight, to abort a request nobody wants any
more. Declare `styleLayerIds()` for anything that owns MapLibre ids: it is
also how the manager decides which ids a replacement layer of the same id has
taken over, when an abandoned `add()` lands after a remove-then-re-add.

After `map.setStyle()`, which drops every added layer, the stack is put back
in the same order and state.

**Projections are local.** A COG is reprojected on the GPU from whatever CRS
it declares, and deck.gl-raster looks that CRS up by EPSG code: from proj4's
own definitions when it has one (4326, 3857, the WGS84 UTM zones), and from
`https://epsg.io/<code>.json` otherwise. Before its first layer the `cog`
renderer therefore calls `registerKnownProjections(deck)`, which defines the
UTM families imagery is published in — NAD83 (269xx), NAD83(2011)
(6328–6348), ETRS89 (258xx), SIRGAS 2000 (31965–31985), GDA94 (283xx),
GDA2020 (78xx) — so a NAIP or OpenAerialMap scene opens without that request
(measured: one request to epsg.io before, none after). `utmDefinition(epsg)`
gives the proj4 string, or `null`. A CRS outside those families still goes to
epsg.io; to avoid that, define it yourself before adding the layer —
`deck.proj4.defs('EPSG:2154', '…')`, or `deck.registerProjection(2154, wktOrProjjson)`.

**A COG with more than 8 bits a sample is given a display range.**
deck.gl-raster infers how to draw a file from its own TIFF tags, and a uint16
band becomes an `r16unorm` texture — the shader reads DN / 65535. A 2016
DigitalGlobe panchromatic scene in OpenAerialMap holds digital numbers around
450–1200, under 2% of that: black, on a layer that reports `ready` and whose
tiles all load. So the `cog` renderer finds a range, in this order, and
appends a `linearRescale` stage after everything deck.gl inferred (the nodata
test and the colour expansion still run first):

1. `spec.source.rescale`, `[min, max]` in the file's own digital numbers —
   what `@cngeo/stac`'s `layerSpecFor` puts there when the publisher declares
   `raster:bands[].statistics`. Nothing is read to learn it.
2. Otherwise the image's own pixels: the 2nd–98th percentile of **one tile of
   its smallest overview** (`stretchFromArray`), which for a 19,584-px scene
   is a single 306-px tile. Per-scene, measured, and said on the layer
   (`entry.note`, shown under its row in the panel): *"Shown at 508–1010
   (2nd–98th percentile of 93,636 pixels of its smallest overview)"*.

An 8-bit file is left exactly as deck.gl drew it — nothing read, nothing
stretched, nothing said — and so is one with no overviews, one whose sample
is wider than 16 bits, or one whose overview is all nodata: each says so on
the layer instead of being guessed at. The stretch rides on a private hook of
deck.gl-raster 0.10 (`_renderTileCallback`); a version that renames it draws
the file as it would have anyway, and `cogSupportsStretch(deck)` is the probe
that notices.

**Decoding survives a strict CSP.** Tiles are decompressed in web workers,
which the prebuilt bundle starts from a Blob URL. A page whose
Content-Security-Policy does not allow `blob:` in `worker-src` cannot start
one. That is probed once per page (`canStartBlobWorker()`); where it fails,
layers decode on the main thread instead — slower, and drawn, rather than
"ready" and blank.

### `new LayerControl({ manager, addProviders?, basemapStyleUrl?, collapsed? })`

The panel: toggle, opacity, drag to reorder, and a menu per row (right-click,
or Shift+F10) with remove, move and zoom. (Its Rename changes the row's label
in the panel only; the layer's `title` is not changed.) `control.ready`
resolves when it is on the map.

It is opengeos'
[maplibre-gl-layer-control](https://github.com/opengeos/maplibre-gl-layer-control)
0.18.3, loaded from a pinned URL, with three things added: it is themed by
the same `--cng-*` tokens as the geocoder, with dark mode; it is
keyboard-operable (Alt+↑/↓ on a row's checkbox reorders it; the menu takes
arrow keys, Enter and Escape); and it has an **Add** button.

A keyboard move rebuilds the panel's rows, so focus is put back on the row it
was on. That request is dropped the moment it is honoured, or the moment the
person clicks or focuses something else — a click into another control's text
box keeps the caret it was given.

**Every row that knows where it is also carries a "zoom to"**
(`.cng-layer-zoom-btn`, named `Zoom to <layer>`), from the layer's declared
`bbox` through `fitAreaBounds` — the menu's zoom is behind a right-click and
most people never find it, and for a stack of imagery scenes "show me that
one" is the commonest thing to want. A layer with no extent (a `geojson`
fetched by URL, a timeline) gets no button rather than a dead one. The
buttons are put back after every rebuild of the rows, which the panel does
whenever anything changes.

`addProviders` are what the Add button offers.
`urlAddProvider({ layersFromCollection })` accepts a `collection.json`,
`.pmtiles`, `.tif` or `.geojson` URL. Reading a STAC collection is passed in
because this package does not import `@cngeo/stac`.

`basemapStyleUrl` is the style whose own layers the panel collapses into its
one **Background** row. A refetch that fails leaves the previous url and
layer-id list in place — the panel goes on collapsing the style it last read,
rather than listing all 71 of its layers as rows — and says so with a
`console.warn` naming the url. `control.setBasemapStyleUrl(url)` changes it after the
panel is built, which is how the chooser below keeps that row honest: the
vendored panel reads the style document once in `onAdd` and has no way to
learn of a new one by itself.

#### Theming the panels

Every panel here declares the whole `--cng-*` set on **its own root
element**, so a token has to be overridden *there* — not on an ancestor. A
custom property declared on an element always wins over one it would
inherit, so a `:root { --cng-focus: … }` never reaches a panel:

```css
/* Each panel's own class. The defaults are declared inside `:where(...)`,
   which has zero specificity, so these win whatever order the stylesheets
   load in. */
.layer-control-panel, .layer-control-context-menu,
.cng-imagery-search, .cng-catalog-search, .cng-timeline {
  --cng-focus: #c92a2a;
  --cng-on-focus: #fff;
}
```

`TOKENS_LIGHT` / `TOKENS_DARK` (`layer-control-theme.js`) are the defaults,
and each panel follows `prefers-color-scheme`. `TimelineControl`'s
`theme: 'light' | 'dark'` overrides that for its own panel, because its track
is a canvas and cannot follow a media query — and it is a real two-class
rule (`.cng-timeline.is-dark`), so it also beats the one-class host rule
above. To re-colour a timeline that asks for a theme, say so as precisely:
`.cng-timeline.is-dark { --cng-bg: … }`.

### The basemap chooser

`createBasemapModel({ map, manager, basemaps?, initial?, layerControl? })` and
`new BasemapControl({ model, theme? })`.

A button showing the current basemap and a popover to pick another, over five
Portolan styles served keyless from `tiles.portolan-sdi.org`. Same split as
the Iceberg and catalog widgets: `createBasemapModel` holds every decision and
runs in Node, `BasemapControl` renders `model.state` and calls
`model.select(id)`. In the browser:
[`examples/layers-demo`](../../examples/layers-demo/index.html), whose
`verify.mjs` is what covers the control itself.

```js
import { LayerManager, LayerControl, BasemapControl, createBasemapModel, PORTOLAN_BASEMAPS } from '@cngeo/maplibre';

const manager = new LayerManager(map);
const control = new LayerControl({ manager, basemapStyleUrl: STYLE_URL });
map.addControl(control, 'top-right');

const basemaps = createBasemapModel({
  map,
  manager,                              // the satellite imagery is added to it, with `role: 'basemap'`
  basemaps: PORTOLAN_BASEMAPS,          // the default; any subset, or your own descriptors, also work
  initial: 'portolan-positron',         // the style you already gave the map: recorded, never applied
  layerControl: control,                // kept in step, so its Background row follows the pick
});
// Bottom-right, not top-right: the popover opens upward and the map container
// clips it against its own top edge.
map.addControl(new BasemapControl({ model: basemaps }), 'bottom-right');

await basemaps.select('satellite');
basemaps.state;      // { current, basemaps, status, note, error }
```

`model.state.status` is `'idle'` before the first pick, then `'loading'`,
`'ready'` or `'failed'`. `model.on(listener)` returns an unsubscribe;
`model.destroy()` drops the listeners **and takes the model's own imagery
layer (`BASEMAP_IMAGERY_ID`) off your `LayerManager`** — a basemap entry is
kept out of the panel's rows, so one left behind by a destroyed model would be
on the map, in no row, with nothing able to remove it, still reading tiles on
every pan. The style itself is left where it is: your map, your business.
`basemapStatusOf(state)` gives the one
line a panel shows for it, the same status-line pattern as `icebergStatusOf`,
except this one returns `{ tone: 'info' | 'error', line }` so a panel can
style a failure differently from the rest. It carries `state.note` for both
`'ready'` and `'idle'`, so a note that came with `initial` is shown before the
first pick too.

**`initial` names the style you have already applied yourself**; the model
records it and never calls `setStyle()` or adds a layer on construction. So a
descriptor that carries `imagery` — `satellite`, of the five — is **not** a
valid `initial` unless you added that imagery yourself, as
`BASEMAP_IMAGERY_ID` with `{ role: 'basemap' }`: otherwise the chooser reports
Satellite as current over a map with no mosaic on it, and the hybrid overlay
draws over nothing. The model cannot fix that for you from the constructor —
`createBasemapModel` is synchronous and `manager.add()` is not.

**A pick that fails after the style is on the map still moves `current`.**
Both the `style.load` backstop timing out and the satellite's imagery failing
to add report `status: 'failed'` with `current` already pointing at the NEW
id: by then the old basemap's imagery has been removed and `setStyle()` has
been given the new document, so the new style is what the map shows. Naming
the old one there would make the button, the checked row and the next pick of
either style all wrong.

`PORTOLAN_BASEMAPS` is frozen, and holds five descriptors: Positron, Paper,
Bright, Dark and Satellite. Each is
`{ id, title, styleUrl, imagery? }`, and only `satellite` carries `imagery`
(`{ url, attribution, sharpToZoom, note }`).

**Satellite is a hybrid style plus a COG.** `portolan-hybrid` ships no imagery
of its own: it is an overlay meant to draw over a satellite layer. The model
pairs it with a quarterly cloudless Sentinel-2 mosaic,
read as an ordinary `cog` LayerSpec and added to your own `LayerManager` with
`role: 'basemap'` — so it sits beneath every data layer, it is left out of the
layer panel's rows, and nobody can drag it to the top. The overview mosaic is
sharp to about zoom 9, which the chooser says on that row permanently rather
than only while it loads.

**A pick is safe to make while another is still loading.** The superseded one
never writes to `state` and never touches the map or the manager. A style that
cannot be fetched, or that answers 200 with an HTML error page, reports
`'failed'` and leaves the previous basemap where it was: `select()` fetches
and parses the style document itself, so a bad body is an ordinary
`LAYER_LOAD_FAILED` instead of a `style.load` that never arrives.

**A switch does not make your data layers read their data again.** `setStyle()`
drops every source and layer the style JSON does not declare, and
`LayerManager` adds the ready ones back — from what each renderer already
holds. Measured on 2026-12-29 against `layers-demo`'s OpenAerialMap `cog`
layer: a switch to Dark and a switch to Paper each cost **+0** requests to the
COG's host, where zooming to 15 cost +4 and panning and zooming to 16 cost +3
on the same counter. So a switch costs the styles' own tiles and nothing else.

To move the satellite mosaic to a newer quarter, edit the `imagery.url` in
`PORTOLAN_BASEMAPS` (`src/basemap-model.js`), or pass your own descriptor in
`basemaps`. Which quarters exist is published at
`https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/collection.json`;
the quarter is pinned rather than discovered so that no page pays for that
collection's JSON on load.

The chooser offers five of the twelve styles the host publishes, all at
`https://tiles.portolan-sdi.org/basemaps/styles/{name}.json` and listed at
<https://tiles.portolan-sdi.org/basemaps/>. To offer one of the other seven —
`portolan-light`, `portolan-paper-hybrid`, `protomaps-light`,
`protomaps-dark`, `protomaps-white`, `protomaps-black` or
`protomaps-grayscale` — add a descriptor of your own:

```js
const basemaps = createBasemapModel({
  map,
  manager,
  basemaps: [
    ...PORTOLAN_BASEMAPS,
    { id: 'protomaps-grayscale', title: 'Grayscale', styleUrl: 'https://tiles.portolan-sdi.org/basemaps/styles/protomaps-grayscale.json' },
  ],
});
```

Portolan style documents carry their own source attribution, which MapLibre
shows unaided, and the satellite credit reaches the map through the manager's
deck attribution box. So the control prints no credit of its own, and printing
one there would duplicate it.

### `new ImagerySearchControl({ search, manager, area?, time?, limit?, addAllMax?, collapsed?, fitPadding?, fitMaxZoom? })`

Find imagery scenes and add them to the map. A panel with where to search,
a date range, the property filters the collection offers, an order and
result cards; and on the map, the footprints of what was found.

```js
import { imageryProfile, ImagerySearch } from '@cngeo/stac';
import { LayerManager, ImagerySearchControl } from '@cngeo/maplibre';

const search = new ImagerySearch(imageryProfile(collection, { baseUrl: collectionUrl }));
const manager = new LayerManager(map);
map.addControl(new ImagerySearchControl({ search, manager }), 'top-left');
```

`search` is injected — an `ImagerySearch` from `@cngeo/stac`, or anything with
its `search()` and `layerSpecFor()` — because this package does not import
that one. The host owns it: call `search.close()` when you are done with it.

- **Where.** "This view" searches the map's bounds (a view of the whole world
  searches everywhere; one across the antimeridian searches both sides). Pass
  `area: () => Area | null` — the area your geocoder or draw tool holds — and
  the panel also offers "Selected area".
- **When.** Two date inputs; "to" is inclusive. `time: { start, end }`
  (`YYYY-MM-DD`) sets them initially. With no `time`, a partitioned archive
  starts on its last 30 days (`defaultTimeWindow(profile)`): a search with no
  dates has to plan every part of it, which on Sentinel-2 is a footer of
  about 8 MB per year. A single-file collection starts with no dates.
  `time: null` means none, whatever the collection.
- **Filters and order** are generated from `profile.filters`: a number input
  for a `max`/`min` filter, a menu for an `enum` whose values the collection
  lists, two inputs for a `range`. **Null means unknown:** a numeric filter
  keeps a scene that has no value in that column — a scene whose cloud cover
  was never recorded is not a cloudy scene. Choosing a category does not.
  Changing the order reorders the list at once (by searching again only when
  some matches are not shown).
- **Results** stream in as they are read, then settle into the sorted answer.
  The status line says what is shown out of what matched, and unfolds into
  how the search ran: the files and row groups read out of how many, and
  each pruning stage.
- **Add to map** hands the scene to the `LayerManager` as a `cog` layer. A
  scene that cannot be added says why on its card
  — or, when the list has moved on and it is no longer a card, in the
  panel's status line, named. Removing a still-loading layer from the layer
  panel is not a failure, and leaves the card addable again rather than
  "Added" over an empty map.
- **Every "add" and "zoom to" is one of two model primitives**, so the card,
  the map and "Add all" cannot drift apart:
  - **The add icon shows the state and is a toggle.** A plus for "not on the
    map", a tick (`aria-pressed="true"`) for "on it"; clicking a scene that
    is already added takes it off. Only *adding* is `aria-disabled` — still
    focusable, so clicking it does not throw focus to `<body>`.
  - **One click anywhere on a card** adds or removes it; **a double click
    zooms to it**; a **magnifier icon** on the card does the same from the
    keyboard. The single click waits `CLICK_DELAY_MS` (250) to see whether a
    second one follows, and the second (`event.detail > 1`) is left to the
    `dblclick` handler, so the two never both fire. A double click on one of
    the two ICONS is two presses of that icon and never a zoom — pressing a
    toggle twice leaves it where it started, and the map stays put.
  - **A click on a footprint** does what that scene's card would do, for
    whichever scene is highest in the list of results at that point
    (`model.topOf`). Hovering highlights the same one, so what is highlighted
    is always what a click would act on.
  - **Add all** runs down the top of the list, one scene at a time, up to
    `addAllMax` (default 10 — each `cog` layer opens a file of its own and
    keeps reading tiles, and "all" of a 200-scene answer is not a thing to
    hand a browser). The button becomes its own Stop while it runs, and
    stopping keeps what already landed.
- **Footprints** are one GeoJSON source and two style layers
  (`cng-layer-imagery-footprints--fill` / `--line`), kept just above the
  layer stack and below the labels — so they stay visible over an image you
  add. Hovering a card highlights its footprint, and the reverse. Only the
  hovered footprint is filled: scenes overlap, and a faint fill on each
  stacks into solid colour. The ids above are the **first** panel's: a second
  `ImagerySearchControl` on one map derives its own
  (`cng-layer-imagery-footprints-2`…) so the two do not share one source,
  one pair of layers and one `setTopLayers` owner.
- **The cards keep their elements.** A batch arriving, or another search,
  reconciles the list by scene id rather than replacing it, so focus stays
  on the button a keyboard user is on. Each "Add to map" is named after its
  scene (`aria-label`), and while a scene is being added or is added its
  button is `aria-disabled` — still focusable, so clicking it does not throw
  focus to `<body>` — and the model refuses a second add anyway.

`control.search()` runs a search programmatically; `control.model` is the
state. The control survives `map.setStyle()` (its footprints are put back)
and being removed and added again, as a React wrapper does to one instance;
it makes a new model then, so read `control.model` rather than keeping a
reference to it.

Not tested in `npm test`: the panel's DOM. There is no DOM in the unit
suite, so everything the panel decides lives in the model (`statusOf`,
`whereFromFilters`, `defaultTimeWindow`, add, order), which is unit-tested,
and the panel itself is checked in a real browser by
`examples/imagery-search/verify.mjs`.

Everything from a remote document reaches the panel as text; a thumbnail is
shown only from an `http(s)` URL, lazily.

**Without the panel.** `createImagerySearchModel({ search, manager, fit?, addAllMax? })`
is the same state with no DOM — `setArea`, `setTime`, `setFilter`, `setSort`,
`run`, `cancel`, `hover`, `add`, `remove`, `toggle`, `focus`, `topOf`,
`addAll`, `cancelAddAll`, `on('change')`, `destroy` — for a host with its own
UI. The model holds no map: `focus(sceneId)` resolves the scene's boxes and
hands them to the `fit` you pass in (the panel passes `fitAreaBounds`), and
reports `false` when there was nothing to move to.
`footprintsGeoJson(scenes, hoveredId)`, `sceneBboxes(scene)` and
`areaFromBounds([w, s, e, n])` are exported too.

**Drawing something of your own just above the stack.** Add your style
layers before `manager.anchor()` (the layer the stack sits below), then
declare them: `manager.setTopLayers([ids, bottom first])`. The declaration
matters. deck.gl puts an image's layer group *directly* under whatever it is
slotted beneath and moves it back there on every update, so a layer you
merely insert under the labels ends up beneath the next image added. Declared,
the stack is slotted under your layers instead. Declare again after
`map.setStyle()`; `setTopLayers([])` lets go — and an owner that lets go
keeps its place in the order, so declaring again does not put it above
someone who declared later.

### `new QueryBuilderControl({ columns?, conditions?, title?, help?, collapsed?, onRun?, onClear? })`

Rows of a column, an operator and a value, which all must hold. Every
decision about the query — which columns are offered, which operators each
kind takes, which rows are finished, what is wrong with a value, what the
conditions compile to — belongs to [`@cngeo/spec`'s condition
model](../spec/README.md#the-condition-model); this control is the DOM.

It deliberately does **not** run the query. A query needs a dataset, an
engine, a cache and somewhere to put the rows; the host owns all four. The
panel emits `run`, the host answers with `setStatus` / `setBusy`.

```js
import { queryRows, filterFromConditions, columnsFromParquetSchema, filterableColumns } from '@cngeo/extract-core';
import { QueryBuilderControl } from '@cngeo/maplibre';

const control = new QueryBuilderControl({ title: 'Query' });
map.addControl(control, 'top-left');
control.setColumns(filterableColumns(columnsFromParquetSchema(metadata, { geometryColumn })));

control.on('run', async (conditions) => {
  control.setBusy(true);
  // One compile: `filterFromConditions` returns the `warnings` and
  // `unsupported` that `setCompileNotice` reads.
  const compiled = filterFromConditions(conditions, { bbox: covering, geometryColumn, limit: 200 });
  control.setCompileNotice(compiled);
  const { filter, area } = compiled;
  const { rows } = await queryRows(dataset, area, filter, { geometry: 'geojson' });
  control.setStatus(`Matched ${rows.length} rows.`);
  control.setBusy(false);
});
control.on('clear', () => { /* the reader emptied it */ });
```

| member | notes |
|---|---|
| `setColumns(columns)` | Offer another file's columns. Passed through `filterableColumns`, so a geometry in another CRS or a struct is never offered. A row naming a column this file lacks is kept and still shown. |
| `setConditions(list)` / `conditions` / `completeConditions` | The rows. `completeConditions` is what a run reads. |
| `on('run' \| 'clear' \| 'change', fn)` | Returns an unsubscribe. `run` carries the complete conditions. |
| `run()` | What the Run button does: validate, then emit. Returns whether it emitted. An invalid row is named instead, and focus moves to the box that is wrong. |
| `setStatus(text \| { tone, line })` / `setBusy(busy)` | What the panel says under the buttons; `busy` disables Run and says "Running…". |
| `setCompileNotice(compiled)` | Say, in words, whatever `compileConditions` could not do — an unsupported operator, a LIKE wildcard, a rounded integer. `null` clears it. |
| `compileNotice(compiled)` / `validationNotice(problem)` / `OPERATOR_LABELS` | The same wordings, exported, for a host that says them somewhere else. |

The column picker is a plain `<select>`, not the combobox `GeocoderControl`
builds: a combobox earns its ARIA when the list is a ranked search over
thousands of rows, and a file's columns are a short fixed list that a screen
reader and a phone keyboard already handle best. A value keystroke never
rebuilds its row, so the caret and an IME survive; a column or operator
change does rebuild (both the operator list and the kind of value box follow
from the column) and focus is put back where it was. Buttons carry
`data-cng-action="add" | "run" | "clear"`, so automation finds them by what
they do rather than by their label.

Live in [`examples/parquet-query`](../../examples/parquet-query/).

### `new CatalogSearchControl({ index, manager, limit?, collapsed?, useView?, title? })`

Find collections in a catalog and add them to the map. A search box, an
"only this map area" switch, a menu per facet, and result cards.

```js
import { CatalogIndex } from '@cngeo/stac';
import { LayerManager, LayerControl, CatalogSearchControl, catalogAddProvider } from '@cngeo/maplibre';

const index = new CatalogIndex('https://registry.portolan-sdi.org/v0.1/collections.parquet');
const manager = new LayerManager(map);
const catalog = new CatalogSearchControl({ index, manager });
map.addControl(catalog, 'top-left');
// "Add" in the layer panel leads to it:
map.addControl(new LayerControl({ manager, addProviders: [catalogAddProvider(catalog)] }), 'top-right');
```

`index` is injected — a `CatalogIndex` from `@cngeo/stac`, or anything with
its `load()`, `search()` and `resolve()`.

- **Typing** searches after 200 ms; each search supersedes the last.
- **Only this map area** keeps what intersects the view and ranks a local
  collection above a global one for the same words. It follows the map as it
  moves.
- **Facets** — catalog, licence, and (when the index has a `render` column)
  what a collection draws as — each show how many results a choice would
  leave.
- **Hovering a card** shows that collection's extent on the map.
- **Add to map** resolves the collection and adds every layer of it that can
  be drawn. A collection that is a table, an imagery archive, or something
  nothing here draws **says so on its card** instead of adding nothing in
  silence; one that is partly drawable adds what it can and names the rest.
  When the result is no longer a card — another keystroke, or a `moveend`
  re-ran the search while the collection JSON was being fetched — that
  message is said in the panel's status line instead, with the collection's
  title, rather than dropped.
- A result whose layers are removed from the map can be added again — a
  layer removed from the layer panel *while it is still loading* included.
- **The cards keep their elements** across searches (reconciled by result
  key), each "Add to map" is named after its collection (`aria-label`), and
  a button for something being added or added is `aria-disabled` rather than
  `disabled`, so clicking it does not throw focus to `<body>`.
- **Collection ids repeat across catalogs** (the registry has 23 shared by
  drawable collections: two `place`, two `land_use`…), and a layer is named
  after its collection. So a layer already on the map counts as "this one"
  only when its *source* is the same; a different dataset with the same id is
  added beside it as `<catalog>/<id>`.

`control.search(text)` runs a search; `control.show()` opens the panel and
focuses its box; `control.model` is the state. Like the imagery search, it
survives `map.setStyle()` and being removed and added again, and its DOM is
checked in a browser by `examples/catalog-search/verify.mjs` rather than in
`npm test`.

`createCatalogSearchModel({ index, manager })` is the same state with no DOM
(`setText`, `setUseView`, `setArea`, `setFacet`, `run`, `add`, `hover`,
`on('change')`, `destroy`); `catalogStatusOf(state)` and
`extentsGeoJson(results, hoveredKey)` are exported too.

**Two search panels on one map** each keep layers of their own above the
stack (footprints, an extent). `LayerManager.setTopLayers(ids, owner)` is per
owner for that reason: one declaring does not undo the other. Two panels of
the *same kind* do not collide either: the first keeps the documented ids
(`cng-layer-catalog-extent`…) and each later one derives its own with a
numeric suffix, which is also what it owns its top layers under.

### A timeline layer, and `new TimelineControl({ manager, layer, metricLabel?, autoplay?, speed?, loop?, theme? })`

A histogram of time under the map, with a selection that decides what the
map draws, over data published as **chunks** — files that each cover a span
of time. The chunks are one layer:

```js
import { chunksFromTemplate } from '@cngeo/timeline';
import { LayerManager, LayerControl, TimelineControl, describePmtilesChunk } from '@cngeo/maplibre';

const BASE = 'https://data.source.coop/portolan-mirrors/firms-catalog/detections';
// The overview says its own span: it is rebuilt less often than the years are.
const overview = await describePmtilesChunk(`${BASE}/alltime.pmtiles`);   // { unit: 'month', start, end, url, format }
const fires = {
  spec: 'cng-layer/1.0',
  id: 'fires',
  title: 'Active fires',
  kind: 'timeline',
  source: {
    chunks: [
      ...chunksFromTemplate({ template: `${BASE}/year={YYYY}/fire-{YYYY}.pmtiles`, period: 'year', start: '2000-11-01' }),
      { ...overview, id: 'alltime' },
    ],
    aggregate: { layer: 'aggregate', idProperty: 'a5_cell' },   // cells with a count_YYYYMMDD column per day
    points: { layer: 'features', property: 'day' },             // features that each carry their own day
  },
  attribution: [{ text: 'NASA FIRMS' }],
};

const manager = new LayerManager(map);
map.addControl(new TimelineControl({ manager, layer: fires, metricLabel: 'detections' }), 'bottom-left');
map.addControl(new LayerControl({ manager }), 'top-right');   // the timeline is one entry in it
```

The page must be able to resolve **`@cngeo/timeline`** (one more line in the
import map): this package loads it the first time a timeline layer is added,
and not before, so a page with no timeline never needs it. In Node or a
bundler: `setTimelineModules(await import('@cngeo/timeline'))`.

**The layer** (`kind: 'timeline'`). `source`:

| | |
|---|---|
| `chunks` | Chunk descriptors: `{ id, start, end, unit, format, url, priority? }`. See [`@cngeo/timeline`](../timeline/README.md); `chunksFromStac` in `@cngeo/stac` builds them from a collection. |
| `aggregate` | `{ layer?, prefix = 'count_', idProperty?, maxzoom? }` — a vector layer whose features have a count per bucket. Within a chunk the selection is the **sum of its columns**, so moving it recolours the map and fetches nothing. A selection that spans chunks is drawn by each of them from its own columns: a cell present in two is drawn twice, each coloured by its own share, not once by the total. `false` when the archive has none. |
| `points` | `{ layer, property, minzoom?, color? }` — a layer of features that each carry their own day (`20240105`, or an ISO date). The selection filters them on the GPU. `color` is an `[r, g, b, a]`, or data: `{ property: 'frp', stops: [[0, '#4a5bd4'], [50, '#c9cf4a'], …] }`. |
| `stops` | Cell colours by count: `[[1, '#2c3d5a'], …]`. Default: `@cngeo/timeline`'s `COUNT_RAMP`. |
| `cap` | Most big chunks a view loads. Default 3. |
| `open` | `{ selectDays = 5, viewDays = 100 }`: where it opens, counted back from the end of the record. |

A `source` is plain data (it is part of a `LayerSpec`), so nothing in it is a
function.

An archive's time axis is read from its own metadata — a `cng:timeline`
(or `firms:timeline`) declaration `{ unit, min, max }`, else the bucket
columns its `vector_layers` declare — never from a sampled feature. A chunk
whose span is not in its name (a rolling "latest", an overview that lags the
present) can say its own:

```js
import { describePmtilesChunk } from '@cngeo/maplibre';
const latest = { ...(await describePmtilesChunk(`${BASE}/fire-latest.pmtiles`)), id: 'latest', priority: 1 };
// { unit: 'day', start: '20261118', end: '20261125', url, format: 'pmtiles', id: 'latest', priority: 1 }
```

A descriptor that claims more than its archive holds shows the difference as
loaded-and-empty: false zeros.

However many chunks are mounted, the layer manager has **one entry**: hide,
fade, reorder and remove act on all of it. `manager.handle(id)` is its
**session** — `state`, `on('change')`, `setView()`, `setSelection()`,
`retry()`, `tiles()` — for a host that wants its own controls. A **hidden**
timeline paints nothing and goes on loading, so its track still counts what
is in view. A chunk that will not load is a note on the layer, a gap in the
track and a Retry in the panel; the layer itself fails only when it has never
shown anything and cannot — one year answering a 520 in the middle of a
session is not that. A *tile* that fails is a note too, with how many: its
chunk is otherwise "loaded", and the hole it leaves in the map and the short
count in the track would say nothing.

An archive that has been opened stays open while the layer is on the map
(the eight most recently used), and its tiles' bytes stay in a 64 MiB cache:
going out to months and back in does not fetch the year again.

**The control.** Drag the selection or its handles; drag elsewhere to pan;
wheel or pinch to zoom; shift-drag to draw a selection; arrow keys move it.
Spans (7 days … All), zoom and fit buttons, two date inputs, step and
play / pause with a speed. Zoom out far enough and the track changes from
days to months, when the chunk set has a monthly chunk to show them with; in
again and it changes back. What is not loaded is hatched, not drawn as zero,
and the status line says how much of the selection that is.

- `layer` is the id of a timeline layer already in the manager, or a spec to
  add. **Removing the control leaves the layer** — including a layer the
  control added itself from a spec: it stays in the manager, as a row in the
  layer panel, and is the host's to `manager.remove(id)`. `onRemove` undoes
  only what the control put on the page.
- **When its layer goes** (removed from the layer panel, say) the transport
  comes to rest: the button reads "Play" with `aria-pressed="false"`, and it,
  the step buttons, the spans, the zoom buttons and the date inputs are
  disabled — none of them has anything to drive — while the status line says
  the layer is not on the map. Putting the layer back re-enables them.
- Playback holds while the next chunk is loading. With
  `prefers-reduced-motion` nothing plays by itself and nothing runs faster
  than a step a second.
- `control.ready`, `control.session`, `control.play()`, `control.pause()`.
- It survives `map.setStyle()` and being removed and added again. Its DOM is
  checked in a browser by `examples/timeline-firms/verify.mjs`.

**Without the panel.** `createTimelineModel({ session, metricLabel? })` is the
same state with no DOM: `{ state, on('change', fn), destroy() }`, where
`state` is `{ status, presets, inputs, unit }` and only fires `'change'` when
one of those is actually different (deep-compared, not every session event).
`session` is a timeline layer's `manager.handle(id)`, or anything with its
`timeline`, `state` and `on('change', fn)`. The pieces it is built from are
exported too, each pure and independently usable against a session's `state`
and `@cngeo/timeline`'s own exports (passed as `timeline` below):

| | |
|---|---|
| `timelineStatusOf(state, { timeline, metricLabel?, tiles? })` | `{ tone: 'info'\|'error', line }` — the status line, from the *selection*, not the view, so panning says nothing new. `tiles` (`{ selected, loaded }`) adds a tile count while loading. |
| `presetsFor(axis, timeline)` | The preset spans shorter than the axis (`'7d'`, `'30d'`… on a daily axis; `'1y'`, `'5y'`… on a monthly one), plus always `{ id: 'all', label: 'All', buckets: null }`. `[]` with no axis. |
| `inputsFor(state, timeline)` | What the two date inputs hold: `{ type: 'date'\|'month', from, to, min, max }`, ISO strings bounded by the axis. `null` with no axis or selection. |
| `selectionTotal(state, timeline)` | What the bars inside the selection add up to, from `state.histogram`. `0` with no axis or selection. |
| `notLoadedBuckets(state, timeline)` | How many buckets of the selection fall inside `state.gaps` — what the "N days not loaded" part of the status line counts. |

**Another chunk format.** `pmtiles` is built in. `registerChunkFormat(name,
factory)` adds one for `chunk.format: name`: a `ChunkFormat` from
`@cngeo/timeline` whose mounts also return `layers(state, beforeId)` (deck.gl
layers). `pmtilesChunkFormat()` is exported as the example.

### An Iceberg layer, and `new IcebergControl({ manager, url?, maxFeatures?, maxBytes?, copy?, dropOnMap?, onError?, theme?, model? })`

An Apache Iceberg table on the map, and a panel to open one and travel
through its snapshots. Working example:
[`examples/iceberg-viewer`](../../examples/iceberg-viewer/index.html), checked
against live Iceberg tables by its `verify.mjs` (55 checks).

```js
import { LayerManager, LayerControl, IcebergControl, icebergAddProvider } from '@cngeo/maplibre';

const manager = new LayerManager(map);
const iceberg = new IcebergControl({ manager, maxFeatures: 2000 });
map.addControl(iceberg, 'top-left');
// The layer panel's "Add" button leads to it.
map.addControl(new LayerControl({ manager, addProviders: [icebergAddProvider(iceberg)] }), 'top-right');

iceberg.openUrl('https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/snapshots_basic/collection.json');
```

The panel has two halves. **Open**: one field that takes a table's
`metadata.json`, a table *root*, a STAC collection or a STAC catalog to walk —
told apart by what comes back, never by how the URL is spelt (that is
`@cngeo/stac`'s `resolveIcebergInput`) — plus a drop target, a file input and
a directory input. **Drive**, for the Iceberg layer on the map: its snapshot
list, what was read and whether it is the whole table or a sample,
follow-the-view, refresh, remove, and errors with a retry.

Reading is bounded two ways. `maxFeatures` caps one read, and the view narrows
it: when `source.followView` is not false, a `moveend` re-reads the table for
the new bounds, debounced by `VIEW_DEBOUNCE_MS` (400 ms) with the read in
flight aborted. The narrowing is what lets whole data files be skipped from
their manifest bounds before any of them is opened. Hiding the layer stops the
painting, not the fetching; remove it to stop the reads.

**When what is drawn is a sample, the layer says so.** `manager.list()`'s
`note` carries the sentence (`Showing the first 2,000 features of 20,000
rows — a sample, not the whole table`), and the panel shows it. A feature
count that is really a limit is the one bug this widget could ship that
nobody would notice.

A layer is added once and then framed: `IcebergTable.extent()` reads the
table's bounds from the manifests, with no data file opened, and the model
fits the map to them. Without that, a dropped Swiss table on a map of the
United States read correctly and drew nothing.

**The session**, the same seam the timeline uses:

```js
const session = manager.handle(layerId);
session.state;              // { status, snapshots, snapshotId, schema, result, followView, extent, error, … }
session.on((state) => …);   // every read, every snapshot change
await session.setSnapshot('4298204015066639315');   // time travel: re-reads and redraws
await session.setFollowView(false);                 // read everywhere, bounded by the limit
await session.refresh();
```

The first read is the layer's `add()`: if it fails, `add()` rejects and the
layer stays in `manager.list()` with `status: 'error'` and its own
`ICEBERG_*` code. A *later* read — a snapshot change, a pan — does not take
the layer down: what was drawn stays drawn and the error is on the session,
for the panel to show.

`createIcebergModel({ manager, map?, resolveInput?, openLocal?, classifyLocal?, openTableWith?, maxFeatures?, maxBytes?, copy? })`
is the panel without the DOM: `resolve()`, `drop()`, `toggle()`,
`selectAll()`, `add()`, `select()`, `setSnapshot()`, `setFollowView()`,
`refresh()`, `remove()`, `destroy()`, `setConditions()`, `setSort()`,
`updateCopy()`, with `state` and `on()`. Everything the
panel decides is there and is tested in Node;
`icebergStatusOf(state)` is the one line it prints.

#### Checking the table out: `copy`

`new IcebergControl({ manager, copy: true })` — or `copy: { budget, maxRows }`
— reads each table **once** into a working copy
(`@cngeo/extract-core`'s, documented
[there](../extract-core/README.md#the-working-copy)) and holds the rows.
Filtering, sorting and panning are then local, instant and exact; the
re-read-per-view behaviour above is what you get without it, and remains the
default. On a `LayerSpec` the field is `source.copy`.

```js
const session = manager.handle(layerId);
session.state.copy;       // the provenance: { scope, complete, rows, totalRows, totalRowsExact, bytes, byteLimited, rowLimited, reason }
session.state.view;       // { count, bounds } -- what is drawn, counted off the copy, exact
session.state.coverage;   // 'inside' | 'partial' | 'outside' for the current view
session.state.definition; // what the copy is OF: { area, conditions }
session.setConditions([{ id: 1, column: 'id', kind: 'text', op: 'contains', value: '107' }]);  // local
session.setSort({ column: 'id', direction: 'desc' });                                          // local
await session.updateCopy({ area });   // the one network action after the first fill
```

`copyStatusOf(layer)` is the sentence, and it leads with the **scope** rather
than the count: "1,204 features" is the whole truth about a copy of a table
and a dangerous half of it about a sample. A subset names what narrowed it —
an area, a filter, or both.

Three things worth knowing before you turn it on:

- **The first fill is sized to the table**: whole under the row rail, the
  current view over it (a table that states no row count is assumed big). So
  a big table still prunes files and row groups from the view's own box, in
  the table's own CRS.
- **A map move costs nothing** with a copy in hand — no debounce, because
  there is nothing to debounce. A snapshot change is still a refetch: another
  snapshot is another table. A layer with `followView: false` does not even
  re-query the copy on a move: every row held is drawn wherever the map is,
  so only the coverage sentence can change.
- **`setConditions` and `setSort` both throw `COPY_INVALID` on a layer with
  no copy**, rather than recording a filter or an order that is applied to
  nothing.
- The engine arrives lazily, like everything else here:
  `setCopyEngineModules(core)` beside `setIcebergModules()`, both checked
  when a copy layer is added rather than at load.

`icebergSpecFromTable(entry, { maxFeatures?, maxBytes?, copy?, followView? })`
turns a resolved table into a validated `iceberg` `LayerSpec`. Its `id` is the metadata URL's
host and path, so two tables never claim one id, and the same table added
twice is refused by the manager rather than drawn twice.

A **dropped** table is read from `File` objects the page holds, which no spec
can carry, so the spec is `{ local: true, ref }` and the open table is handed
over separately: `provideIcebergTable(ref, table)`. Call it yourself to draw a
table you opened — and **keep the disposer it returns**: the renderer never
closes a table it did not open (the page owns it), so forgetting it and
closing it when the layer goes is the caller's job. `IcebergControl`'s model
does exactly that for a dropped table, including closing one it offered and
nobody added. `entriesFromDataTransfer(dataTransfer)` is the drop walk —
a dropped folder is not in `dataTransfer.files` at all, only in
`webkitGetAsEntry()`, whose `readEntries()` returns at most 100 entries per
call in Chromium and must be called until it comes back empty.

The drop handling is this control's own rather than
`@cngeo/upload-core`'s `attachDropTarget`, whose contract is "a dropped file
becomes an `Area`" and which parses what it is given as GeoJSON. What is
borrowed is its two hard-won rules: a drop target with no error path silently
does nothing, so `onError` is not optional; and a hidden `<input
type="file">` must be wired to the same handler, because it is the only path
browser automation can drive — here there are two, one of them a directory
input.

`icebergAddProvider(control)` opens the panel, the shape
`catalogAddProvider` already has. `icebergAddProvider()` with no control
builds a small form of its own, for a page with no Iceberg panel.

### `createSelectionStore(options?)`

One model of *which rows of this collection are we talking about*, for every
view that shows them. A query panel, a scene search, a slice switcher and a
layer that draws the result all read and write this one object, so they
cannot disagree — the "one query core, many linked views" half of the
seamless-raster design.

```js
import { createSelectionStore, QueryBuilderControl } from '@cngeo/maplibre';
import { seamlessTiers } from '@cngeo/stac';

const plan = await seamlessTiers(collection, { baseUrl });
const store = createSelectionStore({
  conditions: plan.selection.conditions,      // the publisher's own default selection
  sliceProperty: plan.mosaic.sliceProperty,
  covering: { kind: 'struct', column: 'bbox' },
});

store.bindQueryBuilder(queryControl);    // the panel edits the conditions, both ways
store.bindImagerySearch(searchModel);    // the window and the hover, both ways
store.where();                           // the compiled Predicate rows, base rule included
store.filter().filter;                   // the whole FilterSpec: where + area + time + columns
```

- **The reader's conditions AND onto the publisher's rule, they do not
  replace it.** That is `filterFromConditions({ base })` from
  [`@cngeo/spec`](../spec/README.md#the-condition-model), and this store is
  what uses it; the base is the collection's `mosaic:default.filter` and the
  slice test.
- One compile. `where()`, `filter()` and `describe()` all come from the same
  call, so what a panel says a reader is looking at is what was run.
- `setSlice()` clears the picked scene: a scene belongs to the slice it was
  found in.
- `on('change', (state, what) => …)` says *what* changed — `conditions`,
  `slice`, `area`, `time`, `scene`, `hovered`, `columns` — so a view that
  only cares about the hover does not re-read a file. `key()` changes only
  when the answer would.
- `setTable({ covering, geometryColumn })` when a file's footer has been
  read: `is within box` compiles to comparisons on the covering, and without
  one it is honestly `unsupported` rather than quietly approximated.

### `createSeamlessRasterLayer({ map, manager, plan, store, search, … })`

The ladder from [`seamlessTiers`](../stac/README.md#seamlesstiers), on a map.
Working example:
[`examples/seamless-raster`](../../examples/seamless-raster/index.html).

```js
const layer = createSeamlessRasterLayer({ map, manager, plan, store, search });
layer.on('change', () => {
  indicator.textContent = layer.state.showing.line;        // 'Showing source data: 3 images…'
  indicator.classList.toggle('is-source', layer.state.showing.source);
  links.replaceChildren(...layer.state.items.map(sceneLink));   // one link per scene drawn
});
await layer.start();
```

- It owns the tier swap: at every view it works out which rungs are in play
  and adds or removes them through the `LayerManager`. Layers a reader added
  themselves are never touched — the ones it owns are prefixed
  `cng-seamless:<plan id>:`.
- **One read serves both the footprint and the item tier**, keyed on the
  selection, the rounded viewport and the zoom floor. Panning inside a view
  that has been answered reads nothing.
- The budget is enforced on the read's **plan**, which arrives before any
  row: over the cap, the read is cancelled, `state.refused` says in words
  what was asked for, and nothing is drawn. The cost of a refusal is the
  file's footer.
- `state.showing` is the indicator's text and whether it is the source data
  — the latter only when the items' own pixels are on the map.
  `state.items` carries, per scene, the id, the title, the layer it was
  drawn as, and a link to the scene itself.
- `slices()` is a switcher's model, and says whether choosing another slice
  needs the host to fetch another collection (for a series it does: the
  slice IS the collection). `setPlan(next)` swaps one for another and takes
  the old tiers off.

### Loaders

Three third-party modules load lazily, each from an exact pinned URL, each
with an injection seam for a bundled host: `setDeckModules()`,
`setPmtilesModules()`, `setLayerControlModules()`. A failed load rejects with
a coded error — `DECK_LOAD_FAILED` for the deck.gl bundle, `NETWORK` for the
other two — and is not remembered, so the next call tries again.
`setDeckModules()` is refused (`DECK_MODULES_INVALID`) once a load has begun
*or* once another set has been injected, because some caller may be holding
it; the same object again is a no-op, and `clearDeckModules()` resets. `@cngeo/timeline` loads
the same way, the first time a timeline layer is added, by the bare
specifier the page's import map resolves: `setTimelineModules()`.

`@cngeo/stac` loads the same way again, the first time an `iceberg` layer is
added or the Iceberg panel resolves a URL: `setIcebergModules(stac)`. So a
page with an Iceberg layer **must** map `@cngeo/stac` — and
`@cngeo/extract-core` and `@cngeo/spec`, which it imports — or the layer fails
when it is added, not at page load, with `ICEBERG_READER_UNAVAILABLE`.
Importing `@cngeo/stac` fetches no Iceberg code: icebird is loaded by that
package, from its own pinned URLs, when a table is first opened.

The renderer hands `@cngeo/stac` the 221 UTM definitions `projections.js`
already generates, so an Iceberg table in a UTM zone is reprojected without
asking epsg.io for a definition on the path to the first feature.

---

## Dropdown states

Besides plain options, the listbox renders: a spinner row while loading or
searching, an error row with a Retry button, a `No matches for "…".` row,
and — when geocoder-core's fuzzy fallback produced the results (every
`rank.matchClass` is `'fuzzy'`, which only happens when the prefix search
found nothing) — a non-interactive caption row above them:
*No exact matches — showing close matches.* (`li.cng-fuzzy-note`,
`role="presentation"`, excluded from keyboard navigation and click
handling). A custom `renderItem` only replaces option contents; the caption
still renders.

## Gotchas

**`options.geocoder` has no default.** The design doc listed a
`new Geocoder()` default; that is now marked planned-not-implemented in its
§8, deliberately. With no `geocoder`, the control renders and
accepts typing but every search is a silent no-op (`_doSearch` returns early)
and `_onPick` throws on `this.geocoder.select`. This is deliberate — it keeps
`@cngeo/maplibre` from importing `@cngeo/geocoder-core`, so a page that only
wants `addAreaLayer` does not pull in a parquet reader — but it means you must
always pass one. `geocoderOptions` is accepted and ignored for the same reason.

**Add the control on `map.on('load')`.** `onAdd` calls `addAreaLayer`, which
calls `map.addSource`/`addLayer`, which MapLibre refuses before the style has
loaded. Adding it too early throws.

**`createDrawTool` draws one ring, with no snapping or self-intersection
check.** Polygon is click-to-add-corner and nothing more: no holes, no
multi-part shapes, no vertex snapping, and a ring you cross over yourself is
emitted as drawn. For anything richer, pass your own draw library's GeoJSON
to `@cngeo/upload-core`'s `areaFromGeoJson` and you get the same `Area` with
`source: 'upload'`.

**`createEditTool` edits one ring.** Holes, and every polygon in a
`MultiPolygon` other than the one with the largest exterior ring, are not
editable — they pass through the edit unchanged, not dropped.

**A `renderItem` string goes through `innerHTML`.** If any of it comes from the
index, you are trusting the index's `name` column. Return a `Node` instead if
that matters to you. The default renderer uses `textContent` throughout.

**The attribution line only appears after a selection.** It renders from
`Area.provenance.attribution`, which does not exist until there is an `Area`.
If you need attribution visible from page load (and for ODbL data you probably
do), read `geocoder.attribution` after `load()` and render it yourself.

**One document click listener per control instance.** `onRemove` cleans it up;
dropping a control without calling `onRemove` leaks it.

## Tests

Nothing here is unit-tested directly: it is DOM wiring against a live
map instance, which is better verified for real.

```bash
python3 serve.py 8000 &
node examples/geocoder-simple/verify.mjs 8000       # control renders, loads on focus, selects, draws, attributes
node examples/geocoder-demo/verify-live.mjs 8000   # ADM0/1/2, progressive upgrade, 0 console errors
node examples/download-demo/verify.mjs 8000    # the control feeding @cngeo/extract-core
```

Those assert on `map.getSource('cng-area-display')._data`,
`aria-activedescendant` after an arrow key, and the rendered
`.cng-attribution` text — not on screenshots.

`packages/maplibre/test/` holds unit tests for the pure combobox helpers as
they are extracted from the control.
