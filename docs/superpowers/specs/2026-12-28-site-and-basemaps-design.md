# Portolan basemaps, a basemap chooser, and a site that leads with the widgets

Date: 2026-12-28
Branch: `worktree-site-refresh`, from `origin/main` with `feat/iceberg-layer` merged in

## Intent

Three pieces of work that share a surface:

1. Every demo draws on a Portolan basemap style instead of OpenFreeMap or Carto.
2. A basemap chooser becomes a real widget in `@cngeo/maplibre`, including a
   satellite option built from the Sentinel-2 quarterly mosaics.
3. The site is rebuilt so the widgets are the first thing on it.

### Why

Someone who lands on this site should leave knowing what widgets exist, and if
they are interested, point their coding agent at the site and build an app with
these packages or on the pattern they show. The site today works against that.
The widgets sit behind a "See it running" link on a second page, five of them
are filed under "Real datasets, end to end" where nobody looks for a widget, and
the first screen is given over to import maps and a warning about
`python3 -m http.server`.

The basemap work serves the same end. A visitor who sees Portolan cartography
across every demo reads these as parts of one stack, and a chooser is a widget
the library is currently missing.

## Goals

- A visitor can name the available widgets from the first screen, without
  clicking through.
- An agent can be pointed at the site and find machine-readable instructions.
- Every demo uses a Portolan basemap style, OpenLayers demos included.
- A basemap chooser ships as a widget, with satellite imagery drawn from
  published cloud-native files by the same COG machinery the library already has.
- Developer setup stays available, one click away, for the person who wants it.

## Non-goals

- No rewrite of `LayerControl`. Chris plans to redo that panel. One setter is
  added to it (see C3 below); its internals are left alone.
- No change to `@cngeo/spec`. The basemap role is a `@cngeo/maplibre` concept.
- No new package. The chooser goes in `@cngeo/maplibre`.
- No change to what the demos themselves demonstrate, beyond their basemap.

## Anti-goals

Things that would make this a failure even if it shipped:

- A satellite layer that draws nothing and reports `ready`. This library's own
  guidance calls that out as the bug nobody notices.
- A chooser that hides a licence.
- A landing page that is prettier and still does not say what the widgets are.
- Demos that no longer pass their `verify.mjs` scripts.

## Constraints

Found by reading the code and by three throwaway spikes, each run against live
data and then deleted.

### One interleaved deck overlay per map, but two anchors within it

A second `LayerManager` holding deck layers fails with `MapLibreOverlay supports
one interleaved overlay per map`. Measured: a manager anchored beneath the style
holding the satellite COG, plus a host manager holding a second COG, and the
second `add()` rejected with `LAYER_LOAD_FAILED`.

So the satellite imagery lives in the host's own `LayerManager`. The question
that follows is whether one overlay can draw its layers at two different points
in the style, because `_applyOrder()` currently hands every deck entry the same
running `slot`:

```js
let slot = this._anchor();
…
if (entry.renderer.deckLayers) { entry.beforeId = slot; continue; }  // slot unchanged
```

Measured, by setting one entry's `beforeId` by hand and calling `_syncDeck()`:
deck.gl creates **two** layer groups in the one overlay,
`deck-maplibre-layer-group-before:roads_runway` and
`deck-maplibre-layer-group-before:address_label`, with the satellite group first
in `getLayersOrder()`, ahead of every style layer. Both layers `ready`, no
console errors, and the screenshot shows imagery under the overlay's rivers,
roads and labels.

So per-entry anchoring works. What is missing is only a slot that resolves to
the style's first layer.

### The satellite source is a COG, not a tile endpoint

`tiles.portolan-sdi.org` serves the quarterly mosaic catalog's coverage
footprints only (`rasters: []`), so there is no XYZ raster endpoint. The imagery
is `overview.tif` under each quarter: one global COG, 131072 x 113920, EPSG:3857
already, 3-band byte RGB, YCbCr JPEG, 256x256 blocks, nine overview levels down
to 256x223, 1.5 GB with range support.

Full resolution is 305.7 m/px, about zoom 9. Beyond that the imagery blurs, and
the chooser says so on the row, permanently, not only once selected. Chris
expects full zoom levels later.

