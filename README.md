# cng-map-widgets

**Cloud-native map widgets.** Composable browser widgets for finding an area
and acting on it:

- **Search a place** — type "contra costa", get its boundary, in about a
  millisecond warm. Over a *published cloud-native gazetteer*: a names index
  parquet plus a small JSON manifest, sitting on object storage.
- **Or bring your own area** — drag in a GeoJSON file and get the identical
  object, repairs reported.
- **Then download a dataset filtered to it** — any GeoParquet table, STAC
  item collection or hive-partitioned catalog, with the spatial test run in
  the browser, a real pre-download estimate, and a ceiling you have to
  explicitly override. (Rows that *intersect* the area, not clipped at its
  edge: clipping mutates features, so it is opt-in and not yet built.)
- **Or clip a raster to it** — read a COG's overviews, pick bands, see the
  output size before committing.

And, since 0.4.0, for **showing** published data rather than extracting it:

- **A layer stack** — styled vector tiles, COGs and GeoJSON in one ordered
  list with a panel to drive it; a STAC collection becomes a layer in one
  call.
- **Imagery search** — scenes by area, date and properties over any
  STAC-GeoParquet collection (Sentinel-2, NAIP, OpenAerialMap), drawn from
  their COGs.
- **Catalog search** — a `collections.parquet` index of thousands of
  collections, searched in the browser, each result one click from the map.
- **A timeline** — a histogram of time under the map with a selection and
  play / pause, over data published as chunks of any size.
- **Apache Iceberg tables** — a published table read in the browser over
  range requests: travel through its snapshots, and never read the whole
  table. No catalog service and no query engine; `metadata.json` names every
  file, and the manifests say which of them a map view can rule out. Paste a
  table, a STAC collection or a catalog — or drop a table folder on the map
  and read it from disk with no upload.

Those are what exists today, not the boundary of the idea: anything that
can consume an `Area` is a widget this library can grow.

