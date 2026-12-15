# @cngeo/stac

STAC for the map: turn a collection into layer specs, search STAC-GeoParquet
imagery, and search a `collections.parquet` index. Headless — no DOM and no
map library; the controls that use it live in `@cngeo/maplibre`.

Six things, each usable without the others: `layersFromCollection`,
`imageryProfile` + `ImagerySearch`, `CatalogIndex`, `chunksFromStac`,
the [stac-mosaic](https://github.com/cholmes/stac-mosaic) reader
(`mosaicProfile` + `resolveSelection`), and the two pieces that turn a whole
raster collection into one map: `resolveMosaicTileset` and `seamlessTiers`.
Recipes 6–9 of [`AGENTS.md`](../../AGENTS.md) run each against live data.
How it came to be this shape is in
[`docs/superpowers/specs/2026-11-25-map-widgets-design.md`](../../docs/superpowers/specs/2026-11-25-map-widgets-design.md).

## Install / import

In a page with no build step, an import map. `@cngeo/stac` imports
`@cngeo/spec` and `@cngeo/extract-core`, so all three need a line:

```html
<script type="importmap">
{
  "imports": {
    "@cngeo/spec":          "https://cdn.jsdelivr.net/npm/@cngeo/spec@0.5.0/src/index.js",
    "@cngeo/extract-core":  "https://cdn.jsdelivr.net/npm/@cngeo/extract-core@0.5.0/src/index.js",
    "@cngeo/stac":          "https://cdn.jsdelivr.net/npm/@cngeo/stac@0.5.0/src/index.js"
  }
}
</script>
```

hyparquet and MiniSearch are **not** lines in that map: each loads from a
pinned URL the first time it is needed. From npm: `npm i @cngeo/stac`; in
Node or a bundler inject them once (`setHyparquetModules` from
`@cngeo/extract-core`, `setMinisearchModules` from here — see
[`AGENTS.md`](../../AGENTS.md#in-node-or-inside-a-bundler)).

## `layersFromCollection(collection, { baseUrl })`

How would a map show this STAC collection? Answered from the collection
document alone: synchronous, no fetch. Returns `LayerSpec[]`
([`@cngeo/spec`](../spec/README.md#layers)) for `@cngeo/maplibre`'s
`LayerManager` to draw.

```js
import { layersFromCollection } from '@cngeo/stac';

const url = 'https://data.source.coop/portolan-mirrors/unosat/tropical-cyclones/2018/tc20180209ton/tc20180209ton-damage-sites/collection.json';
const collection = await fetch(url).then((r) => r.json());
const [layer] = layersFromCollection(collection, { baseUrl: url });

layer.kind;              // 'pmtiles-vector'
layer.source.url;        // 'https://…/tc20180209ton-damage-sites.pmtiles' (absolute)
layer.source.layers;     // ['damage-sites']
layer.source.style.url;  // 'https://…/styles/default.json'
layer.attribution;       // [{ text, license: 'CC-BY-4.0', url, shareAlike: false, share_alike: false }]
```

Rules, in order. A collection can yield more than one layer (NAIP gives its
scenes and its national overview COG):

| # | kind | when |
|---|---|---|
| 1 | `pmtiles-vector` | a `rel:"pmtiles"` link, else a PMTiles asset. Style: the asset with roles `style` and `default`, else the only `style` asset |
| 2 | `scenes` | an imagery item table: a `collection-mirror` asset, or STAC item columns over hive partitions or a `data` parquet asset |
| 3 | `cog` | each collection-level GeoTIFF, whether or not it declares `profile=cloud-optimized` — many catalogs omit it; the same `cog` layer a scene's `layerSpecFor` accepts |
| 4 | `table` | parquet with no geometry column — described, not drawable |
| 5 | `unsupported` | anything else; `source.reason` says why and `source.assetTypes` what was found |

It does not refuse a collection: one it cannot draw comes back as a single
`table` or `unsupported` layer, so a UI can say *why* there is no map layer.
Members of the wrong shape (a `links` that is an object, a null in
`table:columns`, a `roles` that is a string) are tolerated, because this is
meant to be run over thousands of other people's documents.

It throws `LAYER_INVALID` for two things, both the caller's: something that
is not a collection (`context.field: 'collection'`), and a missing or relative
`baseUrl` (`'baseUrl'`). `baseUrl` is required because collections use
relative hrefs and a layer must be self-contained.

Only assets a browser can fetch count. A collection whose tiles or imagery
are published at `s3://…` is `unsupported`, and its reason names the URL. An
attribution link or thumbnail that is not `http(s)` is dropped. A PMTiles
link or asset published as `pmtiles://https://host/x.pmtiles` (some catalogs
wrap the address this way) has that wrapper stripped before this check, so
it resolves normally rather than being treated as unreachable.

The first layer takes the collection's `id` and `title`; any further layer
is `<id>:<asset key>`. `bbox` is left off when the collection's extent
crosses the antimeridian (no single `[w, s, e, n]` box describes it).

## `imageryProfile(collection, { baseUrl, overrides?, indexes?, indexNaming? })`

Reads an imagery collection into what a scene search needs. Synchronous, no
fetch. It exists because published imagery collections agree on STAC and on
little else:

| | NAIP | OpenAerialMap | Sentinel-2 |
|---|---|---|---|
| item table | a `data` parquet asset | a `collection-mirror` asset | hive partitions, no asset |
| `assets` column | struct | struct | a JSON string, ~18 KB a row |
| time | `datetime` | start/end, `datetime` null | `datetime` |
| picture asset | `image` | `visual` (role `data`) | `visual` |
| thumbnail | none per item | an asset | a URL column |
| columns declared | two tables in one list | none | yes |

```js
import { imageryProfile } from '@cngeo/stac';

const profile = imageryProfile(collection, { baseUrl: collectionUrl });

profile.dataset;        // a DatasetDescriptor: { kind: 'parquet', url } or the collection to resolve
profile.table;          // { idColumn, geometryColumn, timeColumn?, timeInterval? }
profile.displayAsset;   // 'visual' -- the item asset to draw
profile.thumbnail;      // { column: 'thumbnail_url' } or { asset: 'thumbnail' } or undefined
profile.assets;         // 'struct' | 'json' | 'unknown'
profile.filters;        // [{ column: 'eo:cloud_cover', label: 'Cloud cover (%)', kind: 'max', type: 'double' }, …]
profile.searchColumns;  // what a search reads -- `assets` only when it is a struct
profile.attribution;    // display it
```

- **`filters`**, at most six, most useful first: `eo:cloud_cover` and `gsd`
  (`max`), then categorical columns — `*:state`, `*:platform_type`,
  `platform`, `constellation` (`enum`) — then `*:year` (`range`). They come
  from `table:columns`, or from `summaries` when a collection declares no
  columns; `summaries` also supplies an enum's `values` and a range's
  `minimum` / `maximum`.
- **`assets: 'json'`** means a scene's assets are *not* read by a search:
  measured on Sentinel-2 that column is 85% of the file. They are resolved
  for one scene, when it is added to the map.
- **`columnsKnown: false`** means the collection declared no columns and
  STAC's defaults were assumed (`datetime`, `start_datetime` /
  `end_datetime`). A profile is a reading of the *document*, which can be
  silent or wrong about its files; `ImagerySearch` checks it against the item
  table's real schema when it first opens it.
- A `table:columns` that lists more than one table (NAIP) is read up to the
  first repeated column name.
- **`overrides`** replace what was derived: `displayAsset`, `thumbnail`,
  `filters`, `assets`, `assetHref` (a function from a scene to its picture
  URL, for a collection with a naming convention), `table` (merged),
  `searchColumns`.

Throws `LAYER_UNSUPPORTED` when the collection has no item table of scenes
(`context.kinds` lists what it does have), and `LAYER_INVALID` as
`layersFromCollection` does.

## `ImagerySearch`

Scenes from a STAC-GeoParquet item table, by area, time and attributes. No
server: it is `@cngeo/extract-core`'s `queryRows` — the same resolve → prune →
read a download does — plus what a scene search needs on top.

```js
import { imageryProfile, ImagerySearch } from '@cngeo/stac';

const search = new ImagerySearch(imageryProfile(collection, { baseUrl: collectionUrl }));
search.warm();                                  // when the search panel opens; optional
search.warm({ time: { start: '2025-06-01T00:00:00Z', end: '2025-07-01T00:00:00Z' } });
                                                 // also prefetches the footer(s) that window needs

const { scenes, truncated, partial, plan } = await search.search({
  area,                                         // an Area, or omit to search everywhere
  time: { start: '2025-06-01T00:00:00Z', end: '2025-07-01T00:00:00Z' },
  where: [{ col: 'eo:cloud_cover', op: '<=', value: 20 }],
  sort: { by: 'datetime', order: 'desc' },      // the default: newest first
  limit: 200,                                   // the default
  onScenes: (batch) => draw(batch),             // as each row group is read
});

scenes[0];
// { id, datetime, start, end, bbox: [w, s, e, n], geometry, properties, thumbnail, self, assets? }

layerManager.add(await search.layerSpecFor(scenes[0]));   // a `cog` layer, in the collection's group
```

**One search at a time.** Starting a search supersedes the one in flight: it
stops reading and resolves `{ scenes: [], superseded: true }`. It never
rejects and never delivers another batch, so `search()` is safe to call on
every change of a date slider.

**A `Scene` is one shape** whatever the collection does: `bbox` is
`[w, s, e, n]` whether the file stores a list or a struct; times are ISO
strings whether it stores timestamps or text; `start` / `end` are set for a
scene that covers a span (and `datetime` may then be null); `properties` is
every other column the search read. `assets` is present only when the search
read them — see below. A relative href anywhere in a row (a struct asset, a
`self` link, a thumbnail column) resolves against the item table's own file
when it is one, else the collection's own URL.

A zone-less `time.start`/`time.end` (`'2025-06-06T00:00:00'`, what
`<input type="datetime-local">` produces) is read as UTC, not the reader's own
zone — stored row times are UTC too.

**What a search costs.** The dataset is resolved once and its part listing and
footers are kept (a plan cache, 10 minutes and 64 entries by default; `options.maxAgeMs`, or
pass your own `options.cache` to share one). A repeated search pays for row
reads only. `onPlan(plan)` fires before any row with what will be read
(`plan.files`, `plan.rowGroups`) and the pruning narration (`plan.prune`).
`plan.requests` is the real range count: one per RUN of nearby column chunks
in each row group read, which on a wide table is about four per row group
(measured: 87 for 21 selected row groups of Sentinel-2's item table). Pass
`coalesce: true` to `new ImagerySearch(...)` to merge those runs further --
87 requests become 47 for +26% bytes, measured, which at the engine's 12
concurrent reads was *not* faster; see `@cngeo/extract-core`'s README for
when that trade pays.

For a *partitioned* collection (hive, `stac-items` enumeration — Sentinel-2),
resolving the dataset and listing its parts both start from the same
`collection.json`, and `ImagerySearch` never fetches that document itself: the
profile carries the document `imageryProfile()` was handed
(`profile.collectionDocument`), and `warm()` forwards it straight through to
`@cngeo/extract-core`'s `resolveDataset`/`enumeratePartitions` (`search()`
itself never needs to: by the time it runs, `warm()` has already resolved the
dataset and listed its parts, and both are kept in the plan cache). A cold
search of such a collection used to fetch its `collection.json` three times
over — once for the page's own `imageryProfile()` call, once more to resolve
the dataset, and once more again to enumerate its parts.

`warm(window)` goes further: pass it the SAME `{ time, area }` the first
`search()` call will use (the search panel's own date fields, say) and, for a
partitioned collection, it also opens the footer(s) of whichever parts that
window selects — one year out of Sentinel-2's twelve, typically — so that
first `search()` finds the listing AND the footer already in the plan cache
and pays for row reads only. Call it again with a new window (the person
changed a date) to warm that one too: a search that starts before a warm
finishes shares its in-flight listing/footer loads rather than repeating
them, and a footer that fails to open while warming is never fatal and never
fails or poisons the search that follows. `warm()` with no window, or
`warm({})`, costs exactly what it always did — the listing, never every
part's footer opened blindly.

**A part can publish an index of its footer.** `cng-pqidx/1.0`
(`spec-draft/parquet-sidecar.md`) is a small JSON document beside a parquet
file carrying the slice of its footer a range-reading client needs: on
Sentinel-2's 2025 part, 0.4 MB and one request in place of 7.9 MB and three.
The scenes and their order are always identical. `plan.prune` is identical
too only when the index carries the same statistics as the footer for the
columns this search reads — a publisher may narrow `--stats`, in which
case pruning through the index is correspondingly weaker (more read,
possibly a `no-statistics` the footer path would not raise). `plan.metadataSource`
(`'footer' | 'index' | 'mixed'`) says which was used. Both `warm()` and `search()` plan from the same thing,
because `warm()` passes the columns a search reads and an index is used only
where it covers them.

A collection's items declare their indexes as an asset with
`roles: ['index']` bound by `cng:indexes`, which costs no extra request.
**No published collection declares them yet**, so supply them yourself:

```js
const profile = imageryProfile(collection, {
  baseUrl: collectionUrl,
  // Either an exact map from part URL to index URL...
  indexes: { 'https://…/year=2025/items.parquet': 'http://localhost:8000/items.2025.pqidx.json' },
  // ...or an opt-in template, filled from each part's URL. `{stem}`, `{name}`
  // and `{parent}` (the last directory segment, e.g. `year=2025`); it may point
  // at another host, because an index's offsets are absolute.
  indexNaming: '{stem}.pqidx.json',
});
```

`indexNaming` is the one form that can 404; a miss reads the footer and the
estimate raises `index-unusable`. Nothing is ever probed speculatively
otherwise.

**`limit`, `sort` and `scanLimit`.** Rows come in *completion* order — a
search reads with `deliveryOrder: 'completion'` (extract-core's
`queryRows`), so a scene from a row group that finished reading first
reaches `onScenes` before one from an earlier, slower row group, rather
than waiting for its turn — so the newest N cannot be had without reading
every match either way. A search therefore reads up to `scanLimit`
matching rows (5,000 by default), then sorts, then cuts to `limit`.
`truncated` says there were more matches than `scenes` returned;
`partial: true` says the read itself stopped at `scanLimit` — **by
completion order, not file order**, so which matches make the cut can
depend on which row group happened to finish first — and the order of
what came back is over that subset only; narrow the area or the dates.
`matched` is how many rows were read. `onScenes` batches are unsorted,
uncut, and in completion order too. A non-positive or non-finite `limit`
(`0`, a negative number, `NaN`) is not refused: it falls back to the default
(200), the same rule `CatalogIndex.search`'s `limit` already followed.

**A scene's files are resolved when you ask for them**, not for every row.
`resolveAssets(scene)` returns the first of:

1. the assets its row carried — a struct column, read with the search (NAIP,
   OpenAerialMap);
2. `profile.assetHref(scene)`, a naming convention, as the display asset;
3. the scene's own STAC item document (`scene.self`, from the row's `links`),
   one request, kept — how a Sentinel-2 scene is resolved, whose `assets`
   column is a JSON string too large to read per search.

Otherwise it rejects with `SCENE_ASSETS_UNAVAILABLE` (`context.scene`,
`context.reason`: `no-source`, `item-fetch-failed`, `item-has-no-assets`,
`no-such-asset`).

`layerSpecFor(scene, { asset? })` turns that into a validated `cog`
`LayerSpec` — id `<collection>:<scene>`, `group` the collection id, the
collection's attribution, the scene's bbox, time span and thumbnail. The
asset is `asset ?? profile.displayAsset` and must be an http(s) GeoTIFF;
anything else is `LAYER_UNSUPPORTED` rather than a layer that draws nothing.

**A declared display range is carried over.** When the asset declares
`raster:bands[].statistics` (or STAC 1.1's `bands[]`), `rescaleFromAsset`
widens them into one `[min, max]` and `layerSpecFor` puts it on the layer as
`source.rescale`. That is what saves a 16-bit scene from being drawn as
black: see the `cog` renderer in `@cngeo/maplibre`, which falls back to
measuring the file's own overview when nothing is declared — which, for
OpenAerialMap, is always.

**The profile is checked against the file.** `search.profile` starts as the
profile you passed. After `warm()` — for a single-file item table — it has
been settled against the file's real schema: columns the file lacks are
dropped, `assets` is known to be a struct or not, and the row's `links` and
`title` are read when they exist. For a partitioned collection no footer is
read up front and the collection's declared columns are trusted. A
`thumbnail: { asset }` is dropped at the same time if `assets` settles to
anything other than `'struct'`: a JSON-encoded `assets` column is never read
by a search, so no scene could ever carry that asset — keeping the promise
would tell a UI there is a thumbnail no scene can show.

**Nothing waits forever.** `options.timeoutMs` (60 s; `0` for none) bounds
every request a search waits on: resolving the dataset, listing its files, a
footer, a row read. A request that never answers used to hold the search, and
every search after it. Past the limit, preparing fails as a retryable
`NETWORK` error (`context.reason: 'timeout'`) and is not remembered; a row
read is made again — a search retries a failed read twice, a moment apart.
`cancel()` and a superseding search take effect at once even while the
dataset is still being prepared.

`cancel()` stops the search in flight and keeps the cache. `sort(scenes,
order)` reorders scenes already found without reading anything (right only
when the list is every match — see `truncated`). `close()` stops the search
and forgets what was cached, unless the cache is one you passed in.

## `CatalogIndex`

Search a catalog of collections, in the browser. A Portolan catalog publishes
an index of everything in it as one parquet file, `collections.parquet`: a
row per catalog and per collection.

```js
import { CatalogIndex } from '@cngeo/stac';

const index = new CatalogIndex('https://registry.portolan-sdi.org/v0.1/collections.parquet');
await index.load();              // or let the first search do it
index.entries.length;            // 6,941 collections (2026-11-25)

const { results, total, facets } = await index.search({
  text: 'buildings',
  area,                          // an Area: the map view, say
  time: { start: '2024-01-01T00:00:00Z' },
  license: 'CC-BY-4.0',
  limit: 50,
});
results[0];      // { key, id, title, description, href, license, keywords, catalog, catalogs, bbox, start, end, kinds, thumbnail, score, fit }
facets.license;  // [{ value: 'CC-BY-4.0', count: 87 }, …]
```

The URL may also be a `catalog.json` that links to its index with
`rel: "data"`.

**What it reads.** The registry's index is 20 MB, of which 12.5 MB is each
collection's whole JSON (`original`) and 5.6 MB its `links`. Neither is ever
read. Titles, descriptions, keywords, extents and licences are 2.1 MB in six
requests (measured in Node; seven in a browser on a host that hides
`Content-Range`, GitHub Pages among them), and the rows are then searched in
memory.

**Search.**

- `text`: every word must be found, in the title, keywords, id or
  description; the last may be unfinished, as it is while typing. Accents do
  not matter (`baume` finds `Bäume`). A word of six letters or more may be
  one letter off, which is what lets `buildings` find `Building`; a short
  word must match as typed, because one letter off a short word is another
  word (`Bäume`, trees; `Räume`, rooms). Only when nothing matches at all is
  a looser spelling tried. A title match counts for more.
- `area`: keeps collections whose extent intersects it, on either side of the
  antimeridian. A collection with no extent is in no area. Reads `area.bboxes`
  when it has them, else falls back to a single, signed `area.bbox` (`west >
  east` wraps the antimeridian, unwrapped the same way); an area with neither
  is not filtered on at all.
- `time`: keeps collections whose own span overlaps the window. A start with
  no end means ongoing. A collection with no dates is in no window. A
  zone-less `start`/`end` (`'2025-06-06T00:00:00'`, what
  `<input type="datetime-local">` produces) is read as UTC, not the reader's
  own zone — the same rule `ImagerySearch.search`'s `time` and
  `chunksFromStac`'s item dates follow.
- `license`, `catalog`, `kinds`: a value or a list.
- **Order**: by how well the text matches and, when an area is given, by how
  much of the collection lies inside it (`fit`, 0..1). A city's own buildings
  come before a global buildings layer for the same words; with no area the
  two rank by text alone.
- **Facets** say what each filter could be set to and how many collections
  that would leave. Each is counted over the matches of all the *other*
  filters, so choosing a licence does not empty the list of licences.
- One search at a time: a new call supersedes the one in flight, which
  resolves `{ results: [], total: 0, superseded: true }`. Safe on every
  keystroke.

**Things the live index taught it.**

- `id` is not unique across catalogs; `key` (the collection's URL) is. 23 ids
  are shared by two or more *drawable* collections, so a layer's id is not
  proof of which dataset it is (`CatalogSearchControl` compares sources).
- 108 of 7,049 collection rows repeat another row's URL: the same collection,
  registered under a second catalog. One collection is one entry, and
  `catalogs` lists every catalog it is under — the `catalog` filter and facet
  match any of them. (Keeping only the first hid one registered catalog
  entirely: all 79 of its collections are listed under another first.)
  `index.duplicates` counts the folded rows.
- Its host, GitHub Pages, misreports the file's size to a `HEAD` request;
  `@cngeo/extract-core` no longer asks that way.
- `href`, a parent's `href` and `thumbnail` may be relative to the index
  file; entries carry them absolute. A row whose `href` is not then http(s)
  is left out.

**Time limits.** `timeoutMs` (60 s; 0 for none) bounds every request the
index makes: each read while loading, the `catalog.json` it may start from,
and the collection document `resolve()` fetches. A host that never answers
is `NETWORK` or `LAYER_LOAD_FAILED`, retryable, and is not remembered.

**Text search is [MiniSearch](https://github.com/lucaong/minisearch)** (MIT),
loaded from a pinned URL (`MINISEARCH_URL`) the first time a search has words
in it — about 0.8 s to index the registry, then 1–35 ms a search (measured:
the long end is a one-letter last word, which matches thousands). In Node, or
inside a bundler, hand it in:

```js
import MiniSearch from 'minisearch';
import { setMinisearchModules } from '@cngeo/stac';
setMinisearchModules({ MiniSearch });
```

`kinds` — whether a collection draws as vector tiles, a COG, imagery scenes
or not at all — is known only when the index has a `render` column, which the
registry's does not yet (`index.hasRender`). See
[`experiments/e13-render-column`](../../experiments/e13-render-column/).

**From a result to the map.** `resolve(result)` says what a found collection
draws as:

```js
const { drawable, undrawable, source } = await index.resolve(results[0]);
for (const spec of drawable) await layerManager.add(spec);
undrawable;   // [{ title, kind: 'table', reason: 'A table with no geometry: there is nothing to draw on a map.' }]
source;       // 'collection' -- its JSON was fetched -- or 'render'
```

- With no `render` column, the collection's JSON is fetched (once per
  collection; kept) and read with `layersFromCollection`.
- With one, there is no request at all: `layersFromRender(entry)`.
- `drawable` is what a map can show as one layer today (`pmtiles-vector`,
  `cog`, `geojson`; pass `drawableKinds` to change that). Everything else is
  in `undrawable` **with a reason**: a table has no geometry, an imagery
  collection is searched rather than drawn, an unsupported one says what was
  found. A result that adds nothing to the map has to be able to say why.
- A collection whose JSON is gone, or is not a collection, rejects
  `LAYER_LOAD_FAILED` naming it.

**The `render` column** is a proposal, measured in
[E13](../../experiments/e13-render-column/RESULTS.md): one short list per
collection, an entry per layer, nine flat fields (`RENDER_FIELDS`: `kind`,
`id`, `title`, `url`, `style`, `layers`, `display_asset`, `items`, `reason`).
It holds only what is specific to drawing; a layer's extent, dates, thumbnail
and credit come from the row's other columns. `renderFromLayers(layers)`
writes it and `layersFromRender(entry)` reads it back. Credit matters here:
an index that says how to draw a collection without fetching its JSON has to
say whom to credit too, so the same proposal adds an `attribution` column.
Without one, a layer is credited with the collection's title and licence.

Rejects `CATALOG_INDEX_INVALID` for something that is not a collections
index. `close()` forgets what was read.

## `mosaicProfile(collection, { asset? })` and `resolveSelection(profile, …)`

The [stac-mosaic](https://github.com/cholmes/stac-mosaic) extension, read.
It is the metadata that says how the items of a raster collection fit
together: whether they tile their area or overlap, which asset holds the
pixels, what a time slice is, and which item wins where several cover a
point.

```js
import { mosaicProfile, resolveSelection } from '@cngeo/stac';

const profile = mosaicProfile(collection);
// { assets: ['data'], asset: 'data', overlap: false, sliceProperty: 'naip:year',
//   sliceType: 'integer', slice: null, series: null, slices: [2021, 2023, 2025],
//   default: { slice: 'latest', filter: 'eo:cloud_cover < 20', sortby: [...] } }

const selection = resolveSelection(profile, { slices: [2021, 2023, 2025] });
// { slice: 2025, where: [{ col: 'naip:year', op: '=', value: 2025 },
//                        { col: 'eo:cloud_cover', op: '<', value: 20 }],
//   sort: { by: 'datetime', order: 'desc' }, refused: null,
//   description: 'naip:year = 2025 and eo:cloud_cover < 20' }
```

- The selection rule is the extension's own: *the first item, in `sortby`
  order, whose footprint contains that location, among the items of the
  selected slice that satisfy `filter`*. `where` is the filter half of it in
  the one `Predicate` vocabulary (through
  [`parseCql2Text`](../spec/README.md#cql2-text)); `sort` is the order half,
  in `ImagerySearch`'s shape.
- `mosaic:default.slice` may be the reserved `"latest"`, which is the
  greatest slice by `mosaic:slice_type` — integers numerically, dates as
  dates, strings by code point. `compareSlices` and `sortSlices` are
  exported for a switcher that has to order them the same way.
- The slice predicate is added **only where a slice property partitions the
  collection**. For a series of slice collections (`mosaic:series`, one
  collection per year) the slice IS the collection: narrowing by a property
  that does not exist would select nothing.
- A `filter` this client cannot honour comes back in `refused` — with the
  reason and offset — and does **not** silently become "no filter". A page
  that drew everything would be showing something other than what the
  publisher selected.
- `mosaic:overlap` defaults to **true**, as the extension says. The
  difference matters: `false` means the items of a slice tile their area, so
  every one in view is wanted and a server mosaic can stand in for all of
  them; `true` means choosing between them is the whole problem.
- `seriesOf(root, { children })` groups sibling collections of one
  `mosaic:series` into a slice ladder.

## `resolveMosaicTileset(baseUrl, itemsUrl, { assetKey?, preset?, fetch? })`

The raster branch of a Portolan tiles service's lookup, as a client.

A service that renders a collection's items into a mosaic publishes, under
one sharded index, an entry keyed by the collection's **item-mirror URL**;
the entry names a tileset id and its presets, and each preset has a static
TileJSON. One function walks it:

```js
import { resolveMosaicTileset } from '@cngeo/stac';

const found = await resolveMosaicTileset(
  'https://tiles.portolan-sdi.org',
  'https://data.source.coop/ftw/global-data-2e/raster/2024/items.parquet',
  { assetKey: 'data' },
);
found.fields;   // { tiles: ['https://…/{z}/{x}/{y}.png'], minzoom: 0, maxzoom: 16,
                //   bounds: [...], tileSize: 256, attribution: '…' }
```

- One shard is fetched, named by the first two hex characters of the SHA-256
  of the href's UTF-8 bytes. **A shard that loads and holds nothing is the
  answer** — the whole index is fetched only when there is no shard at all,
  which is what a sharded index exists to avoid.
- The TileJSON's `portolan:source` must equal the href the lookup was keyed
  under, exactly. A service that answers with a tileset of some other
  dataset is not a near miss; it is the wrong pixels.
- A TileJSON with `vector_layers` is refused: that is a vector tileset
  answering a raster question.
- A service that is unreachable, or that holds nothing for this collection,
  is **not an error**: it is one fewer tier. `resolveRasterRecords` returns
  `[]`.
- `lookupUrl`, `shardUrl`, `shardPrefix`, `rasterTilejsonUrl`,
  `rasterTilejsonFields`, `loadRasterTilejson` and `rasterPreset` are
  exported for a host that already speaks this contract (portolan-browser
  does) and wants to use one half of it.

## `resolveCogTileset(baseUrl, href, { preset?, fetch?, signal? })` and `preferServerTiles(layers, { tilesService, … })`

The same lookup, for a **single COG** rather than a mosaic: a service that
renders one file keys it under that file's own href. `resolveCogTileset`
returns `{ record, tilejson, fields, preset }` or `null`, with the same
`portolan:source` equality check and the same "a shard that holds nothing is
the answer".

`preferServerTiles` is the decision made over a whole list of layers: for
each `cog` layer, ask the service, and if it holds that file, hand back a
`raster-tiles` layer in its place, keeping the layer's `id`, `title`,
`group`, `bbox` and attribution.

```js
const { layers, moved, kept } = await preferServerTiles(
  layersFromCollection(collection, { baseUrl }),
  { tilesService: 'https://tiles.portolan-sdi.org' },
);
moved; // [{ id, url, tilesetId, preset, tilejson }] -- drawn by the service
kept;  // [{ id, url }] -- the service does not have these; read them in the browser
```

**It never takes a layer away.** A service that is down, that answers
nonsense, or that simply does not hold a file leaves that layer exactly as it
was, to be read from object storage by the client-side COG renderer. The
split is reported rather than guessed at, so a page can say which of its
layers came from where.

**What a tiles service holds, and what it does not.** The index keys
collection-level assets, collection item mirrors and zarr — not the per-item
asset hrefs that an imagery search returns. So a collection's own overview
COG moves over and its scenes do not, and there is nothing a client can do
about that but ask. Checked against tiles.portolan-sdi.org (2026-12-15): of
NAIP, Sentinel-2 C1 L2A and OpenAerialMap, exactly one href is served —
NAIP's `overviews/national-latest.tif` — and none of nine sampled scene
hrefs across the three.

## `seamlessTiers(collection, { baseUrl, tilesService?, … })`

A whole raster collection as one map: which tiers to draw, at which zooms,
and why. This is the headless half of the seamless raster layer — it fetches
at most a lookup shard and a TileJSON, touches no map library, and returns a
plan.

```js
import { seamlessTiers, showingAt } from '@cngeo/stac';

const plan = await seamlessTiers(collection, { baseUrl, tilesService: 'https://tiles.portolan-sdi.org' });
plan.tiers.map((t) => `${t.tier} z${t.minzoom}-${t.maxzoom}`);
// ['overview z0-10', 'footprints z7-22', 'items z10-22']
plan.skipped;    // [{ tier: 'mosaic', reason: 'the tiles service holds no mosaic for this collection' }]
showingAt(plan, 12, { items: 3 }).line;  // 'Showing source data: 3 images at full resolution.'
```

The ladder, in order, and the rule for each rung:

| tier | when | what it is |
|---|---|---|
| `mosaic` | the tiles service has one for this collection's item mirror | one XYZ raster source, `z0` to the GSD-derived ceiling. For a wall-to-wall collection (`mosaic:overlap: false`) this is the **whole** ladder: the service renders the overview below the item-index floor itself, so a client that added tiers under it would be drawing the same pixels twice |
| `overview` | the collection publishes an `overview`-role COG | that COG, drawn in the browser, below the zoom where items are worth loading. A `thumbnail` is never mistaken for one; a per-slice `mosaic:slice` asset wins for the slice being shown |
| `footprints` | there is a footprint PMTiles asset, else an item mirror | where the data is, at zooms where the data itself is too much. PMTiles where published; else a viewport-filtered read of the mirror under a row-group budget |
| `items` | zoomed past `zooms.item` | the items' own COGs for this view, capped (16 by default). `mosaic:overlap: true` draws one — the reader's pick, else the first in `sortby` order |

- `zooms.native` is the items' own resolution as a zoom (`zoomFromGsd`, the
  same formula the tiles service uses). `zooms.item` — where footprints give
  way to pixels — defaults to six levels below it, which is about where a
  single-file overview of a whole collection runs out; pass `overviewZoom`
  if you have read the overview's header, or `itemZoom` to set it outright.
- The budget is in the plan, not hidden in a renderer: `maxItems`,
  `maxRowGroups` and the footprint `limit` are all overridable, and a read
  whose plan exceeds the row-group cap is refused **before a row is read**.
- A collection with nothing to draw gets an empty `tiers` and a populated
  `skipped`. Every absent tier has a sentence saying why, which is the
  difference between a page that is broken and a page that is honest.
- `tiersAtZoom(plan, z)` and `showingAt(plan, z, counts?)` are the two
  functions a UI needs: what to draw, and what to say it is drawing.
  `showingAt` calls it **source data** only when the items' own pixels are
  on the map — a zoom threshold alone would promise them one frame early.

## `chunksFromStac(collection, { baseUrl, fetch?, unit?, format?, assetType? })`

Timeline chunks from a collection whose data is cut by time: one per item
that has dates and a tiles asset. The result is what
[`@cngeo/timeline`](../timeline/README.md) takes.

```js
import { chunksFromStac } from '@cngeo/stac';

const url = 'https://data.source.coop/portolan-mirrors/firms-catalog/detections/collection.json';
const collection = await fetch(url).then((r) => r.json());
const { chunks, skipped } = await chunksFromStac(collection, { baseUrl: url });
chunks[0];   // { id: '2000', start: '20001101', end: '20001231', unit: 'day', format: 'pmtiles',
             //   url: 'https://…/detections/year=2000/fire-2000.pmtiles', priority: 0 }
```

- An item's span is its `start_datetime`..`end_datetime` (or its `datetime`),
  as UTC days. A date-time that names no zone is read as UTC, not in the
  reader's own zone; an interval that ends at exactly midnight ends the day
  before (`…/2024-01-01T00:00:00Z` is all of 2023) — this applies whether the
  item has `start_datetime` or only `datetime`.
- Its tiles are the asset of `assetType` (default `application/vnd.pmtiles`)
  with role `tiles`, else `visual`, else the first. The asset's media type is
  compared ignoring a `;` parameter (`application/vnd.pmtiles; version=3`
  still matches), and — when `assetType` is the PMTiles type — a `.pmtiles`
  extension is accepted for an asset with no declared type at all, the same
  fallback `layersFromCollection`'s `isPmtiles` has.
- An item that cannot be fetched (60 s limit), has no dates, or has no such
  asset is left out and listed in `skipped`, each with a reason that
  distinguishes "it has no `…` asset" from "its asset's address is not
  http(s)" (an `s3://` href, say) — they are different problems. One bad item
  does not cost the rest.
- One request per item, eight at a time. Plain objects come back: this
  package does not import `@cngeo/timeline`.
- A rolling "latest" file or an all-time overview that the collection links
  to directly is not an item and has no dates here. Add those chunks
  yourself, with a `priority` for the one that should win where it overlaps.
- **An item's dates are as fresh as the catalog, not as the file.** Measured
  on the live FIRMS collection (2026-11-25): the item for 2026 says the year
  ends on 15 September; the archive it points to holds data to 25 November.
  A chunk that claims less than its file holds hides the difference. Where
  that matters, ask the file: `describePmtilesChunk(url)` in
  `@cngeo/maplibre` reads an archive's own span.