A note on verifying any of this: `readPixels` on the map canvas returns all
zeros even when the map draws correctly, because MapLibre does not set
`preserveDrawingBuffer`. Screenshots are the evidence that works.

### Licence

The mosaics are Copernicus Sentinel data under the ESA legal notice, free for
commercial use with attribution. Providers are ESA (producer), the European
Commission (licensor), Sinergise and CloudFerro (processors) and Taylor
Geospatial Engine (host). Required credit: `Copernicus Sentinel data 2017-2025`.

This replaces EOX, which is CC BY-NC-SA 4.0 and would have put a
non-commercial restriction on anyone building from a demo.

### Style inventory

Twelve styles at `https://tiles.portolan-sdi.org/basemaps/styles/{name}.json`:
seven `portolan-*` and five `protomaps-*`. Two of the twelve, `portolan-hybrid`
and `portolan-paper-hybrid`, are overlays that ship no imagery and draw over
transparency. All twelve publish zoom 0 to 15.

The service is keyless and CORS-open, rate-limited to 3,000 requests per five
minutes per IP.

### Baseline

`origin/main` with `feat/iceberg-layer` merged: 15 demos, and `npm test` at
2467 of 2467. Two live source.coop integration tests fail intermittently when
that host is slow; a re-run cleared them, which is what `AGENTS.md` says to
expect.

## Approaches

### Where the chooser lives

Considered a standalone control independent of `LayerControl`, extending
`LayerControl`'s existing basemap row, and a headless model with a thin control.

**Chosen: a headless model with a thin control.** `createBasemapModel()` holds
the style list, the current pick, the satellite pairing and the attribution, and
is testable in Node. `BasemapControl` is a small view over it. This matches
`createTimelineModel`/`TimelineControl` and `createIcebergModel`/`IcebergControl`,
and the model survives the planned `LayerControl` rewrite. Extending the existing
basemap row was rejected because that row belongs to the panel being replaced.

### Satellite and hybrid as one entry

Considered composing the pair at load, and holding two sources as one entry.

**Chosen: compose at load.** One chooser entry named Satellite does two things
when picked: `map.setStyle()` with the hybrid overlay, and an imagery layer
beneath it.

The original plan was to splice a raster source into the style document. That
assumed EOX XYZ tiles. With a COG the imagery is a `cng-layer/1.0` spec drawn by
the existing `cog` renderer, which is a better outcome: the basemap is drawn by
the library's own machinery, over published files, with no tile server.

### Site shape

Considered one page with the gallery retired, two pages sharing a sidebar, and
the landing page becoming the catalogue.

**Chosen: the landing page becomes the catalogue**, with a sidebar, developer
material moved to its own page, and an `llms.txt` at the site root.

## The design

### 1. A basemap slot in `LayerManager`

`add(spec, { role: 'basemap' })` marks an entry as the basemap's imagery. The
role is an `add()` option rather than a `LayerSpec` field, so `@cngeo/spec` does
not change. A stack serialized and restored loses which layer was the basemap,
which is correct: the basemap is the chooser's business, not the stack's.

Such an entry:

- is pinned to index 0 and stays there;
- gets `entry.beforeId` set to the style's first layer the manager does not own,
  so its deck layer draws beneath the whole basemap style;
- is reported by `list()` with `role: 'basemap'`, so a panel can skip it;
- cannot be displaced by any mutation.

That last point needs enforcing on more than `move()`. `LayerControl`'s drag
handler calls `target.forEach((id, index) => manager.move(id, index))`, so a
drag can issue `move(otherId, 0)` and push the basemap to index 1, drawing it
above a data layer with no error anywhere. `add({ index })` has the same hole.
Both clamp to index 1 or greater while a basemap entry exists.

At most one basemap entry exists at a time. Adding a second replaces the first.

This is the only change to `LayerManager`, and it is where the concept belongs:
the manager already knows about "under the basemap's labels", and this adds
"under the basemap entirely".

### 2. `createBasemapModel()`

```js
const model = createBasemapModel({
  map,
  manager,                      // the host's LayerManager, for satellite imagery
  basemaps: PORTOLAN_BASEMAPS,  // or your own list
  initial: 'portolan-positron',
  layerControl,                 // optional; kept in step, see below
});

model.state;        // { current, basemaps, status, note, attribution }
model.on((state) => render(state));
await model.select('satellite');
model.destroy();
```

