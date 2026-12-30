# @cngeo/stac

STAC for the map: turn a collection into layer specs, search STAC-GeoParquet
imagery, search a `collections.parquet` index, and read an Apache Iceberg
table. Headless — no DOM and no map library; the controls that use it live in
`@cngeo/maplibre`.

Six things, each usable without the others: `layersFromCollection`,
`imageryProfile` + `ImagerySearch`, `CatalogIndex`, `chunksFromStac`,
the [stac-mosaic](https://github.com/cholmes/stac-mosaic) reader
(`mosaicProfile` + `resolveSelection`), the two pieces that turn a whole
raster collection into one map (`resolveMosaicTileset` and `seamlessTiers`),
and `openIcebergTable`. Recipes 6-10 of [`AGENTS.md`](../../AGENTS.md) run
each against live data.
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

hyparquet, MiniSearch, icebird and proj4 are **not** lines in that map: each
loads from a pinned URL the first time it is needed. From npm: `npm i
@cngeo/stac`; in Node or a bundler inject them once (`setHyparquetModules`
from `@cngeo/extract-core`, `setMinisearchModules` and `setIcebirdModules`
from here — see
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
| 3 | `iceberg` | an Apache Iceberg table: an asset of type `application/vnd.apache.iceberg+json`, or an untyped `*.metadata.json` asset. See [Apache Iceberg tables](#apache-iceberg-tables) |
| 4 | `cog` | each collection-level GeoTIFF, whether or not it declares `profile=cloud-optimized` — many catalogs omit it; the same `cog` layer a scene's `layerSpecFor` accepts |
| 5 | `table` | parquet with no geometry column — described, not drawable |
| 6 | `unsupported` | anything else; `source.reason` says why and `source.assetTypes` what was found |

A collection that publishes both tiles and a table yields both, tiles first:
one request and every zoom, with the live rows beside it. A collection that
publishes only a table — what the Iceberg extension is usually used for —
yields one `iceberg` layer carrying the collection's own id and title.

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

## Apache Iceberg tables

An Iceberg table, read in the browser over range requests. No catalog
service, no query engine, no server: a published table is files, and
`metadata.json` names every one of them.

The reader is [icebird](https://github.com/hyparam/icebird) 0.10.0 (MIT,
hyparam), which does the Iceberg work — the metadata, the manifests, the
field-id mapping, the deletes. This package does the geospatial work: which
files a map view can rule out, which rows to stop at, what CRS the geometry
is in, and how to say that what came back is a sample.

Live tables to read: the [Iceberg v3 geospatial test
fixtures](https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json)
on Source Cooperative — seven tables written by iceberg-go, with 3 and
4-snapshot histories, schema evolution, a `geometry(EPSG:4269)` column, a
default CRS, a `geography` column, and the same points Hilbert-sorted and
shuffled.

### `openIcebergTable(url, { crsDefinitions? })`

One HTTP request: the table's `metadata.json`. Everything a picker needs is
in it.

```js
import { openIcebergTable } from '@cngeo/stac';

const table = await openIcebergTable(
  'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/warehouse/fixtures/snapshots_basic/metadata/v6.metadata.json',
);

table.formatVersion;       // 3
table.currentSnapshotId;   // '2423705212070091269' -- a STRING; see below
table.snapshots;           // newest first: [{ id, timestamp, operation, rows, files, current, schemaId, sequence }, …]
table.rowCount();          // 20000, from the snapshot summary
table.schema();            // { schemaId, fields: [{ id, name, type, required, crs }], geometry, geometryColumns }
table.schema().geometry;   // { id: 5, name: 'geometry', type: 'geometry', required: false,
                           //   crs: 'OGC:CRS84', encoding: 'native' }
table.stats;               // { requests: 1, bytes: 3769 } -- what it has read so far
```

`url` must be the `metadata.json` itself, in the `metadata/` folder under the
table root — the layout every Iceberg writer produces and the one icebird
addresses. Anything else is `ICEBERG_INVALID_URL`. To start from a table
folder, a STAC collection or a catalog, use
[`resolveIcebergInput`](#resolveiceberginputinput-options).

**A 64-bit snapshot id is a string here, and that is not a style choice.**
Iceberg writes it as a bare JSON number, and `JSON.parse` turns
`7026158470797148354` into `7026158470797148000` — a snapshot the table does
not have. Seen in a browser, 2026-12-03. Every id this class reports is a
decimal string, and `openIcebergTableWith` re-parses a document's text with
icebird's own BigInt-preserving parser rather than trusting a parsed one.

**`snapshots[].rows` is the live count**: `total-records` minus
`total-position-deletes`, because a merge-on-read writer hides rows with
position deletes and leaves them in `total-records`. An equality delete hides
rows by value and the summary cannot say how many, so `total-records` stands
in there. Each count is `null` when the writer published no summary — never a
zero it invented.

**A stale snapshot pin is ignored, not refused.** `resolveSnapshotId(id)`
falls back to the current snapshot for an id the table no longer has, which
is what a STAC document pinning a re-uploaded table looks like. Being shown
the current commit beats an error.

**A snapshot reads its own schema.** `schema({ snapshotId })` and
`rawSchema(snapshotId)` follow the snapshot's `schema-id`, so a table whose
columns were renamed four commits ago still reads correctly at commit one.

**A pre-v3 table can still be drawn, as a guess that says it is one.**
Iceberg gained a native `geometry` type in format-version 3; before that a
geometry column is a `binary` column holding WKB, by a convention the table
cannot state. So when a table declares no geo type at all, a `binary` or
`fixed` column named one of `WKB_COLUMN_NAMES` (`geometry`, `geom`,
`wkb_geometry`, `the_geom`, `geography`, `shape`) — or the one
`options.geometryColumn` names, which a STAC document's
`table:primary_geometry` supplies and is the only authority there is — is read
as WKB in `OGC:CRS84`. `schema().geometry.encoding` is `'wkb'` there against
`'native'` for a real geo type, and `features()` reports the same as
`geometryEncoding`. A v3 table that declares a geo type is never
second-guessed, so a stray `binary` column named `shape` beside a real
geometry column stays an ordinary column.

### `table.files()` and `table.extent()`

The manifests, and nothing else: no data file is opened.

```js
const { files, rows, hasDeletes } = await table.files();
files[0];   // { url, rows: 6667, bytes: 148830, bbox: [-159.49678, 17.97833, -66.48, 71.266667] }

await table.extent();   // [w, s, e, n] in lon/lat over every file, or null
```

`bbox` is the geometry column's box **in the table's own CRS**, decoded from
the manifest entry's `lower_bounds` / `upper_bounds` (Iceberg v3 writes them
as little-endian float64 x, y). It is `null` when the writer published none —
an iceberg-go `geography` column is exactly that case — and a file with no
bounds can never be pruned, so it is always read.

`extent()` is what frames a map on a table before a row of it is read. It
returns `null` when no file publishes bounds.

### `table.features({ bbox?, limit?, snapshotId?, fields?, signal?, onFeatures? })`

GeoJSON in lon/lat, reading as little as the request allows.

```js
const fc = await table.features({
  bbox: [-160, 18, -154, 23],      // [w, s, e, n] lon/lat: the map's view
  limit: 2000,                      // features, not rows. Default DEFAULT_FEATURE_LIMIT (5000)
  fields: ['id', 'feature_name'],   // attribute columns to carry as properties
});

fc.type;        // 'FeatureCollection'
fc.complete;    // false when this is a SAMPLE rather than everything that matches
fc.reason;      // why: 'the first 2000 features of the table, stopped at the limit'
fc.counts;      // { features, rowsScanned, rowsAvailable, filesRead, filesSelected,
                //   filesTotal, filesPruned, outsideBbox, droppedFeatures,
                //   rowGroupsRead, rowGroupsTotal }
fc.read;        // { requests, bytes } -- what THIS call spent
fc.budgetStopped;    // true when BYTES, not the row limit, ended the read
fc.maxBytes;         // the budget it was given
fc.crs;         // 'OGC:CRS84'
fc.geometryEncoding; // 'native', or 'wkb' for a pre-v3 table (see above)
fc.reprojectedFrom;  // the CRS it was reprojected from, or null
fc.missingFields;    // names in `fields` the snapshot's schema does not have
fc.unusableFields;   // names it HAS that cannot become a property: a map, a struct, a list
```

The order of work, and what each step costs:

1. the manifests, once per snapshot (cached for `CACHE_TTL_MS`, two minutes —
   a memory bound, not a freshness one: an open table reads the metadata
   document it was opened with, so a commit made since is seen by opening the
   table again, not by waiting);
2. every data file whose manifest bbox cannot touch `bbox` is dropped — zero
   requests, and the first thing that makes a large table usable. Measured on
   `snapshots_schema_evolution` against a Hawaii box: 3 of 4 files skipped
   (`counts.filesPruned`);
3. inside each surviving file, only the ROW GROUPS whose own bounding box
   touches `bbox` are read. The box comes from the file footer's native
   Parquet `GeospatialStatistics`, which every GeoParquet 2.0 writer
   publishes for a `GEOMETRY` column, and a row group is a contiguous run of
   rows — so the boxes become row ranges. One extra read per file buys it
   (`counts.rowGroupsRead` of `rowGroupsTotal`, or `null` when there was
   nothing to narrow by). It is skipped when the snapshot has **delete
   files**: `readDataFile`'s row positions are then pre-delete coordinates
   that do not line up with the rows it emits, which is why icebird itself
   drops position pushdown there;
4. the surviving ranges, one file at a time in scan order, only the geometry
   column and `fields`, stopping at `limit`; each row's own geometry is then
   tested against the box (`counts.outsideBbox`).

Each step keeps whatever it cannot rule out: a file or a row group that
publishes no bounds is read.

**Measured on the Iceberg testbed** (DuckDB-written v3 tables), 1,000
features for a bbox, with step 3 and without it:

| table | rows | files | without | with |
|---|---|---|---|---|
| firms-detections-2025 | 58,352,900 | 18 | 17.8 MB, 2.2 M rows scanned | **1.3 MB, 18 k** |
| census-blocks-ca | 519,723 | 10 | 14.8 MB | **2.3 MB** |
| geoboundaries-adm2 | 49,349 | 4 | 95.5 MB | **10.9 MB** |
| osm-airfield-features | 527,293 | 3 | 53.4 MB | **4.9 MB** |

**Measured first draw**, `snapshots_basic` (20,000 rows in 3 data files, a
2,000-feature limit), in a real browser: 13 range requests to
data.source.coop, 183 KB, 7.6 s. Most of that is latency, not bytes —
source.coop answers in about 0.6 to 1.5 s.

**A row limit is only as good as the file's row groups.** The polygon
fixtures are written as one row group of up to 14.7 MB, so reading any row of
them reads the whole group: 200 features of `geometry_default_crs` cost
15.3 MB. That is the writer's doing and there is nothing a reader can do about
it. With no `bbox`, the read asks for the file's first `limit` rows so
hyparquet can plan only the row groups that hold them; with a `bbox`, matching
rows can be anywhere, so the scan stays open and stops early instead.

**A row limit is not a byte limit, so there is also `maxBytes`**
(`DEFAULT_BYTE_BUDGET`, 32 MiB), counted over the compressed size of the
columns the read fetches. The testbed's `unosat-pakistan-flood-2025` is 45
rows in 554 MB — one row per 14.6 MB row group — and before the budget
existed, asking it for 20 features pulled **416 MB over 179 s and crashed
the browser tab** (and killed Node with `Reached heap limit`). It now draws
in 11 s for 30 MB, with `budgetStopped: true` and a `reason` that says
bytes rather than rows. The budget covers the whole read rather than each
file, and the first row group is always allowed however big, so a table
whose every group exceeds it still shows a feature. `Infinity` turns it off.

**`complete: false` is the point of this function.** A widget that prints
"2,000 features" for a table of 20,000,000 rows is lying, and the only thing
this reader can do about it is refuse to let the caller not know.

Refusals: `ICEBERG_NO_GEOMETRY` (no `geometry`/`geography` column, with
`context.columns` listing what there is), `ICEBERG_CRS_UNSUPPORTED`,
`ICEBERG_READ_FAILED` (retryable) for a metadata, manifest or data-file read,
and `CANCELLED` for an aborted `signal`.

`close()` drops the cached manifests. Re-open the table to pick up a new
commit.

### `icebergCopySource(table, { snapshotId?, fields?, geometryColumn?, maxBytes? })`

A `CopySource` for `@cngeo/extract-core`'s **working copy**: one read of the
table, and then every filter, sort and extent question is local and exact.
What a copy is and what it promises is documented
[there](../extract-core/README.md#the-working-copy); this is the half that
knows about Iceberg.

```js
import { openIcebergTable, icebergCopySource } from '@cngeo/stac';
import { fillWorkingCopy, createCopyDefinition, queryCopy, coversBbox, COPY_BYTES } from '@cngeo/extract-core';

const table = await openIcebergTable(METADATA_URL);
const { copy } = await fillWorkingCopy(icebergCopySource(table), createCopyDefinition({}), { budget: COPY_BYTES });

copy.provenance.scope;      // 'entire' -- it fit, so this IS the table
copy.provenance.complete;   // true
queryCopy(copy, { bbox: [-180, -90, 0, 90] }).count;   // exact, and free
coversBbox(copy, [-10, -10, 10, 10]);                  // 'inside'
```

A copy that was cut short says so, and never claims to cover a view it merely
contains:

```js
const { copy } = await fillWorkingCopy(icebergCopySource(table), createCopyDefinition({}), { maxRows: 500 });
copy.provenance.complete;   // false
copy.provenance.rowLimited; // true -- which rail stopped it
copy.provenance.scope;      // 'sample': nothing bounds it, so there is nothing to promise
coversBbox(copy, [-10, -10, 10, 10]);   // 'partial', however the geometry works out
```

Conditions are applied **as the copy fills**, so a count taken from it is the
real count:

```js
const conditions = [{ id: 1, column: 'id', kind: 'text', op: 'contains', value: '107' }];
const { copy } = await fillWorkingCopy(icebergCopySource(table), createCopyDefinition({ conditions }), { budget: COPY_BYTES });
copy.rows.length;   // 2108 of 20,000 -- the same number filtering a copy of
                    // everything afterwards gives. Verified live, both ways.
```

What this source decides, and why:

- **No attribute pushdown exists.** `features()` takes a bbox, a limit, a byte
  budget and a projection — there is no `where`, no sort, no offset. So
  conditions are evaluated after decode, with `evaluateWhere` (the one
  evaluator, never a second). The bytes were paid either way; filtering here
  makes the copy's claims true and saves memory, not requests. To pay less,
  narrow the **area** — that is the only thing manifests and row groups prune
  by.
- **The snapshot is part of the copy's identity**, resolved once at
  construction so "current" cannot drift mid-read. A cursor naming another
  snapshot is refused (`COPY_INVALID`): another snapshot is another table.
- **Resuming re-reads.** The cursor is `{ snapshotId, featuresRead, rows }` —
  a count, because there is no position to name. Handing it back re-runs the
  read with a bigger limit and discards what it already has. A snapshot is
  immutable and scan order is deterministic, so it is correct; it is not
  cheap, and the doc comment says so rather than implying a resume.
- **Two currencies.** The copy's budget is *decoded* bytes; `maxBytes` is
  *compressed bytes planned*, summed from footers before a byte moves. Neither
  bounds the other, and `byteLimited` reports whichever actually stopped the
  read.
- **`complete` is earned**: nothing truncated it, neither byte rail stopped it,
  every selected file was read, no row was dropped, no condition went
  unapplied, and the caller never asked it to stop.
- **`result.table`** carries the underlying read's own facts (files pruned,
  row groups narrowed, the CRS it was reprojected from, unusable columns) —
  a copy is still a read, and those are not re-derivable from the rows.

**`features()`' `onFeatures` is awaited, and `false` stops the read.** That is
what makes the back-pressure real: a caller charging a budget for what it has
been handed decides before the next data file is fetched, not after.

### CRS

An Iceberg `geometry`/`geography` type carries a CRS as a bare string and
nothing else: `geometry(EPSG:4269)`, `geography(OGC:CRS84, spherical)`, or no
argument at all, which the Iceberg spec defines as `OGC:CRS84`. There is no
PROJJSON to fall back on the way a GeoParquet file has, so what can be drawn
is decided from the code alone:

| CRS | what happens |
|---|---|
| none, `OGC:CRS84`, `CRS84`, `EPSG:4326` | drawn as it is |
| `EPSG:4269`, `EPSG:4258`, `EPSG:4283` | drawn as it is: the offsets from WGS84 are under two metres and tied to moving plates, the same stance `@cngeo/maplibre`'s `projections.js` takes for its GRS80 UTM families |
| `EPSG:3857` and its aliases | four lines of arithmetic, no dependency |
| anything else | a definition, looked for in this order: `crsDefinitions` → what proj4 ships → the EPSG registry, once per code |
| nothing has it | `ICEBERG_CRS_UNSUPPORTED`, naming the code |

proj4 2.22.0 is fetched lazily from a pinned jsdelivr URL (`PROJ4_CDN`) the
first time a projected table is opened, and `setProj4Module(proj4)` hands in
the page's own. `@cngeo/maplibre`'s renderer passes the 221 UTM definitions
that package already generates, so a UTM table needs no lookup at all.

**The registry, and why there is one.** A State Plane zone cannot be
generated the way a UTM zone can: each of the ~120 US zones has its own
standard parallels and false origin, and local-government data — parcels,
flood zones, zoning — is published in them as a matter of course. Two of the
ten Portolan Iceberg testbed tables are State Plane in **US survey feet**
(EPSG:3566 Utah Central, EPSG:2263 New York Long Island), and refusing them
would fail on a large share of the data this widget exists for. The
alternative to one cached lookup is shipping the EPSG database.

```js
EPSG_DEFINITION_URL;                       // 'https://epsg.io/{code}.proj4'
await lookupCrsDefinition('EPSG:2263');    // the PROJ string, cached per code
setCrsRegistry(async (code) => defs[code] ?? null);   // answer it yourself
setCrsRegistry(null);                      // never ask anyone: unknown codes refuse
clearCrsRegistry();                        // back to epsg.io
```

epsg.io, and `.proj4` rather than `.json`, for three measured reasons
(2026-12-03): it answers `Access-Control-Allow-Origin: *`; a PROJ string is
what proj4 takes directly, with no PROJJSON translation step to get the axis
order or the prime meridian wrong; and it carries `+units=us-ft`, which is
the one thing a State Plane table cannot lose. It is already on this repo's
COG path — deck.gl-raster's registry asks the same host — so it is a newly
explicit dependency, not a new one. The request is made once per code, only
for a CRS that is neither lon/lat nor supplied, and never for an authority
this cannot address (`ESRI:102739` refuses with no round trip).

A lookup that fails because the network did is `ICEBERG_CRS_UNSUPPORTED`
with `retryable: true` — the CRS may be fine and the host not — and is not
remembered, so the next read tries again.

**Bounds are in the table's own CRS.** A manifest's file bbox and a row
group's bbox are in feet for the tables above, so `features({ bbox })`
projects the lon/lat view INTO the table's CRS before comparing anything,
sampling each edge at `BOX_EDGE_SAMPLES` points rather than taking the four
corners: a Lambert Conformal Conic curves its parallels, and a view box that
came out too small would prune away files that really are in view. Verified
live: EPSG:3566 parcels read 46 of 48 row groups for a town-sized view and
land on Sandy, Utah; EPSG:2263 flood zones read 7 of 9 and land on Long
Island, both inside their collections' declared extents.

Refusing is still the right answer for a code nothing can resolve: the
alternative is a table drawn in a tight cluster near 0/0 with no error.

### `resolveIcebergInput(input, options?)`

One URL, five shapes — told apart by what comes back, never by how the URL is
spelt.

```js
import { resolveIcebergInput } from '@cngeo/stac';

const { kind, tables, skipped, truncated } = await resolveIcebergInput(
  'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json',
);
kind;         // 'catalog'
tables[0];    // { url, title, id, snapshotId, geometryColumn, fields, rowCount,
              //   collectionUrl, source: 'catalog', catalogType, unsupported? }
```

| the URL is | `kind` | what is read |
|---|---|---|
| a `*.metadata.json` | `table` | that document; its geometry column, fields and row count are filled in from it |
| a table **root** | `table` | `metadata/version-hint.text`, then the file it names. A Hadoop writer puts `10` there and the file is `v10.metadata.json`; DuckDB puts a UUID and the file is `<uuid>.metadata.json`. Both are handled |
| a STAC Collection | `collection` | the Iceberg asset, through `icebergAssetOf` |
| a STAC Catalog | `catalog` | its `child` links, breadth-first: `maxDepth` 2, `maxCollections` 200, `concurrency` 6, cancellable |
| an Iceberg **REST** catalog (`…/v1/config`, or the catalog root) | `rest-catalog` | the protocol's read endpoints: `/v1/namespaces`, `/v1/{ns}/tables`, then one `loadTable` per table (`maxCollections` 200, `concurrency` 6) |

A child may be on another host; hrefs resolve against the document they came
from, and nothing assumes one origin. A child that 404s, is not JSON, or is a
collection with no Iceberg table goes to `skipped` with a reason and never
fails the walk. `truncated` says a cap stopped it.

An `iceberg:catalog_type` that is present and not `static` does not throw: the
entry comes back with `unsupported` set to a sentence saying the browser reads
table files directly and a managed catalog may hand out credentialed
locations. Show it; do not hide the table.

Refusals: `ICEBERG_NOT_A_TABLE` (a STAC collection that publishes no Iceberg
table — the message names the asset types it does publish; or something that
is not a URL at all), `ICEBERG_METADATA_NOT_FOUND` (nothing worked;
`context.tried` lists every URL with what each returned), `ICEBERG_FETCH_FAILED`
(retryable, reserved for a fetch that got no response at all — CORS, DNS,
offline). An HTTP error status is **not** fatal: a table root on
data.source.coop answers 404 with XML, so a status falls through to the
root fallback instead.

A **REST catalog** is read, never talked to: no credentials, no token
endpoint, nothing written. The three GETs above are what a *static* catalog —
a tree of JSON files on object storage, as the Iceberg testbed's
`hydrography/iceberg-rest` is — can answer with no service running, and a
service that is open to the browser answers them the same way. Each
`loadTable` answer carries both the `metadata-location` to open and the
metadata document itself, so a table's row count, snapshot count and geometry
column are known without a second read; the entry's `title` is
`namespace.table` and its `source` is `'rest'`. A `prefix` in the config's
`defaults`/`overrides` is honoured, and a multi-level namespace is joined with
the unit separator (0x1F) the spec prescribes. A table whose
`metadata-location` is not an http(s) URL — an `s3://` URI — goes to
`skipped`, with that reason, rather than being offered as a table the browser
cannot open. `/v1/namespaces` that cannot be read is
`ICEBERG_METADATA_NOT_FOUND` naming the status, because a catalog with no
table list has nothing to show. `walkIcebergRest(config, { baseUrl, fetch,
signal, maxCollections, concurrency })` is that walk on its own.

`classifyIcebergDocument(doc)` is the synchronous shape test behind all of
this: `'table' | 'collection' | 'catalog' | 'rest-config' | null`, from the
document, with no fetch. A `/v1/config` answer is told by the two members the
REST spec makes required, `defaults` and `overrides`, and by nothing else.

### A dropped table, read with no upload

`localIcebergSource(entries)` reads a table from the `File` objects a user
dropped. Nothing is uploaded and nothing is parsed that does not have to be.

```js
import { classifyLocalDrop, localIcebergSource, openIcebergTableWith } from '@cngeo/stac';

const entries = [...input.files].map((file) => ({ path: file.webkitRelativePath, file }));
const drop = await classifyLocalDrop(entries);
// drop.kind: 'table-folder' | 'metadata-file' | 'stac' | 'unknown'

const source = await localIcebergSource(entries);   // { metadata, metadataText, tableUrl, resolver, local }
const table = await openIcebergTableWith(source);   // then exactly as above
```

Each absolute path the table records is matched onto a dropped file by its
longest **path suffix** — the same idea as the `rebase-location` patch, which
maps a table's `location` onto the URL its metadata came from. At least two
trailing segments must match, so a bare file name cannot match the wrong
file, and an ambiguous match is refused rather than guessed. A path with no
local match is fetched when it is `http(s)`, so a single dropped
`*.metadata.json` is enough to open a published table and read its manifests
and data files over the network. A path that is `s3://`, `gs://` or `file://`
with no local match is `ICEBERG_LOCAL_PATHS`, naming the scheme and the first
few paths that were missing — checked against the metadata document up front,
so the answer is one sentence rather than a Parquet parse error eight requests
later.

When several `*.metadata.json` files are dropped, the current one is chosen by
`metadata/version-hint.text`, else the highest `vN`, else lexical order;
`local.chose` says which rule fired. `local` also carries `files`, `bytes`,
`mapped`, `remote` and `ambiguous`. A drop over `MAX_LOCAL_BYTES` (2 GiB) is
`UPLOAD_TOO_LARGE`, the code `@cngeo/upload-core` already uses for this.

Verified in a browser, 2026-12-03: a dropped `ch-aerodromes` folder drew all
87 features with **zero** requests for the table's own files, and kept every
digit of snapshot id `7026158470797148354`.

**What works where.** `<input type="file" webkitdirectory multiple>` works in
Chrome, Edge, Safari and Firefox, and is the only folder path browser
automation can drive. A folder **drag** needs `webkitGetAsEntry()` and a
recursive walk whose `readEntries()` returns at most 100 entries per call in
Chromium — call it until it comes back empty or files vanish silently
(`@cngeo/maplibre`'s `entriesFromDataTransfer` does that walk).
`DataTransferItem.getAsFileSystemHandle()` and `showDirectoryPicker()` are
Chromium-only and nothing here depends on them. A single dropped
`*.metadata.json` needs none of it.

### `icebergAssetOf(collection, { baseUrl })`

The Iceberg table a STAC collection publishes, from the [Portolan STAC Iceberg
extension](https://github.com/portolan-sdi/stac-iceberg-extension), or `null`.
Synchronous, no fetch, no icebird: `layersFromCollection` runs it over
thousands of documents.

```js
import { icebergAssetOf, openIcebergFromCollection } from '@cngeo/stac';

icebergAssetOf(collection, { baseUrl: url });
// { key, url, raw, snapshotId, geometryColumn, rowCount, formatVersion, tableId, catalogType, fields }

const table = await openIcebergFromCollection(collection, { baseUrl: url });
table.stac;   // the asset above
```

`iceberg:` fields are read from the asset first and then from the collection,
which is where the extension allows them. `url` is the asset href when that is
http(s) — the extension defines the href as the `metadata.json` — and
`iceberg:metadata_location` only when it is already absolute http(s): a
relative location has no base to resolve against on an asset, and an `s3://`
one cannot be fetched from a page. `snapshotId` is a string of digits or
`null`; `latest` is not a snapshot id. `fields` is `table:columns` minus
`table:primary_geometry`.

A collection whose Iceberg asset is `s3://` with no fetchable location is
`unsupported` from `layersFromCollection`, with the s3 href in the reason —
the table exists and cannot be opened from a page, which is what that kind is
for.

### icebird, and the one hyparquet question

icebird is fetched the first time a table is opened, from five pinned esm.sh
module URLs (`ICEBIRD_URLS`): the package entry plus `src/read.js`,
`src/manifest.js`, `src/json.js` and `src/fetch.js`. Measured in the browser:
40 esm.sh requests, 310 KB in all.

**Why esm.sh and not jsDelivr's `+esm`**, against the grain of
`@cngeo/extract-core` and `@cngeo/raster-core`: `+esm` rollup-bundles each
entry separately, so five entries would be five copies of icebird's internals
on one page. esm.sh serves each module on its own and rewrites every internal
import to a shared, exactly pinned sibling URL, so the five entries share one
icebird graph and one hyparquet.

That shared hyparquet is icebird's own pin, 1.34.1, which is **not** the
1.33.0 `@cngeo/extract-core` pins. A page that opens an Iceberg table *and*
downloads GeoParquet therefore runs two hyparquet copies — about 90 KB gzipped
the second time, with no identity problem, because nothing crosses the
boundary but plain rows and plain objects. The cure for a page that minds is
the injection seam:

```js
import * as icebird from 'icebird';
import { readDataFile } from 'icebird/src/read.js';
import { splitManifestEntries } from 'icebird/src/manifest.js';
import { fetchDeleteMaps, readParquetMetadata } from 'icebird/src/fetch.js';
import { parseIcebergJson } from 'icebird/src/json.js';
import { setIcebirdModules } from '@cngeo/stac';

setIcebirdModules({ ...icebird, readDataFile, splitManifestEntries, fetchDeleteMaps, readParquetMetadata, parseIcebergJson });
```

Call it once, before the first `openIcebergTable()`. It is also how Node runs
this at all: Node has no network imports. `ICEBIRD_REQUIRED_EXPORTS` is the
list to drive that call from; a set missing one of them is
`ICEBERG_READER_UNAVAILABLE`, naming what is absent.

**Why the per-file reader and not icebird's `icebergQuery`.** `icebergQuery`
is the documented surface and it cannot be told which files to open. Measured
on the 20,000-row `hilbert_sorted` fixture, `SELECT geometry FROM t LIMIT 10`
read all 495 KB of the table; the per-file path read 58 KB of one file for 500
features. That is why three of the five modules above are `icebird/src/*.js`
rather than the package entry.

Three defects in icebird and the libraries it uses are patched locally, in
[`src/icebird-patches/`](src/icebird-patches/README.md). One of them is
load-bearing: without it, every iceberg-go and DuckDB table fails at its
first manifest.

### Error codes

| code | meaning | retryable |
|---|---|---|
| `ICEBERG_INVALID_URL` | not a `metadata.json` URL in a `metadata/` folder | no |
| `ICEBERG_NOT_A_TABLE` | a document, or a drop, that is not an Iceberg table | no |
| `ICEBERG_METADATA_NOT_FOUND` | no metadata file could be resolved; `context.tried` says what was tried | no |
| `ICEBERG_FETCH_FAILED` | a fetch that got no response: CORS, DNS, offline | yes |
| `ICEBERG_READ_FAILED` | the metadata, a manifest or a data file could not be read | yes |
| `ICEBERG_NO_GEOMETRY` | no `geometry` or `geography` column: nothing to draw | no |
| `ICEBERG_CRS_UNSUPPORTED` | a CRS with no definition; drawing it would put the data near 0/0 | no |
| `ICEBERG_LOCAL_PATHS` | a dropped table records paths a browser cannot fetch, and they were not in the drop | no |
| `ICEBERG_READER_UNAVAILABLE` | `setIcebirdModules` was given something that is not icebird, or the pinned modules do not export what is needed | no |

A failed *fetch* of icebird is `NETWORK`, retryable and not remembered, like
every other lazy module in these packages. `@cngeo/maplibre` raises
`ICEBERG_READER_UNAVAILABLE` when `@cngeo/stac` itself cannot be imported —
an import map with no line for it.