> **This looks up whatever the gazetteer publishes.** Ask the geoBoundaries
> catalog for "Contra Costa County" and you get a polygon. Ask a gazetteer
> that publishes street addresses — the
> [St. Louis](https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json)
> and [Bexar County](https://data.source.coop/isaaccorley/210maps/boundaries/bexar-gazetteer/collection.json)
> instances both do — for "2108 Blair Ave" and you get a point. **Addresses
> came into scope in 0.5.1**, and only on that condition: the data has to be
> in the index. Nothing here calls an API or invents a location.

**Pure static. No API, no server, no build step.** Everything runs in the
browser against object storage over HTTP range requests. The packages are plain
ESM with JSDoc; an import map is the entire setup.

The seam that makes this composable is one plain JSON object, the
[`Area`](packages/spec/README.md#the-area). The geocoder emits one, the upload
widget emits one, a map draw tool could emit one, and the download widget
consumes one. The widgets that show data have a second one, the
[`LayerSpec`](packages/spec/README.md#layers): how to draw one thing, as plain
JSON. Nothing else couples.

> **Status: experimental.** The packages are published to npm as `@cngeo/*`;
> `npm view @cngeo/<name> version` shows what is released (two of the
> thirteen are first published with this release). The APIs
> work and are verified against live data, but they are not frozen, and this
> is a research repo graduating toward a public widgets library. See
> [Installing](#installing), and [Status](#status) and
> [Known issues](#known-issues) before depending on it.

---

## 30-second quickstart

A whole geocoder on a map, in one file. Nothing to install, nothing to build.
Save this as `examples/geocoder-simple/my-page.html` in a clone of this repo, run
`python3 serve.py`, and open it — or just open the slightly longer
[`examples/geocoder-simple/index.html`](examples/geocoder-simple/index.html), which is
this page plus a status line, and which
[`verify.mjs`](examples/geocoder-simple/verify.mjs) drives against live data on
every check.

This exact block was extracted from this README, served, and driven with
Playwright: it loads the live index, searches, selects, draws the outline and
renders the attribution line, with zero console errors.

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<link rel="stylesheet" href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" />
<script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>

<!-- Plain ESM, no bundler. These point at this repo's own packages/. From
     npm instead, this block is the only thing that changes: swap each line
     for https://cdn.jsdelivr.net/npm/@cngeo/<name>@0.5.0/src/index.js -->
<script type="importmap">
{
  "imports": {
    "@cngeo/spec": "../../packages/spec/src/index.js",
    "@cngeo/geocoder-core": "../../packages/geocoder-core/src/index.js",
    "@cngeo/maplibre": "../../packages/maplibre/src/index.js"
  }
}
</script>
<style>html, body { margin: 0; height: 100%; } #map { position: absolute; inset: 0; }</style>
</head>
<body>
<div id="map"></div>
<script type="module">
import { Geocoder } from '@cngeo/geocoder-core';
import { GeocoderControl } from '@cngeo/maplibre';

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: [10, 25],
  zoom: 2,
});

// The live, published geoBoundaries gazetteer: 52,398 named admin units
// across ADM0/1/2, CC-BY-4.0. Static files on object storage -- there is
// no API and no server anywhere in this page.
const geocoder = new Geocoder({
  indexUrl: 'https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json',
  limit: 8,
  // Show the small pre-simplified outline immediately, then upgrade the
  // filter geometry from the full-resolution file in the background.
  geometry: { resolution: 'both' },
});

geocoder.on('select', ({ result, area }) => {
  console.log(result.name, area.bbox, area.vertexCount.display);
  // `area` is now ready to hand to @cngeo/extract-core.
});

// The control owns the combobox, the outline layer, fitBounds and the
// attribution line. The index is fetched lazily on first focus.
const control = new GeocoderControl({ geocoder, placeholder: 'Search for a place…' });
map.on('load', () => map.addControl(control, 'top-left'));
</script>
</body>
</html>
```

Measured against the live catalog: first focus → usable index in **1.9–5.3 s**
(3.9 MB, full-load; the high end is a genuinely cold CDN, the low end a warm
one), warm keystroke **~1 ms**, "contra costa" → a drawn ADM2 outline in
**~2.7 s**.

The 5.3 s cold load does **not** meet the design's 1 s budget; see
[Known issues](#known-issues).

**Why `serve.py` and not `python3 -m http.server`:** the latter answers HTTP
`Range` requests with the whole file and a 200, which silently turns every
range read into a full download. `serve.py` implements real partial content.
`npx serve` works too.

---

## Installing

Three ways, best first for a page with no build step.

### 1. In a browser, with nothing installed

The packages are plain ESM served as static files, so an import map pointing
at the published site is the whole setup — no clone, no package manager, no
build:

```html
<!-- Map EVERY package you need transitively, not just the ones you import
     by name: these packages cross-import each other by bare specifier
     (@cngeo/spec especially), and an unmapped specifier is a runtime failure
     with no build step to catch it. An import map is strict JSON -- a //
     comment in this block stops it parsing and breaks every import. -->
<script type="importmap">
{
  "imports": {
    "@cngeo/spec":            "https://cholmes.github.io/cng-map-widgets/packages/spec/src/index.js",
    "@cngeo/geocoder-core":   "https://cholmes.github.io/cng-map-widgets/packages/geocoder-core/src/index.js",
    "@cngeo/upload-core":     "https://cholmes.github.io/cng-map-widgets/packages/upload-core/src/index.js",
    "@cngeo/extract-core":   "https://cholmes.github.io/cng-map-widgets/packages/extract-core/src/index.js",
    "@cngeo/raster-core":     "https://cholmes.github.io/cng-map-widgets/packages/raster-core/src/index.js",
    "@cngeo/stac":            "https://cholmes.github.io/cng-map-widgets/packages/stac/src/index.js",
    "@cngeo/timeline":        "https://cholmes.github.io/cng-map-widgets/packages/timeline/src/index.js",
    "@cngeo/maplibre":        "https://cholmes.github.io/cng-map-widgets/packages/maplibre/src/index.js",
    "@cngeo/openlayers":      "https://cholmes.github.io/cng-map-widgets/packages/openlayers/src/index.js"
  }
}
</script>
```

For the widgets that show data: `@cngeo/stac` is a line on a page that
imports it (and it needs `@cngeo/extract-core`); `@cngeo/timeline` is loaded
by `@cngeo/maplibre` the first time a timeline layer is added, so a page with
a timeline needs its line and fails *then*, not at load, without it.

Do **not** add `hyparquet` to that map. The packages `import()` it themselves
from pinned, exact-version CDN URLs (`src/cdn.js` in each).

[The developer setup page](https://cholmes.github.io/cng-map-widgets/developers.html)
has a complete single-file example built on exactly this.

### 2. Pinned, via jsDelivr

Those URLs track whatever is on `main`. For anything you care about, pin a
tag — same files, reproducible:

```
https://cdn.jsdelivr.net/gh/cholmes/cng-map-widgets@v0.5.0/packages/geocoder-core/src/index.js
```

or the npm release, by the same CDN:

```
https://cdn.jsdelivr.net/npm/@cngeo/geocoder-core@0.5.0/src/index.js
```

### 3. In Node, or inside a bundler

```bash
npm i @cngeo/geocoder-core @cngeo/extract-core     # and whichever others you use
```

(`@cngeo/stac` and `@cngeo/timeline` are new in 0.4.0. `npm i
github:cholmes/cng-map-widgets` does **not** work: npm cannot install a
subdirectory of a git repository, and this one is a workspace monorepo.)

Inject hyparquet once, before the first `load()`/`estimate()` —
Node has no network imports, and inside a bundler `import(CDN.hyparquet)` is a
runtime-computed specifier no bundler can rewrite, so a host app that already
has hyparquet would otherwise run a second copy off the network:

```js
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import * as writer from 'hyparquet-writer';
import { setHyparquetModules as setGeocoderModules } from '@cngeo/geocoder-core';
import { setHyparquetModules as setDownloadModules } from '@cngeo/extract-core';

setGeocoderModules({ hyparquet, compressors });
setDownloadModules({ hyparquet, compressors, writer });   // `writer` only for GeoParquet output
```

Pinned versions: `hyparquet@1.33.0`, `hyparquet-compressors@1.1.3`,
`hyparquet-writer@0.18.0`.

---

## Architecture

```
    PUBLISHED DATA (static files on object storage, versioned, licensed)
    ┌──────────────────────────────────────────────────────────────────┐
    │  cloud-native gazetteer = names index parquet + index.json       │
    │                           + per-level boundary files             │
    │                                                                  │
    │  geoboundaries-catalog      52,398 names, ADM0/1/2, CC-BY-4.0    │
    │  cn-gazetteer-overture      5.6M names, 5 levels, ODbL-1.0       │
    └───────────────────────────────┬──────────────────────────────────┘
                                    │  HTTP range reads, no server
    THE WIDGETS (plain ESM, zero build)
    ┌───────────────────────────────▼──────────────────────────────────┐
    │  @cngeo/geocoder-core    @cngeo/upload-core    (a draw tool)         │
    │  names index → ranked   GeoJSON file →       map draw →          │
    │  results → geometry     repair →                                 │
    │          │                      │                    │           │
    │          └──────────►  A r e a  ◄────────────────────┘           │
    │                           │        ← the only coupling           │
    │                           ▼                                      │
    │               @cngeo/extract-core    ◄── DatasetDescriptor        │
    │               resolve / prune /          + FilterSpec            │
    │               estimate / download        (plain JSON, also the   │
    │                           │               QGIS-shared artifact)  │
    │           ┌───────────────┼───────────────┐                      │
    │           ▼               ▼               ▼                      │
    │      geojson writer  geoparquet     format plugins               │
    │        (in core)      (in core)     (lazy, weight shown)         │
    │                                                                  │
    │  @cngeo/spec   the Area + error taxonomy + pure geo helpers        │
    │  @cngeo/maplibre · @cngeo/openlayers   thin UI adapters              │
    └───────────────────────────────┬──────────────────────────────────┘
                                    │
    CONSUMING APPS
    ┌───────────────────────────────▼──────────────────────────────────┐
    │  a custom page (examples/)   portolan-browser (Vue widget hook)  │
    │  a future stac-browser widget     a QGIS plugin (shares the      │
    │                                    JSON contracts, not the code) │
    └──────────────────────────────────────────────────────────────────┘
```

Three ideas carry the design:

1. **The data products are the product.** A gazetteer is a published,
   versioned, licensed catalog with a documented file layout — not an
   implementation detail of a widget. The widgets read a contract
   ([design doc §6](docs/design/widgets-architecture.md#6-index-file-interface)),
   so a new gazetteer needs no code change. Naming follows that split: the
   **data** is a *cloud-native gazetteer*, the **client widget** keeps
   *geocoder* naming, because that is the word developers search for.
2. **Contracts are JSON, not code.** `Area`, `DatasetDescriptor`, `FilterSpec`
   and `OutputRequest` are plain serializable documents. A `DownloadRequest` can
   be pasted into a web app, a notebook, or the Python QGIS plugin and produce
   the same rows. That is the test that proves the spec is real.
3. **Nothing heavy is implicit.** hyparquet is the only engine in core
   (DuckDB-WASM would be 3–9 MB, 15–45× the whole widget). Heavy formats
   register themselves with their weight declared up front and only load if
   selected.

---

## Packages

| package | what it does | size (gz, comments stripped) |
|---|---|---|
| [`@cngeo/spec`](packages/spec/README.md) | The `Area` contract, the `CngError` taxonomy, the condition model that compiles a reader's query into one `FilterSpec` predicate vocabulary, and pure helpers: bbox + antimeridian split, Visvalingam simplify (sync + chunked async), WKB → GeoJSON, name normalization. **No I/O, no dependencies.** | 15.0 KiB |
| [`@cngeo/geocoder-core`](packages/geocoder-core/README.md) | Manifest or STAC-Collection + index load (full or HTTP-range), prefix search, ranking with result diversity, address matching against a gazetteer that publishes addresses, geometry resolution → `Area`. No DOM. | 16.1 KiB |
| [`@cngeo/upload-core`](packages/upload-core/README.md) | GeoJSON file/drop/paste → the same `Area`, with every repair reported. | 4.3 KiB |
| [`@cngeo/extract-core`](packages/extract-core/README.md) | Collection resolution, the metadata-only pruning cascade, estimates with a ceiling, streaming sinks, `geojson` + `geoparquet` writers. | 41.1 KiB |
| [`@cngeo/maplibre`](packages/maplibre/README.md) | MapLibre adapter: search combobox control, `Area` outline layer, draw and edit tools, viewport provider, antimeridian-aware fitBounds — and the widgets that show data: `LayerManager` and its panel, the imagery-search, catalog-search and timeline controls, and the renderers behind them. | 72.9 KiB, + a 0.43 MiB (gz) deck.gl bundle the first time a COG or a timeline is drawn |
| [`@cngeo/openlayers`](packages/openlayers/README.md) | The geocoder control, outline layer and fit in OpenLayers, plus the EPSG:4326 ⇄ view-projection bridge. (The 0.4.0 widgets are MapLibre only.) | 10.6 KiB |
| [`@cngeo/stac`](packages/stac/README.md) | STAC for the map, headless: a collection → layer specs; imagery search over STAC-GeoParquet; search of a `collections.parquet` index; timeline chunks from a collection's items; the stac-mosaic reader and the seamless raster ladder; and an Apache Iceberg table read over [icebird](https://github.com/hyparam/icebird). | 22.2 KiB, + icebird (310 KB as fetched) the first time a table is opened |
| [`@cngeo/timeline`](packages/timeline/README.md) | A timeline over chunked data, with no map library: bucket keys and axis arithmetic, the rules for which chunks a view needs, the orchestrator, a playback clock and the canvas track. Any chunk format plugs in. | 16.3 KiB |

Output-format plugins. Each registers itself with its **weight declared up
front**, and only fetches its implementation if a user actually picks that
format — so a format picker can honestly show "GeoPackage (+~340 KB)" and
charge nothing until then.

| package | format | its own weight |
|---|---|---|
| [`@cngeo/format-gpkg`](packages/format-gpkg/README.md) | GeoPackage (a hand-written SQLite vector-features profile over sql.js) | 4.7 KiB + ~340 KB sql.js on first use |
| [`@cngeo/format-shapefile`](packages/format-shapefile/README.md) | Shapefile `.shp.zip` — zero dependencies, no wasm, with Shapefile's real limits enforced | 6.4 KiB |
| [`@cngeo/format-flatgeobuf`](packages/format-flatgeobuf/README.md) | FlatGeobuf, via the official package's GeoJSON serializer | 1.8 KiB + ~10 KB on first use |
| [`@cngeo/format-extras`](packages/format-extras/README.md) | CSV (attributes + WKT) and Esri JSON — cheap enough to register eagerly | 3.3 KiB |

And one package that is not about vectors at all:

| package | what it does | size |
|---|---|---|
| [`@cngeo/raster-core`](packages/raster-core/README.md) | Clip a window out of a remote Cloud-Optimized GeoTIFF in the browser, band-subset it from STAC metadata, and save a valid GeoTIFF — windowed range reads, an exact pre-download size estimate, a memory ceiling. | 11.6 KiB |

Sizes are every `.js` file under `src/`, concatenated, comments stripped,
`gzip -9` — the honest stand-in for the minified build that does not exist
yet — measured 2026-11-25, except `spec`, `stac` and `maplibre`, re-measured
2026-12-14 when the condition model, its control and the seamless raster
ladder landed in them (the other rows have not been re-measured since, and
some have grown). The `maplibre` row went *down* while gaining three files:
re-measuring the unchanged code by the method above gives 67.8 KiB, so the
79.2 KiB recorded against it earlier the same day was arrived at some other
way. All three rows here are one fresh measurement. Only `upload-core` is still inside the
[design-doc §4.5 budgets](docs/design/widgets-architecture.md#45-bundle-weight-budget),
which were set before most of this was written; the amendment there has the
comparison, `spec` included. Add `hyparquet` (46.9 KiB gz) and `hyparquet-compressors` (69.1 KiB as
fetched) for anything that reads parquet.

Each package's own README is the API reference for it. Any further directory
under `packages/` is work in flight and gets a row here once it has one.

## Examples

Fifteen working demos, every one driven by a Playwright script against live
data. [The site's landing page](https://cholmes.github.io/cng-map-widgets/)
is the catalogue: the same demos grouped by what the widget does, each with a
screenshot. Every demo is a single static HTML file, so opening one and
reading it is the source tour.

| demo | what it shows |
|---|---|
| [`geocoder-simple`](examples/geocoder-simple/) | The whole library in one file — the snippet above. |
| [`geocoder-demo`](examples/geocoder-demo/) | All three admin levels, progressive `select({ resolution: 'both' })`, and `?index=overture` / `?index=wof` to swap gazetteers. |
| [`upload-demo`](examples/upload-demo/) | The composability seam on OpenLayers: a searched area and a dropped GeoJSON produce the same `Area`. Fiji exercises the antimeridian split and the projection bridge. |
| [`download-demo`](examples/download-demo/) | Search → estimate → download, three real remote datasets, both writers, the ceiling refusal, cancel. |
| [`firms-explorer`](examples/firms-explorer/) | NASA FIRMS: 632M rows across 27 `year=` partitions, resolved from the collection JSON, with the pruning cascade narrated stage by stage. |
| [`s2-footprints`](examples/s2-footprints/) | "Type a country, download every Sentinel-2 footprint over it." 30M STAC-GeoParquet rows, the ceiling path, default column projection. |
| [`raster-demo`](examples/raster-demo/) | The same `Area`, pointed at pixels: open a remote Sentinel-2 COG or STAC item, see its size/dtype/CRS/overviews/bands from one header read, pick bands, and save a clipped GeoTIFF. |
| [`layers-demo`](examples/layers-demo/) | The layer stack: a STAC collection drawn with its own style, a COG and a GeoJSON layer in one ordered list, with a panel to toggle, fade, reorder, remove and add by URL. |
| [`imagery-search`](examples/imagery-search/) | One search panel over three collections that agree on almost nothing — Sentinel-2, NAIP, OpenAerialMap — with footprints, thumbnails and "Add to map". |
| [`catalog-search`](examples/catalog-search/) | A registry's collections, searched as you type by text, map area and licence; a result becomes a layer. The Portolan registry's `v0.1/collections.parquet` returns 404 as of 2026-12-29, so the demo needs `?index=<url of another collections.parquet>` until that is republished. |
| [`timeline-firms`](examples/timeline-firms/) | Twenty-six years of fire detections as 29 chunks (yearly, a rolling week, a monthly overview): a histogram, a selection, play / pause. |
| [`parquet-query`](examples/parquet-query/) | Build a query over a published GeoParquet or stac-geoparquet file and run it with no query server: conditions compile to the one structured predicate model, prune row groups from the file's own statistics, and land in a table and on the map. |
| [`seamless-raster`](examples/seamless-raster/) | A whole raster collection as one map: an overview COG at low zoom, footprints read from the item mirror's bbox covering, the items' own GeoTIFFs at full resolution with a link to each scene — or, where the tile service publishes a mosaic for the collection, one XYZ source that is already seamless. |
| [`address-search`](examples/address-search/) | Street addresses from a 786,159-row gazetteer, including house numbers that exist only inside a parcel range — with the retry rung and the interpolation arithmetic shown for every result. |
| [`iceberg-viewer`](examples/iceberg-viewer/) | Apache Iceberg v3 tables on a map: paste a `metadata.json`, a table folder, a STAC collection or a whole catalog, then move through the snapshots — each one redraws. Drop a table folder to read it with no upload. |

geocoder-simple and geocoder-demo carry a ⚙ **gazetteer picker** (top
right): pick geoBoundaries, Overture or Who's On First — or paste any
manifest URL — and the page reloads with the matching `?index=`
parameter, so the choice is shareable. It is a zero-dependency, copyable
snippet:
[`examples/shared/gazetteer-picker.js`](examples/shared/gazetteer-picker.js)
only rewrites the URL parameter; your page's own startup resolves it to
an `indexUrl`, so `mountGazetteerPicker()` is the entire integration.

## The gazetteers

Two live place-name catalogs, both published as Portolan catalogs on
[Source Cooperative](https://source.coop/):

| | geoBoundaries | Overture |
|---|---|---|
| manifest | [`geoboundaries-catalog/names/index.json`](https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json) | [`cn-gazetteer-overture/names/index.json`](https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json) |
| names | 52,398 | 5,604,021 (3.57M primary + 2.03M alternate-language) |
| levels | ADM0–2 | country/dependency, region, county, localadmin, locality |
| index size | 3.9 MB (full-load) | 409 MB (range path) + a 12.9 MB eager "prominent" subset |
| multilingual | no | yes |
| **license** | **CC-BY-4.0** — clean | **ODbL-1.0, share-alike** + CC-BY components |

geoBoundaries is the default because its license is the cleanest. The Overture
catalog is an opt-in sibling with share-alike obligations that the widget
surfaces: every manifest carries an `attribution` array, it lands on
`Area.provenance.attribution`, and the adapters render it. `estimate()` raises
a `share-alike` warning when downloaded output inherits one.

### And two that publish street addresses

Both are STAC Collections declaring the
[`gazetteer` extension](https://github.com/cholmes/stac-gazetteer) rather than
an `index.json` manifest — `indexUrl` takes either — and both declare **no
boundary assets at all**, which that extension exists to allow.

| | St. Louis | Bexar County |
|---|---|---|
| collection | [`stlouis-gazetteer`](https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json) | [`bexar-gazetteer`](https://data.source.coop/isaaccorley/210maps/boundaries/bexar-gazetteer/collection.json) |
| rows | 786,159 | 997,118 |
| levels | 0–3 (municipality → address) | 1–3 |
| what is in it | addresses, parcel ranges, streets, neighborhoods, wards, ZIPs, precincts, landmarks, parks, schools, POIs | addresses, streets, subdivisions, ZIPs |
| index size | 35.7 MB (range path) | 26.5 MB (range path) |
| addresses | one row per parcel **run** (`"2106-2110 Blair Ave"`) | one row per address |

Address lookup is the same operation over the same file, and it is new in
0.5.1 — including client-side interpolation into a parcel range, which took
that case from **3% to 99.6%** on a 1,554-case harness. See
[`@cngeo/geocoder-core`'s Addresses section](packages/geocoder-core/README.md#addresses).

Adding a gazetteer is a data task, not a code task: satisfy
[design doc §6](docs/design/widgets-architecture.md#6-index-file-interface) (or
the `gazetteer` extension) and pass its URL as `indexUrl`.

---

## For AI agents

[**AGENTS.md**](AGENTS.md) is written for you: terse, complete, verified
recipes — instantiate a geocoder against a live catalog, consume an `Area`,
build a `DownloadRequest` for each dataset kind, run a download with
estimate/ceiling handling, a layer stack from a STAC collection, an imagery
search, a catalog search, a timeline over chunks, the manifest contract, and
the pitfalls that cause silent wrong answers. Every snippet in it is executed
by `node docs/verify-snippets.mjs`, bar the few lines that need a map in a
browser, which name the Playwright script that covers them.

## Documentation

| | |
|---|---|
| [`AGENTS.md`](AGENTS.md) | Recipes for agents and anyone in a hurry. |
| [`docs/design/widgets-architecture.md`](docs/design/widgets-architecture.md) | **The normative API design**, ~3,000 lines, with dated amendments. If a README and this disagree, the README describes what the code does and the design doc describes what it should do. |
| [`docs/PLAN.md`](docs/PLAN.md) | The experiment plan, data-source decisions, and current status. |
| [`experiments/*/RESULTS.md`](experiments/) | The measurements behind the design calls: data recon, the search-index benchmark, the ADM3/4 licensing survey. |
| each package's `README.md` | API reference read off the actual exports and checked against them, with per-package gotchas. |

## Development

```bash
npm install                  # npm workspaces; nothing to build
npm test                     # node --test across every package
python3 serve.py             # a static server WITH working Range support, port 8000
node docs/verify-snippets.mjs   # executes every snippet in every README + AGENTS.md
```

Then, with the server running:

```bash
node examples/geocoder-simple/verify.mjs 8000       # the README quickstart, live
node examples/geocoder-demo/verify-live.mjs 8000
node examples/address-search/verify.mjs 8000
node examples/download-demo/verify.mjs 8000
node examples/firms-explorer/verify.mjs 8000
node examples/s2-footprints/verify.mjs 8000
node examples/upload-demo/verify.mjs 8000
node examples/raster-demo/verify.mjs 8000
```

Those hit the real published catalogs. There are no fixtures and no mocks in
the example verifiers: if they pass, the thing works against live data.

**Rules the source obeys**, because each one is a way to silently break
zero-build consumption (design doc §4.4):

1. No Node builtins, no `process`, no `Buffer`, no `__dirname`.
2. **No dynamic `import()` of a bare specifier** — it throws without a bundler
   or an import map. Heavy features are *registered*; a plugin's own `load()`
   imports an exact pinned absolute CDN URL.
3. No top-level `await` in core packages.
4. No CSS imports, no JSON import assertions. Adapters inline their (tiny) CSS
   as a string.
5. Named exports only, no default exports. Every package exports `VERSION`.
6. `fetch` always goes through an injected `options.fetch`, and every range
   read passes `cache: 'no-store'` — Chrome serializes concurrent reads of one
   URL behind its cache lock (2.1 s → 0.4 s for the same eight reads,
   measured).

---

## Status

Verified working, against live published data, as of 2026-11-12:

- **`@cngeo/spec`** — `Area` build/validate/round-trip, antimeridian split,
  sync and async simplification, WKB decode.
- **`@cngeo/geocoder-core`** — full-load and range index paths, ranking with
  dedupe and viewport boost, `select()` at ADM0/1/2 including the
  `geometry_ref` fast path and the ADM0 join-on-country special case,
  progressive display→full upgrade, two-wave search against a
  `prominent_index`. **Since 0.5.1 (2026-12-13):** address matching against a
  gazetteer that publishes addresses — parcel-range interpolation, alias
  folding, directional and suffix retries, relaxation-with-`suggestion` — and
  a bbox-only `Area` from `select()` for a catalog with no boundary assets.
  Measured 79.4% → 99.7% blended on a 1,554-case harness against the live
  St. Louis gazetteer.
- **`@cngeo/upload-core`** — GeoJSON read, the full repair pipeline,
  multi-feature collect, every refusal path.
- **`@cngeo/extract-core`** — single-file, hive-partitioned and
  STAC-GeoParquet sources resolved from collection JSON; the pruning cascade
  (27 FIRMS files → 1 on a time filter); estimates; the ceiling refusal and
  `acceptCeiling()`; GeoJSON and GeoParquet output with a GeoParquet 1.1
  covering; real downloads from FTW, FIRMS and Sentinel-2.
- **`@cngeo/maplibre` / `@cngeo/openlayers`** — the combobox control, outline
  layer with a filter-geometry ghost, antimeridian fit, and (OpenLayers) the
  4326 ⇄ 3857 bridge.

Also landed and documented in their own READMEs: the four output-format
plugins (GeoPackage, Shapefile, FlatGeobuf, CSV/Esri JSON) and
`@cngeo/raster-core`'s COG clip-and-download.

Added in 0.4.0, verified against live data on 2026-11-25 (MapLibre only):

- **Layers** — `LayerManager` and its panel over styled PMTiles, COGs
  (reprojected in the browser by deck.gl-raster) and GeoJSON;
  `layersFromCollection` for a STAC collection.
- **Imagery search** — Sentinel-2, NAIP and OpenAerialMap through one
  profile and one search; scenes drawn from their COGs.
- **Catalog search** — the Portolan registry's `collections.parquet`
  (6,941 collections): text with typo tolerance, area, time, licence. (The
  filter by kind needs a `render` column, which the live registry does not
  have yet; it is verified against a locally built index.)
- **Timeline** — yearly FIRMS chunks plus a rolling week and a monthly
  overview, live; monthly, weekly and mixed chunk sets in unit tests. PMTiles
  is the one chunk format built; the interface takes others.

Not built: exact `clip`, a DuckDB engine, multi-source search, the published
JSON Schemas, and any build step for a consumer (no `dist/`, no minification,
no `.d.ts`; the one build in the repository makes the deck.gl bundle, and its
output is committed). Each is a documented default in
[design doc §7](docs/design/widgets-architecture.md#7-open-items).
Of the widgets: a GeoParquet chunk format for the timeline, drawing untiled
GeoParquet as a layer, an "add all" mosaic of search results, saving and
restoring a layer stack, and OpenLayers versions.

### Known issues

Honest list, all measured:

| | |
|---|---|
| **Cold index load is 1.9–5.3 s, not the 1 s budget.** | 3.9 MB over the public path, plus hyparquet's 27-file module waterfall. Fixes, in order of value: a prebundled hyparquet, a `prominent_index` on the geoBoundaries catalog, and the range path for a cold first keystroke. Warm keystrokes are ~1 ms. |
| **Version-skew checking is inert** against the live catalogs. | They publish no `cng:catalog_version` footer key, so the check reads `null` and no-ops rather than erroring. Identity is still safe: resolution always re-locates rows by key, never by a cached offset. |
| **`indexUrl` takes one URL.** | The designed multi-source array form is [design doc §8](docs/design/widgets-architecture.md#8-specified-here-not-implemented): specified, not implemented. A one-element array works; two or more throw `INDEX_MULTI_SOURCE_UNSUPPORTED` rather than silently loading a different index. |
| **`outputBytes` under-estimates by ~2.4x on a non-representative row slice.** | The geometry term uses a *per-file* average geometry size, so a `limit` or filter that selects unusually large rows models low — measured 0.41x on the first 400 of CGAZ ADM1's rows, whose row groups run biggest-first. Under-estimating is the unsafe direction for a ceiling. GeoParquet separately over-estimates up to ~3x on highly compressible geometry, which is the safe direction. |
| **GeoParquet output cannot write zstd.** | `hyparquet-compressors` is decompress-only. Refused with `FORMAT_CAPABILITY` rather than silently downgraded. Default is snappy. |
| **The provisional local index is gitignored.** | `.gitignore`'s `data/` rule excludes `examples/geocoder-demo/data/`. Every demo therefore defaults to the live catalog; `?index=local` needs a local rebuild via that directory's `build-data.sql`. |

---

## Licensing

**Code: MIT.** See [`LICENSE`](LICENSE); every package carries a copy.

**Data: per catalog, and not ours to relicense.** The widgets never bundle
data; they read a published catalog whose manifest declares its own license and
attribution:

- **geoBoundaries CGAZ** — CC-BY-4.0. Attribution required, no share-alike.
  This is the default index for exactly that reason.
- **Overture divisions** — ODbL-1.0, **share-alike**, plus CC-BY-4.0
  components (geoBoundaries, Esri Community Maps, LINZ). Using it means
  inheriting share-alike on derived output.

The machinery for this is first-class rather than advisory: every manifest's
`attribution` array lands on `Area.provenance.attribution`, the adapters render
it under the search box by default (`showAttribution: false` to opt out),
`estimate()` raises a `share-alike` warning, and `DownloadResult.attribution`
carries it to whatever writes the file. A page that uses the Overture gazetteer
and hides the attribution line is out of compliance, and nothing here will stop
you — but everything here tells you.

**Third-party code** loaded at runtime from a CDN:
[hyparquet](https://github.com/hyparam/hyparquet) (MIT),
[hyparquet-compressors](https://github.com/hyparam/hyparquet-compressors) (MIT),
[hyparquet-writer](https://github.com/hyparam/hyparquet-writer) (MIT),
[icebird](https://github.com/hyparam/icebird) (MIT), [proj4js](https://github.com/proj4js/proj4js)
(MIT, fetched only for an Iceberg table in a projected CRS).
Peer dependencies: [MapLibre GL JS](https://maplibre.org/) (BSD-3-Clause),
[OpenLayers](https://openlayers.org/) (BSD-2-Clause).

## Credits

The geocoder's fuzzy-match fallback (typo tolerance: "liechtenstien" →
Liechtenstein) adapts the ranking approach of
[gazet](https://github.com/developmentseed/gazet) by
[Development Seed](https://developmentseed.org/blog/2026-04-29-gazet) (MIT):
Jaro-Winkler similarity with substring containment ranked above raw
similarity, best-of-all-names matching, and population tiebreaks. Our
implementation is a from-scratch JS port of those measured decisions, not
of the code — see
[`packages/geocoder-core/src/fuzzy.js`](packages/geocoder-core/src/fuzzy.js)
for exactly what was taken and where it deviates.

The three local icebird patches are ported from
[portolan-browser](https://github.com/portolan-sdi/portolan-browser) (ISC),
PR
[portolan-sdi/portolan-browser#150](https://github.com/portolan-sdi/portolan-browser/pull/150),
with their analysis kept: the defects are the same here, and one of them —
Avro `deflate` manifests — is what every iceberg-go and DuckDB table fails
on without it. What was taken, and how to tell when each can go, is in
[`packages/stac/src/icebird-patches/README.md`](packages/stac/src/icebird-patches/README.md).