A basemap descriptor is plain JSON:

```js
{
  id: 'satellite',
  title: 'Satellite',
  styleUrl: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-hybrid.json',
  imagery: {
    url: 'https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/quarter=2025.Q4/overview.tif',
    attribution: [{ text: 'Copernicus Sentinel data 2017-2025', url: '…' }],
    sharpToZoom: 9,
    note: 'Overview mosaic, sharp to about zoom 9.',
  },
}
```

The quarter is pinned, not discovered. Discovery would mean fetching the
collection JSON, which makes the descriptor a function instead of plain JSON and
adds a failure path to every page load. The collection is at
`https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/collection.json`,
its `item` links are the quarters, and the README says how to bump the pin.

`PORTOLAN_BASEMAPS` ships five: Positron (default), Paper, Bright, Dark and
Satellite. A host can pass any subset or its own list. The other styles are
named in the README so a host can add one in a line.

Picking an entry calls `map.setStyle(styleUrl)`. When the entry has `imagery`,
the model also adds it with `role: 'basemap'`; when the next entry has none, the
model removes it. The model never touches the host's own layers.

`status` covers `idle`, `loading`, `ready` and `failed`. A style that will not
load leaves the previous basemap in place and reports the failure, rather than
dropping the map to nothing.

**What a switch costs.** `map.setStyle()` drops every source and layer added
with `addSource`/`addLayer`, because they are not in the new style JSON, and
`LayerManager._rebuild()` calls each ready renderer's `add()` again. The
renderers that hold MapLibre sources do not re-read the network for that
second `add()`: the `iceberg` renderer writes its features onto the plan
`addPlan` hands MapLibre and skips the read when `loaded` is set
(`renderers/iceberg.js`, and the comment there names this case); `geojson`
builds its plan once; `pmtiles-vector` re-reads tiles from MapLibre's own
cache. So the data layers come back without paying for their data again.

Deck-backed layers were the open question, and this was written expecting the
worst: `_onStyleLoad` sets `layers: []` on the overlay before rebuilding, and
`_syncDeck` then constructs fresh `Layer` instances, so deck.gl finalizes the
old ones and a `cog`'s tile cache should go with them — a basemap pick
re-reading COG tiles on `imagery-search`, `seamless-raster` and `raster-demo`.

**Measured on 2026-12-29, and it does not happen.** Counting requests to the
COG's host across a switch on `examples/layers-demo` (its OpenAerialMap `cog`
layer, both Playwright's `request` event and the page's own Resource Timing,
which also records cache hits):

| | network requests | resource-timing entries |
|---|---|---|
| drawing the scene at zoom 11.8 | 1 | 1 |
| zooming to 15 (control: the counter does see tile reads) | +4 | +4 |
| panning and zooming to 16 (same control) | +3 | +3 |
| **basemap switch to Dark, view unchanged** | **+0** | **+0** |
| **basemap switch to Paper, view unchanged** | **+0** | **+0** |

The satellite's own COG is the same: 9 requests to `data.source.coop` to draw
it the first time, then **+0** for switching away to Positron and back again —
even though that pick removes the layer and adds a fresh one. So a basemap
switch costs the styles' own tiles and nothing else, there is nothing to note
on the COG demos' cards, and keeping deck layers in place across the style
load would buy nothing.

`_rebuild` also skips entries whose status is not `ready`, so a layer that had
already failed does not come back. All of this is existing `setStyle()`
behaviour, documented here because the chooser makes it reachable in one click.

### 3. `BasemapControl`

A MapLibre control: a button showing the current basemap, and a popover list to
pick from. The satellite row carries its zoom note permanently. Keyboard-operable
and labelled, matching the other controls here.

```js
map.addControl(new BasemapControl({ model }), 'bottom-right');
```

Portolan style documents carry their own source attribution, which MapLibre
shows unaided, so the control adds nothing of its own. The satellite credit
reaches the map through the manager's existing deck attribution box, so it is
not printed twice.

### 4. Keeping `LayerControl` in step

`LayerControl` reads `basemapStyleUrl` once, at construction, and hands it to
the vendored panel, which uses it to collapse the basemap's own layers into one
"Background" row. Without it the panel lists all ~100 style layers individually,
so it cannot simply be dropped. The five demos that get the chooser are exactly
the five that pass it.

`LayerControl` gains `setBasemapStyleUrl(url)`, and the model calls it when a
`layerControl` was passed. One setter, no rework of the panel's internals.

The panel also lists every manager entry, so the satellite COG would otherwise
appear as a removable, fadeable row. `layer-control-adapter.js` filters out
entries whose role is `basemap`.

### 5. Basemaps across the demos

Demos with a `LayerControl` get the chooser: `layers-demo`, `catalog-search`,
`imagery-search`, `iceberg-viewer`, `timeline-firms`.

Everything else gets one style and no chooser: `portolan-positron`, which is
light and neutral enough for data drawn on top. `timeline-firms` keeps a dark
map and uses `portolan-dark` in place of Carto dark-matter.

The two OpenLayers demos, `upload-demo` and `geocoder-demo/index-ol.html`, draw
on raster OSM today. They move to the same Portolan styles through
`ol-mapbox-style`, which is how OpenLayers renders a MapLibre style document and
what the Portolan site's own OpenLayers page uses. That adds one import-map line
to each.

`layers-demo` is where the chooser is shown off, and its card says so. The
chooser gets no demo of its own.

### 6. The site

The root page becomes the catalogue. A sticky sidebar lists the widgets by what
they do, and each group is a short row of cards with a screenshot, a sentence
and a demo link. The pitch compresses to a few lines above it.

Groups, which also decide where a demo goes:

- **Find an area.** quickstart, geocoder-demo, address-search, upload-demo
- **Get the data out.** download-demo, raster-demo, parquet-query
- **Show it on a map.** layers-demo, imagery-search, catalog-search,
  seamless-raster, timeline-firms, iceberg-viewer
- **At scale.** firms-explorer, s2-footprints

The rule: a demo goes under "At scale" only if what it shows is the size of the
data rather than a widget. That is how `raster-demo`, `timeline-firms`,
`iceberg-viewer`, `catalog-search` and `imagery-search` move out of today's
"Real datasets, end to end", and how any new demo gets placed.

Developer material moves to a second page: import maps, pinning through
jsDelivr, Node and bundler injection, `serve.py`, and the per-demo verify
commands. The root page links to it once.

`llms.txt` goes at the repo root, following the pattern
`tiles.portolan-sdi.org` uses: what the packages are, the import map, where the
recipes are, and the live catalog URLs. The site is served under
`/cng-map-widgets/`, so it is not at a domain root, and the page links it
visibly. `AGENTS.md` stays where it is and `llms.txt` points at it.

`examples/index.html` becomes a relative redirect to the root catalogue, so old
links keep working under `serve.py` and under the Pages path prefix alike.

### 7. Language

A pass over the site copy with the humanizer skill, in Google developer
documentation style: second person, present tense, active voice, sentence case
headings.

## What is left to the builder

- The visual design of the sidebar and cards, within the existing palette.
- Where `BasemapControl` sits on each demo map, given what each already has.
  `bottom-right` by default, but `timeline-firms` has the timeline at
  `bottom-left` and the deck credits box at `bottom-right`.
- The exact `llms.txt` wording.
- Whether `_anchor()` picks a different label layer under Portolan styles than
  under Liberty, which would move data layers relative to labels. Cosmetic;
  accept what Positron gives rather than pinning an anchor.

## Verification

- `npm test` stays green. Baseline is 2467 of 2467.
- New unit tests for the basemap model and for the `role: 'basemap'` slot:
  that a basemap entry stays at index 0 under `move()`, under another entry's
  `move(id, 0)` and under `add({ index: 0 })`; that picking a style without
  imagery removes the previous imagery layer; that `list()` reports the role.
- Every affected `examples/*/verify.mjs` still passes against live data,
  including the two OpenLayers demos on their new basemap.
- A new check that the satellite entry draws: the layer reaches `ready`, the
  map has two deck groups with the satellite's before the style's first layer,
  and a screenshot shows imagery. `readPixels` does not work here.
- `AGENTS.md` recipe 6 and `packages/maplibre/README.md` updated for `role` on
  `list()` and for the new exports.
- Links on the rebuilt site resolve, including from `examples/` and from a
  subdirectory, since GitHub Pages serves this under a path prefix.
