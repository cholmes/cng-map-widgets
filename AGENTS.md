# AGENTS.md — wiring up `@cngeo/*`

For AI agents and anyone who wants the facts without the prose. Every snippet
here is executed against live published data by
[`docs/verify-snippets.mjs`](docs/verify-snippets.mjs)
(`node docs/verify-snippets.mjs agents widgets iceberg`). If you change a snippet,
change it there too. The few lines that need a browser — a control on a map —
say which Playwright script covers them.

Prose version: [README.md](README.md). Normative API design:
[`docs/design/widgets-architecture.md`](docs/design/widgets-architecture.md).
When the two disagree, **the code is what the per-package READMEs describe**
and the design doc is what it should be.

---

## Mental model in five lines

**Scope note:** this is lookup over whatever a gazetteer publishes. For the
catalogs most of this document uses, that is place names and boundaries: you
ask for "Contra Costa County" and get a polygon. **Since 0.5.1 it is also
street addresses — but only where the gazetteer itself publishes them**, as
the St. Louis and Bexar County instances do. Addresses are not a second data
source bolted on; they are rows in the same sorted index, found by the same
range reads. What the catalog does not publish, this does not invent: there is
no interpolation from thin air, no fallback to a third-party API, and no
guessed postcode. See [Recipe 1b](#recipe-1b--addresses-when-the-gazetteer-publishes-them).

1. A **cloud-native gazetteer** is published static data: a names-index parquet
   + an `index.json` manifest (or a STAC Collection declaring the
   [`gazetteer` extension](https://github.com/cholmes/stac-gazetteer))
   + per-level boundary parquets, on object storage.
2. `@cngeo/geocoder-core` reads it over HTTP range requests and emits an
   **`Area`**.
3. `@cngeo/upload-core` emits the same `Area` from a GeoJSON file.
4. `@cngeo/extract-core` consumes an `Area` + a `DatasetDescriptor` +
   a `FilterSpec` and writes a file.
5. There is **no server and no build step**. An import map is the setup.

And, since 0.4.0, for **showing** data rather than extracting it:

6. A **`LayerSpec`** (`cng-layer/1.0`) is plain JSON that says how to draw
   one thing. `@cngeo/stac` makes them from STAC — a collection, a scene
   found by an imagery search, a result of a catalog search — and
   `@cngeo/maplibre`'s `LayerManager` draws them, in one ordered stack.
7. A **timeline** is one such layer whose data is published as **chunks**,
   files that each cover a span of time. `@cngeo/timeline` decides which
   chunks a view needs; a chunk *format* reads them.

And, since 0.5.0-dev, for **tables with a history**:

8. An **Apache Iceberg** table is a `metadata.json` plus manifests plus
   Parquet data files on object storage. `@cngeo/stac` reads it over range
   requests (through [icebird](https://github.com/hyparam/icebird), MIT),
   emits GeoJSON, and lists the table's **snapshots** so a map can travel
   through its commits. It is a drawable `LayerSpec` kind (`iceberg`), and
   `IcebergControl` is the panel that opens one and picks the snapshot.

Live catalogs you can use right now:

```
GB  https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json
    52,398 names, ADM0/1/2, CC-BY-4.0, 3.9 MB index (full-load)
OV  https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json
    5,604,021 names, 5 levels, multilingual, ODbL-1.0 SHARE-ALIKE, 409 MB index
    (range path) + a 12.9 MB eager "prominent" subset
```

Live **Iceberg** tables you can use right now — seven format-version 3 tables
written by iceberg-go, described with the Portolan STAC Iceberg extension:

```
https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json
  snapshots_basic              20,000 points, 3 append snapshots, 3 files
  snapshots_schema_evolution    2,374 polygons, 4 snapshots, 5 schemas
  geometry_crs                  geometry(EPSG:4269)
  geometry_default_crs          a geo type with no CRS -- means OGC:CRS84
  geography                     a geography column, and NO file bounds
  hilbert_sorted / _unsorted   20,000 points in 1 and in 8 files
```

and the **Iceberg testbed** — 28 v3 tables of real published data, 3 rows to
58,352,900, five CRSs, three with snapshot histories and one a scheduled job
appends to:

```
https://data.source.coop/portolan-mirrors/iceberg-testbed/catalog.json
  standalone/   13 unrelated tables, each read from its own metadata.json
  hydrography/  15 NHDPlus HR tables that join to each other -- also reachable
                through a STATIC Iceberg REST catalog, no service running:
                …/iceberg-testbed/hydrography/iceberg-rest/v1/config
```

---

## Setup

### In a browser (the normal case)

```html
<script type="importmap">
{
  "imports": {
    "@cngeo/spec":            "/packages/spec/src/index.js",
    "@cngeo/geocoder-core":   "/packages/geocoder-core/src/index.js",
    "@cngeo/upload-core":     "/packages/upload-core/src/index.js",
    "@cngeo/extract-core":   "/packages/extract-core/src/index.js",
    "@cngeo/stac":            "/packages/stac/src/index.js",
    "@cngeo/timeline":        "/packages/timeline/src/index.js",
    "@cngeo/maplibre":        "/packages/maplibre/src/index.js"
  }
}
</script>
```

Which lines a page needs. `@cngeo/maplibre` imports only `@cngeo/spec` when
it loads: the search controls are *handed* a `@cngeo/stac` object you made,
so `stac` is a line only on a page that imports it — and it brings
`@cngeo/extract-core` with it. `@cngeo/timeline` is loaded by
`@cngeo/maplibre` itself, the first time a timeline layer is added: a page
with no timeline can leave its line out, and a page with one that leaves it
out fails then, not at load.

`@cngeo/stac` is a line on a page with an **`iceberg`** layer even if the
page never imports it by name: `@cngeo/maplibre` imports it itself, lazily,
the first time such a layer is added — the same arrangement as
`@cngeo/timeline`, and it fails the same way (when the layer is added, not
at load). A layer with **`source.copy`** (the working copy, recipe 10) needs
`@cngeo/extract-core` mapped too, for the same reason and with the same
failure mode — `@cngeo/stac` brings it in anyway, so a page that maps `stac`
transitively already has it.

deck.gl, PMTiles, the layer panel, MiniSearch, **icebird** and **proj4** are
**not** import-map lines: like hyparquet, each loads from a pinned URL the
first time it is needed (deck.gl from a bundle shipped inside
`@cngeo/maplibre`; icebird from a committed bundle shipped inside
`@cngeo/stac` the first time a table is opened, sharing extract-core's
pinned hyparquet; proj4 only for a table in a projected CRS).

Do **not** add `hyparquet` to that map. The packages `import()` it themselves
from pinned absolute CDN URLs (`src/cdn.js` in each). The packages are on
npm too, so each line can instead be
`https://cdn.jsdelivr.net/npm/@cngeo/<name>@0.6.0/src/index.js` with no
module code changed (`@cngeo/stac` and `@cngeo/timeline` from 0.4.0; check
`npm view @cngeo/<name> version` for what is released).

**Without a clone**, swap the relative paths for the published site — the
packages are static files, so this works from any page anywhere:

```
https://cholmes.github.io/cng-map-widgets/packages/<name>/src/index.js
```

or, pinned to a tag,

```
https://cdn.jsdelivr.net/gh/cholmes/cng-map-widgets@v0.6.0/packages/<name>/src/index.js
```

Either way, **map every package you need transitively**, not just the ones
you `import` by name: these packages cross-import each other by bare
specifier (`@cngeo/spec` above all), and an unmapped specifier fails at
runtime with no build step to catch it. And note an import map is strict
JSON — a `//` comment inside the block stops it parsing and silently
disables every import in it.

Serve with real HTTP `Range` support. `python3 serve.py` (in this repo) or
`npx serve`. **`python3 -m http.server` returns 200 + the whole file for a
range request**, which degrades every range read into a full download with no
error.

### In Node, or inside a bundler

Node has no network imports, and inside a bundler `import(CDN.hyparquet)` is a
runtime-computed specifier no bundler can rewrite — so a host app that already
has hyparquet would run a second copy off the network. Inject instead, **once,
before the first `load()`/`estimate()`**:

```js
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import * as writer from 'hyparquet-writer';
import { setHyparquetModules as setGeocoderModules } from '@cngeo/geocoder-core';
import { setHyparquetModules as setDownloadModules } from '@cngeo/extract-core';

setGeocoderModules({ hyparquet, compressors });
setDownloadModules({ hyparquet, compressors, writer });   // `writer` only for GeoParquet output
```

Pinned versions: `hyparquet@1.34.1`, `hyparquet-compressors@1.1.3`,
`hyparquet-writer@0.18.0`. Every snippet below runs in Node with those two
calls in place.

The widgets have the same seam for each thing they load lazily. A bundled
host injects its own copy, once, before first use:

```js
import MiniSearch from 'minisearch';                       // 7.2.0
import { setMinisearchModules } from '@cngeo/stac';
setMinisearchModules({ MiniSearch });                      // catalog search (recipe 8)

// Iceberg (recipe 10). icebird 0.10.0, and FIVE modules, not one: the
// package entry plus the three deeper ones the per-file read path needs
// (fetch.js gives two names) and the BigInt-preserving JSON parser.
// `ICEBIRD_REQUIRED_EXPORTS` is the list, and a set missing one of its eight
// names is refused.
import * as icebird from 'icebird';
import { readDataFile } from 'icebird/src/read.js';
import { splitManifestEntries } from 'icebird/src/manifest.js';
import { fetchDeleteMaps, readParquetMetadata } from 'icebird/src/fetch.js';
import { parseIcebergJson } from 'icebird/src/json.js';
import { setIcebirdModules } from '@cngeo/stac';
setIcebirdModules({ ...icebird, readDataFile, splitManifestEntries, fetchDeleteMaps, readParquetMetadata, parseIcebergJson });

// In a browser bundle, from @cngeo/maplibre (each exercised by that package's unit tests):
//   setDeckModules(deckStack)                 deck.gl 9.4.2 + deck.gl-raster, ONE copy on the page
//   setPmtilesModules(pmtiles)                pmtiles 4.5.0
//   setLayerControlModules({ LayerControl })  maplibre-gl-layer-control 0.18.3; its stylesheet is then yours to load
//   setTimelineModules(await import('@cngeo/timeline'))

// @cngeo/format-gpkg has TWO, one per writer:
import initSqlJs from 'sql.js';                            // 1.13.0
import { setSqlJsModule, setSqliteWasmModules } from '@cngeo/format-gpkg';
setSqlJsModule(await initSqlJs());                         // the in-memory fallback
setSqliteWasmModules({ sqliteUrl: '/vendor/sqlite-wasm/index.mjs' });  // the OPFS path
```

`setSqliteWasmModules` is the odd one out: it takes a **URL**, not a
module. The OPFS path runs SQLite inside the worker that owns the sync
access handles, and a module object cannot cross `postMessage` — so what
a host can replace is the URL the worker `import()`s, or (`spawnWorker`)
the worker itself. Call it before the first `probeGpkgPath()`/`load()`.

`@cngeo/stac` reads parquet through `@cngeo/extract-core`, so the
`setDownloadModules` call above covers it.

`setDeckModules()` must be called once, before the first deck-backed layer;
a second call with a *different* module set is refused
(`DECK_MODULES_INVALID`, `context.reason: 'already-injected'`). Handing the
same object in again is a no-op.

---

## Recipe 1 — an `Area` from a live gazetteer

```js
import { Geocoder } from '@cngeo/geocoder-core';

const geocoder = new Geocoder({
  indexUrl: 'https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json',
  limit: 5,
  // 'display' (default) = one read of the pre-simplified file.
  // 'full'              = one read of the full-resolution file.
  // 'both'              = return display now, upgrade filterGeometry in the background.
  // Use 'both' for anything interactive.
  geometry: { resolution: 'display' },
});

await geocoder.load();                   // call on search-box focus, not page load
const [best] = await geocoder.search('liechtenstein', { levels: [0] });
const area = await geocoder.select(best);
geocoder.close();                        // drops the in-memory index

area.type;                 // 'Area'
area.name;                 // 'Liechtenstein'
area.crs;                  // 'EPSG:4326'
area.vertexCount.filter;   // 44
area.filterGeometry;       // a Polygon -- or NULL, see pitfalls
```

**`resolution: 'both'` also takes `upgradeDisplay: true`** (default `false`):
`geometry: { resolution: 'both', upgradeDisplay: true }` additionally swaps
`area.geometry` itself to the full-resolution fetch once the background
upgrade lands (not just `filterGeometry`), keeping the pre-upgrade geometry
on `area.displayGeometry`. Listen for `'area:upgrading'` (fires right after
`'select'`, carries a cheap `{ bytes?, vertices? }` estimate) to show a
"loading full detail…" notice, and call `geocoder.cancelUpgrade()` any time
before `'area:upgraded'` fires to abort it and keep the simplified
`geometry` — that emits `'area:upgrade-cancelled'` instead. See
[`@cngeo/geocoder-core`'s README](packages/geocoder-core/README.md#upgradedisplay-true--swap-the-outline-too-with-a-cancel-handle).

Hard rules:

- `indexUrl` is the **manifest** (`index.json`), not the parquet, and takes
  **one** URL. The designed multi-source array form is unimplemented (design
  doc §8); a one-element array works, two or more throw
  `INDEX_MULTI_SOURCE_UNSUPPORTED`. Omitting it entirely is now fine —
  `DEFAULT_INDEX_URL` is the published geoBoundaries manifest as of
  2026-11-12 (it used to be the relative dev path `'./data/index.json'`) —
  but pass it explicitly whenever you care *which* gazetteer you get.
- `search()` is safe on every keystroke. A **superseded search resolves to
  `[]`, never rejects.**
- `searchSync()` is zero-await but throws `GEOCODER_NOT_LOADED` unless
  `state === 'ready'` **and** the index was fully loaded (not the range path).
- Pass `{ viewport: [w, s, e, n] }` to `search()` for the ranking boost. It
  genuinely reorders: `"contra"` → `Contralmirante Villar` without it,
  `Contra Costa` with a Bay Area viewport.
- **Typos still resolve.** When the prefix search matches *nothing* and the
  query is ≥ 3 chars, a Jaro-Winkler fuzzy fallback (adapted from
  [Development Seed's gazet](https://github.com/developmentseed/gazet), MIT)
  scans the in-memory index: `"liechtenstien"` → Liechtenstein,
  `"brookln"` → Brooklyn. Those results carry `rank.matchClass: 'fuzzy'`
  and `rank.similarity` (0..1); a non-empty prefix result is never
  reordered or augmented. In range mode it scans the prominent index only
  — **never range reads** — so an index without `prominent_index` gets no
  fallback. Disable with `fuzzy: false`, tune with
  `fuzzy: { minSimilarity: 0.9 }` (the measured default).

`SearchResult` fields worth using: `featureId`, `name`, `level`, `country`,
`parentName` ?? `countryName` (dropdown context), `areaKm2`, `moreCount`
(render as "(+N more)"), `bbox`, `rank.matchClass`, `rank.viewportRank`,
`score` (display only — the sort never reads it), and — 0.5.1 —
`classLabel`, `postal`, `rank.matchStage`, `rank.suggestion`, `interpolated`
(see Recipe 1b).

---

## Recipe 1b — addresses, when the gazetteer publishes them

Same class, same index, same range reads. What changes is one option and
five retries.

```js
import { Geocoder } from '@cngeo/geocoder-core';

const geocoder = new Geocoder({
  // A STAC Collection declaring the `gazetteer` extension works wherever an
  // `index.json` manifest does: `indexUrl` sniffs which it got.
  indexUrl: 'https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json',
  limit: 5,
  // 'auto' (the default) turns this on only for a catalog that DECLARES
  // `gazetteer:range_encoding`. No published catalog does yet, so say
  // `true` to opt in against the ones that exist today.
  addresses: true,
});
await geocoder.load();
geocoder.info.rows;        // 786159
geocoder.info.levels;      // [0, 1, 2, 3] -- 3 is `class: 'address'`
geocoder.info.strategy;    // 'range' -- 35.7 MB, so never fully downloaded

// The one that matters. The index holds "2106-2110 Blair Ave" as ONE row,
// a parcel range; 2108 is not a row at all. Measured 3% -> 100%.
const [addr] = await geocoder.search('2108 Blair Ave');
addr.name;                 // '2108 Blair Ave, St. Louis, MO 63106'
addr.rank.matchStage;      // 'interpolated'
addr.interpolated;         // { number: 2108, low: 2106, high: 2110, fraction: 0.5,
                           //   step: 2, sourceFeatureId: 'parcel-06259095000-range',
                           //   sourceName: '2106-2110 Blair Ave, St. Louis, MO 63106',
                           //   structured: false, lon: -90.19593…, lat: 38.64587… }

// This gazetteer declares NO boundary assets -- the `gazetteer` extension
// exists so a publisher need not. select() gives the row's own bbox.
const area = await geocoder.select(addr);
area.provenance.bboxOnly;         // true
area.provenance.geometryVariant;  // 'unknown'
area.provenance.interpolated;     // the same arithmetic, carried onto the Area
```

**`rank.matchStage` names which retry answered**, absent when the plain
prefix search did. Cheapest first, each stopping the ladder:

| stage | fixes | example |
|---|---|---|
| *(absent)* | — | `'4100 Delmar'` → `'4100 Delmar Blvd, St. Louis, MO 63108'` |
| `'alias'` | a suffix or honorific spelled the other way | `'4608 Saint Louis Ave'` → `'4608 St Louis Ave, …'` |
| `'interpolated'` | a number inside a published parcel range | `'2108 Blair Ave'` → above |
| `'directional'` | an N/S/E/W token the query omits or adds | `'Skinker Blvd'` → `'N Skinker Blvd'` |
| `'suffix'` | the same street under another suffix | `'Olive Blvd'` → `'Olive St'` |
| `'relaxed'` | trailing tokens the index does not carry | `'fox theatre st louis'` → `'Fox Theatre'` |

Hard rules:

- **The ladder only runs when the prefix search found nothing** — same rule
  as the fuzzy fallback. A non-empty result list is never reordered or
  augmented, so no retry can demote an answer the plain search got right.
- **`rank.suggestion: true` means did-you-mean, not answer.** Only the
  `'relaxed'` stage sets it. `'olive blvd'` relaxed to the bare prefix
  `'olive'` finds *Olivette*, a municipality seven miles away — which is why
  the `'suffix'` stage exists and runs first, and why anything the
  relaxation reaches is flagged. Render those differently or not at all.
- **`interpolated` is the audit trail, and you should show it.** An
  interpolated point is arithmetic on a parcel-run bbox, not a surveyed
  location. `interpolated.fraction` and `low`/`high` are what let a UI say
  "between 2106 and 2110" instead of implying a rooftop.
- **`postal` is `null` unless the catalog declares
  `gazetteer:postal_pattern`**, and `classLabel` falls back to the raw
  `class` string unless it declares `gazetteer:labels`. Neither is ever
  guessed: five digits is a US ZIP, a French *code postal* and a Finnish
  *postinumero*, and they are not interchangeable.
- **An address query costs more than a place query.** Measured against the
  live 786,159-row St. Louis index: a plain prefix hit is ~130 ms at the
  median; an interpolated one ~390 ms (p90 ~800 ms), because finding the
  range row means probing the plausible `low` values and reading 2–9 row
  groups. Capped at 24 row groups per query.
- **On a catalog that declares both addresses and a `prominent_index`, a
  cold query that the prominent wave cannot answer at all waits for the main
  range index rather than guessing from it.** The prominent subset never
  carries address rows (`class: 'address'` is excluded by construction), so
  before this rule a cold address probe — issued in the window between
  `load()` resolving on the prominent wave and the main index actually
  opening, live-measured at 1–2+ seconds — was answered from whatever
  street/place rows happened to be resident, or answered nothing at all.
  **A query that opens with a house number always waits**, since a leading
  number is the one unambiguous signal that a person means an address; a
  numberless one (`'blanc rd'`) is given to the fast prefix-then-fuzzy wave
  first and reads as a place name if that wave can answer it, corrected by
  the usual second `'results'` event (`wave: 'final'`) once the main index
  lands. The trade is deliberate, not free: making every cold miss wait
  regressed a non-address typo's median 24 ms → 2,893 ms on St. Louis before
  this gate was narrowed to house-number queries only. See "Two-wave search"
  in [`@cngeo/geocoder-core`'s README](packages/geocoder-core/README.md#search-prefix-options--promisesearchresult)
  for the mechanism.
- `addresses` also takes `{ enabled, maxGroups, maxVariants, interpolate,
  directional, suffix, relax, suggest, locale, aliases }` — turn individual
  rungs off, or hand in a folding table before a catalog declares one:
  `addresses: { enabled: true, aliases: { folding: {…}, equivalences: [['mlk', 'martin luther king']] } }`.

The five catalog fields that drive all of this — `gazetteer:range_encoding`,
`gazetteer:aliases`, `gazetteer:postal_pattern`, `gazetteer:classes`,
`gazetteer:labels` — are a **proposal** against
[cholmes/stac-gazetteer](https://github.com/cholmes/stac-gazetteer), not
something published catalogs carry. Everything above works without them,
on documented heuristics; declaring them replaces each heuristic with the
publisher's own answer. See
[`@cngeo/geocoder-core`'s README](packages/geocoder-core/README.md#addresses).

---

## Recipe 2 — consume an `Area`

Everything a consumer needs is already on the object. Compute nothing.

```js
// Spatial arithmetic uses `bboxes`, NEVER `bbox`.
area.bboxes;                  // 1 or 2 boxes, each [w, s, e, n] with w <= e
area.bbox;                    // SIGNED; w > e means it wraps the antimeridian
area.crossesAntimeridian;     // === (area.bboxes.length > 1)

area.geometry;                // what to draw
area.filterGeometry;          // what to filter with -- may be null
area.vertexCount;             // { display, filter }

area.provenance.source;       // 'geocoder' | 'upload' | 'draw'
area.provenance.combine;      // 'single' | 'collect' | 'dissolve'
area.provenance.geometryVariant;   // 'full' | 'display-simplified' | 'unknown'
area.provenance.attribution;  // what your UI MUST display
```

Serialize it as a GeoJSON `Feature` — it opens in geojson.io, QGIS and
`ogr2ogr` unchanged:

```js
import { toAreaDocument, fromAreaDocument } from '@cngeo/spec';

const doc = toAreaDocument(area);       // extras under `area:*`, snake_case
const restored = fromAreaDocument(JSON.parse(JSON.stringify(doc)));  // validates on the way in
```

```js
// Attribution: read BOTH key styles. A geocoder Area's entries come
// straight off the manifest (snake_case); extract-core's derived ones are
// camelCase. Checking only `shareAlike` silently misses ODbL obligations.
for (const a of area.provenance.attribution) {
  const shareAlike = a.shareAlike ?? a.share_alike;
  display(a.text, a.license, a.url, shareAlike);
}
```

---

## Recipe 3 — a `DownloadRequest` for each dataset kind

A `DownloadRequest` is `{ spec: 'cng-request/1.0', dataset, filter, output,
generator? }`. All plain JSON. `filter.area` is either an inline `AreaDocument`
or `{ ref: 'area' }` to defer to the runtime argument.

### 3a. One GeoParquet file (`kind: 'parquet'`)

```js
const request = {
  spec: 'cng-request/1.0',
  dataset: {
    spec: 'cng-dataset/1.0',
    id: 'ftw-fields-li',
    title: 'Fields of The World — field boundaries (Liechtenstein)',
    source: {
      kind: 'parquet',
      url: 'https://data.source.coop/ftw/global-data/predictions/vectors/alpha/results-by-admin-conf/admin:country_code=LI/Liechtenstein.parquet',
    },
    table: {
      geometryColumn: 'geometry',
      geometryEncoding: 'WKB',
      // The DECLARED CRS, normalized. Absent means 'OGC:CRS84' (GeoParquet
      // says so); a projected source keeps its own identifier and is then
      // REFUSED -- nothing here reprojects, so `download()` throws
      // DATASET_CRS_UNSUPPORTED rather than write eastings under a WGS84
      // label, and a spatial filter against it is refused too.
      crs: 'OGC:CRS84',
      // THE most valuable field here: it is what lets row groups be pruned
      // without decoding geometry. { kind: 'none' } means full scan.
      bbox: { kind: 'struct', column: 'bbox' },
      columns: [
        { name: 'id', type: 'string' },
        { name: 'geometry', type: 'geometry' },
        { name: 'confidence', type: 'float32' },
        { name: 'bbox', type: 'struct' },
      ],
    },
    attribution: [{ text: 'Fields of The World', license: 'CC-BY-4.0', shareAlike: false }],
  },
  filter: {
    spec: 'cng-filter/1.0',
    area: { ref: 'area' },
    spatial: { mode: 'intersects' },          // 'bbox' | 'intersects' (default) | 'clip' (unimplemented)
    where: [{ col: 'confidence', op: '>=', value: 0.9 }],
    columns: { include: ['id', 'confidence'] },
    limit: 50,
  },
  output: { spec: 'cng-output/1.0', format: 'geojson', filename: 'ftw-liechtenstein.geojson' },
};

const est = await estimate(request.dataset, area, request.filter);
est.files.selected;   // 1
est.requests;         // 2
```

`table` can be omitted entirely and inferred from the parquet schema, but then
you get `bbox: { kind: 'none' }` unless the file happens to have a column
literally named `bbox` — i.e. a full scan. Declare it when you know it.

### 3b. Hive-partitioned (`kind: 'hive'`) — derive it, don't write it

```js
import { resolveDataset, estimate } from '@cngeo/extract-core';

const dataset = await resolveDataset({
  spec: 'cng-dataset/1.0',
  id: 'firms-detections',
  source: {
    kind: 'portolan-collection',
    url: 'https://data.source.coop/portolan-mirrors/firms-catalog/detections/collection.json',
  },
});

dataset.source.kind;          // 'hive'
dataset.source.strategy;      // 'temporal'
dataset.source.fileCount;     // 27
dataset.source.enumeration;   // { kind: 'stac-items', collectionUrl: '…' }
dataset.table.timeColumn;     // 'acq_datetime'
dataset.table.bbox;           // { kind: 'none' } -- no covering COLUMN, but see below:
                              // the geometry carries native GeospatialStatistics
dataset.table.rowCount;       // 632471436

const filter = {
  spec: 'cng-filter/1.0',
  area: { ref: 'area' },
  spatial: { mode: 'intersects' },
  time: { column: 'acq_datetime', start: '2026-09-01T00:00:00Z', end: '2026-09-08T00:00:00Z', closed: '[)' },
  columns: { exclude: ['instrument', 'satellite'] },
  limit: 100,
};

const est = await estimate(dataset, area, filter);
est.files;        // { total: 27, selected: 1 }  <- the time filter alone, zero data requests
est.prune;        // [{ stage: 'part-time', before: 27, after: 1, basis: '…' },
                  //  { stage: 'row-group-bbox', before: 582, after: 6,
                  //    basis: 'native geometry statistics' }, …]
est.warnings;     // NO 'no-covering': the GeoParquet 2.0 geometry column
                  // carries per-row-group bboxes in the footer. ~4 MB read.
```

**Never hand-write a hive descriptor from a glob.** Both live catalogs publish
`partition:glob` as an `s3://` URI, which a browser cannot fetch.
`enumeration` (`collection-mirror` → 1 request, or `stac-items` → N) is what
yields real HTTPS hrefs.

### 3c. STAC-GeoParquet footprints (`kind: 'stac-geoparquet'`)

Same derivation; the kind is detected from `table:columns` containing
`stac_version` + `assets`.

```js
const dataset = await resolveDataset({
  spec: 'cng-dataset/1.0',
  id: 'sentinel-2-c1-l2a',
  source: {
    kind: 'portolan-collection',
    url: 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/collection.json',
  },
});
dataset.source.kind;              // 'stac-geoparquet'
dataset.attribution[0].shareAlike;  // true -- CC-BY-SA-3.0-IGO

const filter = {
  spec: 'cng-filter/1.0',
  area: { ref: 'area' },
  spatial: { mode: 'intersects' },
  time: { start: '2025-06-01T00:00:00Z', end: '2025-06-08T00:00:00Z', closed: '[)' },
  where: [{ col: 'eo:cloud_cover', op: '<=', value: 20 }],
  columns: { include: ['id', 'datetime', 'eo:cloud_cover'], includeBbox: true },
  limit: 100,
};

const est = await estimate(dataset, area, filter);
est.files;        // { total: 17, selected: 1 } <- one part per `data`-role ASSET, not per
                  //    item: this collection's current year publishes the year's archive
                  //    plus a rolling monthly file per month since the last fold, and they
                  //    hold different scenes. The count therefore moves over time.
est.rowGroups;    // { total: 825, selected: 27 } -- pruned by the geometry's
                  //    native GeospatialStatistics (see pitfall 10)
est.requests;     // 86  <- the REAL range count: about 4 per selected row group,
                  //    because the projected column chunks are not adjacent. (It
                  //    said 28 -- one per row group -- until the model was fixed;
                  //    see pitfall 9. Before native statistics it was ~3,300.)
est.columns;      // ['id', 'datetime', 'eo:cloud_cover', 'geometry']
est.warnings;     // includes 'share-alike' (no longer 'no-covering')
```

The fat `assets` column is excluded unless explicitly included — a footprint
download almost never wants it.

### 3d. An explicit list of files (`kind: 'parquet-set'`)

```js
source: {
  kind: 'parquet-set',
  urls: ['https://…/a.parquet', 'https://…/b.parquet'],
  // Optional per-file metadata. Supply it and whole files prune with ZERO
  // HTTP requests.
  parts: [
    { url: 'https://…/a.parquet', bbox: [-10, 40, 10, 60], rowCount: 1000, interval: ['2025-01-01T00:00:00Z', null],
      // Optional: a published index of that file's footer (`cng-pqidx/1.0`,
      // spec-draft/parquet-sidecar.md). One small document instead of the
      // footer -- 0.4 MB against 7.9 MB on Sentinel-2's 2025 part -- and
      // the rows are always IDENTICAL, `est.metadataSource` says `'index'`.
      // `est.prune`/`est.rows`/`est.readBytes` are unchanged too ONLY when
      // the index carries the same statistics as the footer for the columns
      // the filter uses -- a publisher may narrow `--stats`, in which case
      // pruning through the index is correspondingly weaker (more read,
      // possibly a `no-statistics` the footer path would not raise). It may
      // be on another host; its offsets are absolute. `null` means "there
      // is none, do not look", which is also what omitting it means.
      indexUrl: 'https://…/a.pqidx.json' },
  ],
}
```

### 3f. Rows a host already decoded (`kind: 'memory'`)

Every recipe above READS. This one does not: a host that already has decoded
rows -- a table the reader is looking at, a working copy, anything it built
itself -- hands them straight to the format writers, with no network at all.

```js
import { createMemoryDataset, download } from '@cngeo/extract-core';

const dataset = createMemoryDataset({
  // Plain objects with the geometry STRIPPED OUT, and a parallel array of
  // lon/lat GeoJSON (or WKB bytes). Same length, index for index.
  rows: [{ id: 1, name: 'a' }],
  geometries: [{ type: 'Point', coordinates: [-122.6, 45.5] }],
  // Optional. Defaults to 'geometry'.
  geometryColumn: 'geometry',
  // Optional. Any lon/lat spelling `normalizeDeclaredCrs` accepts becomes
  // 'OGC:CRS84'; anything else is kept as declared and then refused by the
  // format gate, exactly as a projected remote source is.
  crs: 'lonlat',
});

// From here it is the ordinary handle: progress events, sinks, filters, the
// lazy format registry, cancel.
await download(dataset, area, filter, { format: 'gpkg' }, { sink }).result;
```

Four things to know:

- **The descriptor holds LIVE references.** It does not copy `rows` or
  `geometries`. Do not serialize it, and do not shrink the arrays while a
  download is running. Appending during a run is ignored -- the row count is
  snapshotted when the plan is made.
- **`estimate()` reports a 0..N row range** whenever a filter is supplied,
  because counting the matches is the work itself. A host that gates on
  `rows.max` is gating on every row, not the matching ones.
- **`output.format: 'parquet-raw'` is refused** with `FORMAT_CAPABILITY`: raw
  passthrough copies published files, and there are none.
- **`queryRows()`, `describeDataset()` and `warmParts()` refuse it** with
  `DATASET_UNSUPPORTED`. They are the remote-read API; these rows are in hand.

`createMemoryEngine()` is exported but deliberately NOT registered, so
`engines()` reports the same list it always did. `download()` picks it from
`source.kind`.

### 3e. Raw GeoParquet passthrough (`output.format: 'parquet-raw'`) — the published files themselves

Every recipe above decodes rows through hyparquet and re-encodes them into a
new file. This path does neither: it streams the **original published
parquet bytes** straight through — one file verbatim, or several zipped
together with a generated `ATTRIBUTION.txt` — with no footer read, no
row-group pruning and no row-level filtering. Supported source kinds:
`parquet`, `parquet-set`, `hive`, `stac-geoparquet` (resolve a
`portolan-collection` first; this path does not take one directly).

```js
const output = { spec: 'cng-output/1.0', format: 'parquet-raw' };
const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' } };

const est = await estimate(request.dataset, area, filter, { output });
est.rowGroups;      // { total: 0, selected: 0 } -- none is ever examined
est.columns;        // [] -- no projection; every column of every file passes through
est.rows;           // null when any selected file has no declared rowCount -- an honest
                    // "don't know", not a model (most STAC-sourced datasets, always)

const handle = download(request.dataset, area, filter, output, { sink: memorySink() });
const result = await handle.result;
result.bytes;       // the ORIGINAL file's byte count when one file is selected --
                    // nothing decoded, nothing re-encoded
```

Zero matching files throws `FILTER_NO_MATCH` (`context.files` is how many
existed before the filter) — there is no "0 rows, still a valid file" state
on this path the way there is on the decoded one. See pitfall 13 for
`rows: null`, how an unknown file size interacts with the ceiling, and the
`raw-no-pruning` warning's blind spot on a mixed dataset.

### Checking a collection before building anything

```js
import { collectionDownloadSupport } from '@cngeo/extract-core';

const collection = await fetch(collectionUrl).then((r) => r.json());
const support = collectionDownloadSupport(collection, { baseUrl: collectionUrl });

support.supported;   // boolean -- synchronous, no extra fetch
support.descriptor;  // the concrete descriptor, when supported
support.code;        // 'DATASET_UNSUPPORTED' for raster/zarr/pmtiles
support.message;     // names the asset types found
```

Render "unsupported" as the *absence* of a download widget, not an error
dialog. That is what this function is for.

---

## Recipe 4 — run a download, handling the estimate and the ceiling

```js
import { download, memorySink, autoSink } from '@cngeo/extract-core';

// In a browser, from a user gesture (showSaveFilePicker needs one):
//   const sink = await autoSink({ suggestedName: 'fields.geojson' });
// Headless / tests:
const sink = memorySink();

const handle = download(dataset, area, filter, output, { sink });
// `download()` returns SYNCHRONOUSLY so you can cancel during planning.
handle.state;   // 'planning'

// 1. Progress, if you want it.
handle.on('progress', (p) => {
  if (p.phase === 'reading') report(p.rowGroupsDone, p.rowGroupsTotal, p.rowsMatched);
});

// 2. The result. A ceiling breach REJECTS with CeilingExceededError
//    (`code: 'CEILING_EXCEEDED'`) and carries the estimate on the error,
//    so you no longer have to inspect `handle.estimate` first to be safe.
let result;
try {
  result = await handle.result;
} catch (err) {
  if (err.code !== 'CEILING_EXCEEDED') throw err;
  const est = err.context.estimate;
  if (est.rows.max > 10_000) {
    await handle.cancel('over budget');
    throw err;
  }
  // The auditable override. `acceptCeiling()` returns the CONTINUED run's
  // promise, because the one you were awaiting has already rejected.
  result = await handle.acceptCeiling();
}

result.rows;        // 795
result.bytes;       // bytes written
result.readBytes;   // bytes pulled from object storage
result.truncated;   // true iff `filter.limit` bound
result.attribution; // pass this on to whatever consumes the file
sink.chunks;        // the bytes, for memorySink
```

**`handle.estimate` is still there** and resolves even when the ceiling
trips, if you would rather branch before starting than catch a rejection.
Either shape is safe now: before 2026-11-12 a blocked handle's `result`
never settled at all, and this document carried a rule telling you to work
around that.

**A save dialog can now appear moments before a refusal.** The ceiling needs
the real sink kind (`blob` vs `filesystem` vs `memory` change the number —
see below), so `download()` resolves/opens the sink — including `autoSink`'s
`showSaveFilePicker` — **before** the ceiling gate, not after. A user can see
the picker, choose a file, and immediately get `CEILING_EXCEEDED`. The
mitigation: call `estimate()` with the same `output` first and confirm
*before* calling `download()` at all, so `download()`'s own gate is only
ever reached on a plan you already approved.

**Ceilings are derived per format and sink, not one flat number.**
`download()`/`estimate()` compute them with `effectiveCeiling({ format, sink,
overrides: options.ceiling })`:

- **Raw passthrough (recipe 3e) is never refused on `rows`** — nothing is
  decoded, so only `outputBytes`, `readBytes` and `files` can breach there.
  `est.rows` is still reported when every part declares a row count.
- `rows: 50,000,000`, `readBytes: 64 GiB`, `files: 10,000`, `blobBytes: 256
  MiB` are flat — the same for every format.
- `outputBytes` depends on the format's declared `capabilities.memoryFactor`
  (bytes of peak memory held per output byte it writes) and, only for a
  streaming format, the sink:
  - **streaming** (`memoryFactor: 0` — `geojson`, `geoparquet`, `parquet-raw`): unbounded
    (a 1 TiB sentinel, `UNBOUNDED_BYTES`) on a disk-backed sink or a `memory`
    sink — the format holds nothing of its own, so the real limit is the
    sink's, not this package's — but capped at `blobBytes` on a `blob` sink
    or when no sink exists yet (`sink: null`, e.g. before a picker has
    resolved one), the conservative choice. **`blobBytes` is the default
    for a blob sink, not a cap on one you configured:** a
    `blobSink({ maxBytes })` states its real limit on `sink.maxBytes`, and
    that is what both this cap and the buffering clamp below use (an
    explicit `ceiling.blobBytes` override still wins).
  - **buffering** (`memoryFactor` absent on a `streaming: false` format
    defaults to `3`; `gpkg` declares `3.0` — but **only on its fallback
    path**: where OPFS is available (every current Chromium and Firefox)
    `@cngeo/format-gpkg` runs SQLite on the `opfs-sahpool` VFS in a worker
    and is `streaming: true` / `memoryFactor: 0`, i.e. in the bullet above
    this one. Which it is depends on a capability probe, so **call
    `probeGpkgPath()` from `@cngeo/format-gpkg` once at startup if you show
    a size estimate before the first download** — until it has run, the
    lazy descriptor deliberately reports the conservative fallback numbers.
    `geoparquet` used to be here at `2` and has streamed since issue #4):
    `outputBytes = memoryBudget / memoryFactor` — `memoryBudget` defaults to
    **1 GiB** — because the cost is spent inside the writer (row arrays, a
    wasm heap, an export copy), not in where the bytes land, this derivation
    itself does not vary by sink *kind*. But a `blob` sink (or `sink: null`,
    the same conservative treatment as the streaming case above)
    additionally clamps the result to `blobBytes`
    (`Math.min(derived, blobBytes)`): `blobSink` genuinely refuses above 256
    MiB at write time regardless of what a format's memory factor would
    otherwise allow, so `gpkg` on its fallback path (~341 MiB derived)
    would otherwise pass this gate only to die at the sink's own
    limit later, with no `suggestedFormats` on that late failure. A `memory`
    sink is exempt from BOTH the budget (when `memoryFactor === 0`) AND the
    `blobBytes` clamp (always) — it is not a loophole for a buffering
    format's own derivation, which still applies in full on a `memorySink`
    (an earlier draft of this had the budget exemption wrong, which left
    `gpkg` through a `memorySink` unbounded).
- **`capabilities.maxOutputBytes`** is a limit the FORMAT imposes, and it
  narrows whichever of the two derivations above applies (an explicit
  `ceiling.outputBytes` override still wins over both). Today only
  `shapefile` declares one: **2 GiB**, because `.shx` stores byte offsets as
  signed int32 counts of 16-bit words, so `.shp`/`.dbf` stop being reliably
  readable around there — a fact about the file format, true on a server
  writing straight to disk, and the honest thing to refuse a large
  Shapefile for. `maxOutputBytesOf(format)` reads it.

**A streaming format's "unbounded" is this package's honesty, not the
world's.** `gpkg` on the OPFS path writes its database into OPFS before
copying it to the sink, so the browser's storage quota bounds it where no
`Ceiling` can see: running out raises `FORMAT_QUOTA_EXCEEDED` (the file is
deleted), and a UI should offer `geojson` or `parquet-raw` rather than
report an internal error. Two more codes of its own on that path:
`FORMAT_WORKER_TIMEOUT` (retryable — its worker stopped answering;
`context.step` names the stage) and `FORMAT_CAPABILITY` when the chunked
read cannot recognize sqlite-wasm's pool layout *and* the database is too
big for the one-piece fallback. Measured (2026-12-02, medians of 3):
a 1.2 GB GeoPackage writes in Chromium at ~228 MB/s holding ~337 MB, and
peak memory grows by 0.30 bytes per output byte against sql.js's 2.99.
`suggestedFormats` never names the raw path (see pitfall 11).

`shapefile`'s spool reaches the same wall through a different API, and
raises the same `FORMAT_QUOTA_EXCEEDED` (with `context.backend`,
`retryable: false`, and the half-written spool deleted); Node's `ENOSPC`
maps to it too. It needs neither of the other two codes — no worker, so
nothing to time out. Spools an interrupted page left behind are collected
once per session by `sweepOpfsSpools()`, which only ever removes files
older than 24 hours that OPFS is not holding a write lock on.

**`shapefile` streams, but only where it has somewhere to spool to.** It
writes each row's `.shp`/`.shx`/`.dbf` record straight to a spool — OPFS in
a browser, a temp file in Node — and assembles the `.shp.zip` at `close()`,
so it is `streaming: true` / `memoryFactor: 0` there, bounded by the 2 GiB
above (measured: a 61–140 MiB peak that does not track the output, so
0.68× of 100 MiB falling to 0.09× of 903 MiB — read the ratio, not the
figure; the absolute peak is V8's GC slack, not retention).
Where OPFS is unusable the bodies stay in the heap and it declares
`memoryFactor: 1.2`. Which one you get depends on a capability probe, so
**call `probeShapefilePath()` from `@cngeo/format-shapefile` once at startup
if you show a size estimate before the first download** — until it has run,
the lazy descriptor deliberately reports the conservative fallback numbers.
Same rule, same reason, as `gpkg`'s `probeGpkgPath()`.

Import `effectiveCeiling`, `memoryFactorOf`, `maxOutputBytesOf`,
`UNBOUNDED_BYTES`, `MEMORY_BUDGET_DEFAULT` from `@cngeo/extract-core` to
compute the same numbers a UI would show before calling `download()`.

`CeilingExceededError.context.suggestedFormats` lists OTHER registered
formats whose own `effectiveCeiling` would fit this exact plan. It never
names `parquet-raw`: that format has no `estimateBytes` (its size comes from
file metadata, not a schema+rows model), so it cannot be compared the same
way every other candidate is, and a raw-path breach reports
`suggestedFormats: []` outright — no candidate loop runs there at all. Don't
read either list as exhaustive; call `formats()` yourself if an unusual
format might actually serve the request.

Reading the estimate:

```js
est.rows;        // { min, max, estimate, exact } -- exact:false means it is a MODEL
est.readBytes;   // exact:true -- summed column-chunk sizes from the footers
est.requests;    // request DEPTH is the latency on this path, not bytes -- and it is
                 //   now the REAL range count (pitfall 9), not one per row group
est.coalesce;    // null unless you passed `coalesce`; then the policy plus
                 //   { wasteBytes, requestsWithout } -- what the trade costs and saves
est.prune;       // the narration: [{ stage, before, after, basis }, …]
est.columns;     // the output projection
est.warnings;    // see below
est.metadataSource;  // 'footer' | 'index' | 'mixed' -- see recipe 7's note on published indexes
```

**Exception: `est.metadataSource` is absent on a raw-passthrough estimate**
(`output.format: 'parquet-raw'`, recipe 3e). That path never opens a
part's footer OR a published index at all -- its plan comes from part
metadata (a declared `bbox`/`interval`/`rowCount`, or a probed size), so
there is no "which kind of metadata" to report. Read it as absent, not as
`'footer'` by default.

Warning codes and what they mean for you: `no-covering` (no bbox column —
or a declared covering none of the files can be read from — → full scan),
`single-row-group` (a file that cannot be pruned at all), `no-statistics`
(also raised, with a flat `columns` array, when a declared
`timeColumn`/`timeInterval` is not in the data files or cannot hold a time:
planning drops it instead of failing every read, and the window is not
applied to it), `degraded-to-bbox` (the `Area` has no usable
`filterGeometry`), `antimeridian-split`, `estimate-wide` (`max/estimate > 10`
— say "between X and Y", do not pretend to know), `share-alike` (the output
inherits a share-alike license), `large-download` (`{ bytes, estimatedSeconds
}`, fires over 1 GiB), `slow-download` (`{ estimatedSeconds }`, fires over
120 s at an assumed 10 MB/s), `index-unusable` (`{ indexUrl, reason }` —
a part's published parquet-footer index was found and not used, `reason`
one of `'spec'` / `'invalid'` / `'fetch-failed'` / `'stale'`), `index-partial`
(`{ indexUrl, missing }` — it does not cover those columns), `data-asset-skipped`
(`{ url, assets }` — a `data`-role, plainly-parquet asset of the same STAC
item or collection-mirror row was passed over because another asset already
qualified as the slice; FIRMS' `aggregate-r5`/`aggregate-r8` beside `data`
raise this, correctly — they are a different table, not a bigger answer) —
twelve codes so far. `index-unusable`/`index-partial`/`data-asset-skipped`
are all informational: nothing was read wrong, only dearer or narrower than
it might have been. Do not show them to an end user.

The raw path (recipe 3e) raises `share-alike` exactly as the decoded path
does — it matters most there, since a single file is handed over verbatim
with no `ATTRIBUTION.txt` beside it — and adds three codes of its own.
Raw-passthrough only: `raw-passthrough-unfiltered`
(`{ dropped }` — which of `where` / `columns` / `spatial-row-level` / `limit`
this path did NOT apply, because nothing is decoded to apply them to —
`spatial-row-level` fires whenever any `Area` was passed, regardless of
`filter.spatial.mode`; `limit` fires whenever `filter.limit` was set, since
a whole file is always returned verbatim, never truncated),
`raw-size-unknown` (`{ partsWithoutSize, partsTotal }` — at least one
selected file's size couldn't be resolved; `large-download`/`slow-download`
are suppressed on that same estimate, since presenting a partial byte sum as
"the size" would imply small when the truth is unknown), `raw-no-pruning`
(`{ basis }` — the filter narrowed by area or time but every surviving file
declares no bbox/interval to prune by, so nothing was actually pruned by
metadata, it just happened to all pass). **`raw-no-pruning` checks
`selected.every(...)`**: on a dataset where some files genuinely matched a
declared bbox/interval and others passed only because they declare none,
neither this warning nor any other signal fires for the second group — a
known gap, not a correctness bug (`basis` itself is never wrong; there is
just no way yet to say "some of these").

**All fifteen codes above — the twelve first, plus these three raw-only ones
— are FLAT on the warning object** (`w.bytes`, never `w.context.bytes`), so a
consumer can switch on `w.code` without special-casing any of them.

Output formats: `geojson` (`memoryFactor: 0` — streams; options `precision`,
`newlineDelimited`, `featureIdColumn`), `geoparquet` (`memoryFactor: 0` — **streams**: one row group is buffered,
encoded and handed to the sink at a time, so it is bounded like `geojson`,
not by `memoryBudget`; a group closes at `rowGroupSize` rows or
`rowGroupBytes` of geometry, whichever first; nested columns (struct,
list, map) are written as native Parquet groups from the source footer
schema, not JSON strings — except a column whose shape differs between the
selected files, or that `hyparquet-writer` cannot re-encode (a legacy
two-level list, a top-level `REPEATED` group, a non-string-keyed map),
which stays JSON text rather than failing; the dataset's **declared**
`bbox` covering struct becomes the covering instead of four added `bbox_*`
columns; options `compression` — `'snappy'` default, `'none'` ok, `'zstd'`
**refused** with `FORMAT_CAPABILITY` at `open()`; `rowGroupSize` (50,000),
`rowGroupBytes` (64 MiB), `writeCovering`), and `parquet-raw` (`memoryFactor: 0`, no
decode at all — recipe 3e). Anything else must be registered first;
`formats()` lists what is available without loading any of it.

---

## Recipe 5 — an uploaded `Area` is interchangeable

```js
import { areaFromFile, areaFromGeoJson, attachDropTarget } from '@cngeo/upload-core';

const { area, warnings } = await areaFromFile(file);
// ...or from a value you already have:
const r = await areaFromGeoJson(geojsonValue, { name: 'box.geojson' });

// The SAME estimate() call works on it. No branching anywhere downstream.
const est = await estimate(dataset, area, { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' } });
```

Report `warnings` to the user. Codes: `repaired` (with the list of fixes),
`overlapping-features`, `simplified`, `degraded-to-bbox`, `assumed-4326`.

`attachDropTarget(el, onResult, { onError })` wires drag/drop/paste. **Always
pass `onError`** — without it, a bad file silently does nothing. Also wire a
hidden `<input type="file">` to the same handler: it is the only path browser
automation can drive.

Refusals: `AREA_UNSUPPORTED_GEOMETRY` (points/lines only),
`AREA_EMPTY` (nothing survived repair), `AREA_INVALID_CRS` (a declared
non-4326 CRS — pass `{ onForeignCrs: 'assume-4326' }` to override, which
records the assumption), `UPLOAD_TOO_LARGE`, `UPLOAD_UNSUPPORTED_FORMAT`,
`UPLOAD_PARSE_ERROR`.

---

## The map widgets (recipes 6–10)

Six widgets, each a headless half you can run anywhere and a MapLibre
control that drives it. The headless halves below are executed by
`node docs/verify-snippets.mjs widgets` (and, for recipe 10,
`… verify-snippets.mjs iceberg`); a control needs a browser, and is
driven by the `examples/*/verify.mjs` named beside it (the manager methods
shown with it are covered by `@cngeo/maplibre`'s unit tests, on a stand-in
map).

The sixth is the **basemap chooser**, which recipe 6 documents beside the
layer stack it draws under. It is the one pair with no snippet here: both its
halves are covered by `@cngeo/maplibre`'s unit tests and by
`examples/layers-demo/verify.mjs`.

**Add every control after the map's `load` event**, and give them all the
**same `LayerManager`**: it is the one list of what is on the map.

## Recipe 6 — a layer stack, from STAC or by hand

A `LayerSpec` is plain JSON: `{ spec: 'cng-layer/1.0', id, title, kind,
source, style?, bbox?, attribution[], group? }` (`group` is carried on the
spec for a host's own use; the shipped layer panel does not group by it).
`kind` is one of
`pmtiles-vector`, `raster-tiles` (a server-rendered XYZ tileset, which a tiles
service's mosaic resolves to — recipe 7's `preferServerTiles`), `cog`,
`geojson`, `iceberg`, `timeline` (drawable), `scenes` (a
collection of imagery: not one picture, so it is *searched* — recipe 7 — and
each scene found becomes a `cog`), `table` and `unsupported` (nothing to
draw). `add()` rejects the last three with `LAYER_UNSUPPORTED`.

```js
import { layersFromCollection } from '@cngeo/stac';
import { validateLayerSpec } from '@cngeo/spec';

const url = 'https://storage.googleapis.com/carto-open-catalogs/ocha-cod-jamaica/main/parishes/collection.json';
const collection = await fetch(url).then((r) => r.json());
const layers = layersFromCollection(collection, { baseUrl: url });   // synchronous, no fetch of its own

const [layer] = layers;
layer.kind;              // 'pmtiles-vector'
layer.source.url;        // absolute: made so against `baseUrl`
layer.source.style?.url; // the collection's own style, when it publishes one
layer.attribution;       // what your UI MUST display

validateLayerSpec(layer);   // throws a CngError (`LAYER_INVALID`) for a spec that is not one
```

In a browser (`examples/layers-demo/verify.mjs`, 22 checks):

```js
import { LayerManager, LayerControl, BasemapControl, createBasemapModel, PORTOLAN_BASEMAPS, urlAddProvider } from '@cngeo/maplibre';

const manager = new LayerManager(map);                    // bottom-first; sits under the basemap's labels
const panel = new LayerControl({ manager, addProviders: [urlAddProvider({ layersFromCollection })] });
map.addControl(panel, 'top-right');

// The basemap chooser: five Portolan styles, keyless, from tiles.portolan-sdi.org.
// `initial` is the style you already gave the map -- recorded, never applied.
const basemaps = createBasemapModel({ map, manager, basemaps: PORTOLAN_BASEMAPS, initial: 'portolan-positron', layerControl: panel });
map.addControl(new BasemapControl({ model: basemaps }), 'bottom-right');

await manager.add(layer);                                 // drawn with the collection's own style
await manager.add({ spec: 'cng-layer/1.0', id: 'image', kind: 'cog', source: { url: 'https://example.org/scene.tif' } });
manager.move('image', 0);                                 // to the bottom; the map follows
manager.setOpacity('image', 0.6);
manager.list();          // [{ id, title, kind, visible, opacity, status, role?, error?, note?, attribution, spec }]
manager.attribution();   // every credit owed for what is shown

await basemaps.select('satellite');                       // a hybrid style + a Sentinel-2 COG, under the whole stack
basemaps.state;          // { current: 'satellite', basemaps, status: 'ready', note, error }
```

Hard rules:

- **`baseUrl` is required.** There is nothing else to resolve a relative
  asset href against, so without it `layersFromCollection` (and
  `imageryProfile`) throw `LAYER_INVALID` with `context.field: 'baseUrl'`.
- `add()` rejects with a coded error and, for a load failure
  (`LAYER_LOAD_FAILED`), **leaves the layer in the list** with
  `status: 'error'`. Read `list()`, do not assume.
- A COG is read by range request and reprojected in the browser from its own
  CRS (UTM included). It does not need to be in Web Mercator. A browser with
  no WebGL2 cannot draw a `cog` or a `timeline` at all, and `add()` refuses
  one there with `LAYER_UNSUPPORTED` rather than reporting `ready` over an
  empty map (`deckSupport()` is the same probe, if you would rather not
  offer the layer).
- A `geojson` layer given `source.url` is fetched by the renderer, not
  handed to MapLibre as a URL: a 404, an HTML error page or a body that is
  not GeoJSON is `LAYER_LOAD_FAILED` rather than a layer that is `ready`
  with nothing drawn.
- `source` is data. A function anywhere in it fails validation.
- **`add(spec, { role: 'basemap' })` owns index 0.** It pins the layer under
  the whole style, not just its labels, and replaces whatever basemap entry
  was there before — there is at most one. While it exists nothing else can
  reach index 0: `move(id, 0)` and `add(spec, { index: 0 })` both clamp to 1,
  and the basemap itself has no move. It is also kept out of the layer
  panel's rows, so a user cannot drag it over the data or remove it. The
  chooser is what normally adds one; a host that wants a basemap of its own
  can pass the role itself. Only `'basemap'` is read; any other value is
  ignored.
- **The chooser's five styles are the Portolan styles**, keyless from
  `tiles.portolan-sdi.org`. `satellite` is the one with `imagery`: the
  `portolan-hybrid` overlay, which ships no pictures of its own, over the
  quarter of the Sentinel-2 cloudless mosaic pinned in `PORTOLAN_BASEMAPS` —
  `quarter=2025.Q4` today, bumped by editing that descriptor against
  `https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/collection.json`.
  The mosaic is an overview, sharp to about zoom 9, which the chooser says on
  that row permanently.
- **`select()` is safe to call again before the last one finishes**, and the
  superseded pick never writes to the model or touches the map. A style that
  will not fetch or parse reports `status: 'failed'` and leaves the previous
  basemap on the map. A failure AFTER the swap was committed -- the
  `style.load` backstop timing out, or the satellite's imagery failing to add
  -- also reports `'failed'`, but with `state.current` already moved to the
  NEW id: the old basemap is gone by then, so naming it would make the button
  and the next pick wrong.
- **`initial` is the style you already applied, so a descriptor with
  `imagery` is not one.** Pass `satellite` as `initial` and the chooser
  reports it as current over a map with no mosaic: the model records
  `initial` and never adds a layer on construction. `model.destroy()` is the
  other half of that bookkeeping -- it removes the imagery layer the model
  itself added, which the panel never shows a row for and nothing else could
  remove.
- **A basemap switch does not make the data layers read their data again.**
  `setStyle()` drops their sources and `LayerManager` adds them back from
  what each renderer already holds. Measured on 2026-12-29 against
  `layers-demo`'s OpenAerialMap `cog`: +0 requests to the COG's host across a
  switch, against +4 for a zoom to 15 and +3 for a pan and zoom to 16 on the
  same counter.

## Recipe 7 — imagery search over STAC-GeoParquet

One search for any collection whose items are published as GeoParquet:
Sentinel-2, NAIP, OpenAerialMap. `imageryProfile()` absorbs how they differ
(where the items file is, which asset is the picture, whether `assets` is a
struct or a JSON string, a `datetime` or a start/end interval).

```js
import { imageryProfile, ImagerySearch } from '@cngeo/stac';

const collectionUrl = 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/collection.json';
const collection = await fetch(collectionUrl).then((r) => r.json());
const profile = imageryProfile(collection, { baseUrl: collectionUrl });
const search = new ImagerySearch(profile);

profile.filters;   // what a panel can offer: [{ column: 'eo:cloud_cover', label, kind: 'max', type }, …]

const { scenes, truncated, plan } = await search.search({
  area,                                            // an Area (recipes 1, 5), or omit for everywhere
  time: { start: '2025-06-01T00:00:00Z', end: '2025-06-08T00:00:00Z' },
  where: [{ col: 'eo:cloud_cover', op: '<=', value: 60 }],
  limit: 20,                                       // default 200
  onScenes: (batch) => draw(batch),                // as each row group is read
});

scenes[0];   // { id, datetime, start, end, bbox: [w, s, e, n], geometry, properties, thumbnail, self, assets? }
             // newest first, unless `sort` says otherwise

const layer = await search.layerSpecFor(scenes[0]);   // a 'cog' LayerSpec for the scene's picture
```

In a browser (`examples/imagery-search/verify.mjs`, per collection):

```js
import { LayerManager, ImagerySearchControl } from '@cngeo/maplibre';
map.addControl(new ImagerySearchControl({ search, manager, addAllMax: 10 }), 'top-left');
// area (the map view, or one you hand it: `area: () => Area`), dates, the profile's filters, cards with
// thumbnails, footprints on the map, and "Add to map" -> manager.add(layerSpecFor(scene))
// One click on a card (or on its footprint) adds or removes it; a double click, or the card's
// magnifier, zooms to it; "Add all" walks the top of the list, up to `addAllMax`, and can be stopped.
```

Hard rules:

- `search()` is safe to call again before the last one finishes: **the
  superseded one resolves `{ scenes: [], superseded: true }`, never
  rejects.** Check the flag before you clear a list.
- **A time filter means "overlaps the window"**, per row, as
  `start_datetime ?? datetime` … `end_datetime ?? datetime`. OpenAerialMap
  items have no `datetime` at all, and are found. A zone-less `time.start`/
  `time.end` (what an `<input type="datetime-local">` produces) is read as
  UTC, not the reader's own zone.
- The first search of a collection pays for its part listing and footers
  (Sentinel-2: about 8 MB, several seconds, more on a slow day — the snippet
  above has measured between 10 and 36 s cold). Both are kept for ten
  minutes and up to 64 entries, least recently used dropped first
  (`options.maxAgeMs`; a bigger bound needs your own `options.cache`, a
  `createPlanCache({ maxEntries })`), so a repeated search pays for row
  reads only. `search.warm()`, when the panel opens, pays for the listing ahead of
  time — and for the footer too only when the items are one file (NAIP,
  OpenAerialMap), not a partitioned set (Sentinel-2) **unless you tell it
  the window**: `search.warm({ time, area? })` additionally opens the
  footer(s) of whichever parts that window selects (Sentinel-2: usually
  one year, out of a 12-file listing), so the first `search()` with that
  SAME window finds the listing AND the footer already cached and pays for
  row reads only. Call it again with a new window (a changed date field)
  to warm that one too — a search that starts before a warm finishes
  shares its in-flight listing/footer loads rather than repeating them,
  and a footer that fails to open while warming is never fatal and never
  poisons the search that follows. Omit the window, or call `warm()` with
  none, and it costs exactly what it always did: the listing, never every
  part's footer opened blindly.
- `imageryProfile(collection, { baseUrl })` keeps the `collection` document
  it was handed (`profile.collectionDocument`), and `ImagerySearch` forwards
  it to `resolveDataset`/`enumeratePartitions` instead of fetching
  `collectionUrl` again -- so the snippet above, which already fetches the
  collection itself, issues **zero** further requests for it. Before this,
  a cold search of a partitioned collection fetched its `collection.json`
  three times over (this page, `resolveDataset`, and the `stac-items`
  enumeration reading its `links`).
- **Do not ask for `assets` in a search of Sentinel-2.** It is a JSON string
  of about 18 KB a row. `layerSpecFor(scene)` finds the one asset it needs.
- **A part can publish an index of its footer** (`cng-pqidx/1.0`,
  spec-draft/parquet-sidecar.md): one small JSON document carrying the
  column-chunk byte ranges and per-row-group statistics a plan needs, in
  place of the footer — 0.4 MB against 7.9 MB on Sentinel-2's 2025 part, one
  request instead of three. The rows returned never change; what can change
  is pruning cost when the index carries fewer statistics than the footer
  for the columns searched, and `plan.metadataSource`
  (`'footer' | 'index' | 'mixed'`) says which was used. A collection's items declare theirs as an asset with
  `roles: ['index']` bound by `cng:indexes`, which costs no extra request
  because the item document is fetched anyway. For a collection that
  declares none — every published one today — supply them yourself:
  `imageryProfile(collection, { baseUrl, indexes: { '<part url>': '<index
  url>' } })`, or `indexNaming: '{stem}.pqidx.json'` (`{stem}`, `{name}`,
  `{parent}` are filled from the part's URL, and the template may point at
  another host, since an index's offsets are absolute). `indexNaming` is the
  one form that can 404; a miss reads the footer and raises
  `index-unusable`.
- A non-finite or non-positive `limit` (`0`, a negative number, `NaN`) is
  not refused: it falls back to the default (200).
- `truncated: true` means `limit` cut the list, not that the search failed.
- **Every way of adding or zooming goes through two model primitives**,
  `model.toggle(id)` and `model.focus(id)` — the card, the card's icons, a
  click on a footprint (`model.topOf(ids)` picks the one highest in the
  result list, the same one hovering highlights) and `model.addAll()`. Add
  a way of your own by calling those, not by calling `manager.add` again:
  the add icon's state, the `is-added` card and the Stop button all read one
  piece of state. The single/double click pair is settled by a 250 ms timer
  (`CLICK_DELAY_MS`), and a click with `event.detail > 1` is left to
  `dblclick`.
- **`addAll` is capped** (`addAllMax`, default 10) and sequential. Each
  scene is a `cog` layer holding its own open file and reading its own
  tiles; "add all" of a 200-scene answer is not a thing to hand a browser.
  The button says which it is doing — `Add all 6` against `Add top 10` —
  and becomes `Stop (3/10)` while it runs.
- **A 16-bit scene is stretched, and says so.** `layerSpecFor` copies a
  declared `raster:bands[].statistics` onto the layer as `source.rescale`;
  with nothing declared, the `cog` renderer measures the 2nd–98th percentile
  of one tile of the file's smallest overview and notes the range on the
  layer. Without this, OpenAerialMap's 2016 DigitalGlobe scenes (uint16, DN
  450–1200, no statistics anywhere) draw as black rectangles that report
  `ready`. 8-bit files are untouched. See pitfall 14.
- **Ask a tiles service before reading a COG in the browser.**
  `preferServerTiles(layers, { tilesService })` turns each collection-level
  `cog` the service holds into a `raster-tiles` layer and leaves the rest
  alone, reporting `{ moved, kept }`. It is for collection-level assets
  only: a Portolan tiles service keys collection assets, item mirrors and
  zarr, **not** the per-item hrefs a scene search returns, so scenes stay on
  the client-side COG path no matter what the service holds.

## Recipe 8 — catalog search over a `collections.parquet`

A STAC-GeoParquet index of collections — the Portolan registry's has 6,941 —
searched in the browser: text, area, time, licence, and what each can be
drawn as.

```js
import { CatalogIndex } from '@cngeo/stac';

const index = new CatalogIndex('https://registry.portolan-sdi.org/v0.1/collections.parquet');
await index.load();                // or let the first search do it
index.entries.length;              // 6,941 (2026-11-25)

const { results, total, facets } = await index.search({ text: 'buildings', limit: 10 });
results[0];        // { key, id, title, description, href, license, keywords, catalog, catalogs,
                   //   bbox, start, end, kinds, thumbnail, score, fit }
facets.license;    // [{ value: 'CC-BY-4.0', count }, …]  -- also facets.catalog, facets.kinds

const { drawable, undrawable, source } = await index.resolve(results[0]);
drawable;          // LayerSpec[]: hand each to manager.add()
undrawable;        // [{ title, kind: 'table', reason }] -- say why, do not hide it
source;            // 'render' (read from the index) or 'collection' (its JSON was fetched)
```

`search()` also takes `area` (an `Area`), `time: { start?, end? }`,
`license`, `catalog` and `kinds`. Results whose extent *fits* the area rank
above global ones. A zone-less `time.start`/`time.end` is read as UTC, not
the reader's own zone, and a non-finite or non-positive `limit` falls back
to the default (50).

```js
const one = facets.catalog[0];                                            // { value, count }
(await index.search({ text: 'buildings', catalog: one.value })).total;   // === one.count
```

**An option `search()` does not know is ignored, not refused**: `within:
'unosat'` returns everything, unfiltered. The names are exactly those above.

In a browser (`examples/catalog-search/verify.mjs`: 23 checks against the
live registry, and the same 23 again against an index with a `render` column
when `experiments/e13-render-column/build.mjs` has built one locally):

```js
import { LayerManager, LayerControl, CatalogSearchControl, catalogAddProvider } from '@cngeo/maplibre';

const catalog = new CatalogSearchControl({ index, manager });
map.addControl(catalog, 'top-left');
// The layer panel's "Add" button leads to it:
map.addControl(new LayerControl({ manager, addProviders: [catalogAddProvider(catalog)] }), 'top-right');
```

Hard rules:

- The index is loaded once, light columns only: of the registry's 20 MB,
  about 2 MB is read. Never `original` (each collection's whole JSON: 12.5 MB
  of the file) or `links`. **A file's size is found with a ranged GET, not
  HEAD**: GitHub Pages, which hosts the registry, answers HEAD with the
  length of the file's gzip encoding, and the footer is then looked for in
  the wrong place. `remoteByteLength()` in `@cngeo/extract-core` is the
  function; use it if you open a parquet file yourself.
- A superseded `search()` resolves `{ results: [], total: 0, superseded:
  true }`. Safe on every keystroke.
- Typos resolve: `"buildngs"` finds buildings (one edit, on words of six
  letters or more).
- **What a result can be drawn as is known only to an index with a `render`
  column, and the live registry has none** (`index.hasRender === false`). So
  there: `results[n].kinds` is `[]`, `facets.kinds` is `[]`, a `kinds` filter
  matches nothing, and `resolve()` costs one fetch of the collection's JSON.
  (`experiments/e13-render-column/` measures what the column would cost:
  454 KB.)
- Two results can share an `id` across catalogs. `key` is unique; layer ids
  are disambiguated when both are added.

## Recipe 9 — a timeline over chunks of any size

A histogram of time under the map, a selection that decides what the map
draws, and play / pause — over files that each cover a span of time. A
chunk's **span** is whatever it says (a year, a month, a week); the
**bucket unit** inside it is `day` or `month`.

```js
import { chunksFromTemplate, forView, forSelection } from '@cngeo/timeline';

const BASE = 'https://data.source.coop/portolan-mirrors/firms-catalog/detections';
const years = chunksFromTemplate({
  template: `${BASE}/year={YYYY}/fire-{YYYY}.pmtiles`,
  period: 'year',                      // 'year' | 'month' | 'week' | 'day' | { days: n }
  start: '20001101',                   // day keys: YYYYMMDD, always UTC
  end: '20261125',                     // default: today
});
years.length;   // 27
years[0];       // { id: '2000', start: '20001101', end: '20001231', unit: 'day', format: 'pmtiles', url, priority: 0 }

// Monthly files are the same thing with another period.
const months = chunksFromTemplate({ template: 'https://example.org/{YYYY}/{MM}.pmtiles', period: 'month', start: '20240101', end: '20241231' });
forSelection(months, { from: '20240120', to: '20240310' }, 'day').length;   // 3: a selection draws from every chunk it touches

// With a monthly overview beside the years, a narrow view is days and a wide one months.
const overview = { id: 'alltime', start: '20001101', end: '20261130', unit: 'month', format: 'pmtiles', url: `${BASE}/alltime.pmtiles` };
forView([...years, overview], { from: '20260818', to: '20261125' });   // { unit: 'day',   load: [2026] }
forView([...years, overview], { from: '20150101', to: '20261125' });   // { unit: 'month', load: [alltime] }
```

From a STAC collection whose items have dates and a tiles asset:

```js
import { chunksFromStac } from '@cngeo/stac';

const url = 'https://data.source.coop/portolan-mirrors/firms-catalog/detections/collection.json';
const { chunks, skipped } = await chunksFromStac(await fetch(url).then((r) => r.json()), { baseUrl: url });
chunks.length;   // 27 -- one request per item
skipped;         // [{ href, reason }] for an item that is gone or has no tiles
```

In a browser (`examples/timeline-firms/verify.mjs`, 27 checks):

```js
import { LayerManager, LayerControl, TimelineControl, describePmtilesChunk } from '@cngeo/maplibre';

const fires = {
  spec: 'cng-layer/1.0', id: 'fires', title: 'Active fires', kind: 'timeline',
  source: {
    chunks: [...years, { ...(await describePmtilesChunk(`${BASE}/alltime.pmtiles`)), id: 'alltime' }],
    aggregate: { layer: 'aggregate', idProperty: 'a5_cell' },   // cells with a count_YYYYMMDD column per day
    points: { layer: 'features', property: 'day' },             // features that each carry their own day
  },
  attribution: [{ text: 'NASA FIRMS' }],
};
map.addControl(new TimelineControl({ manager, layer: fires, metricLabel: 'detections' }), 'bottom-left');
manager.handle('fires');   // the session: state, on('change'), setView(), setSelection(), retry()
```

PMTiles is one chunk **format**. Anything that can answer "counts per bucket
for this view" and "draw this window" is another, and the orchestrator does
not know the difference:

```js
import { createChunkSet } from '@cngeo/timeline';

const counts = { 20240105: 3, 20240106: 5, 20240210: 2 };
const memoryFormat = {
  async open(chunk) {
    return { unit: chunk.unit };                 // whatever mount() needs
  },
  mount({ chunk, settled }) {
    const mine = Object.fromEntries(Object.entries(counts).filter(([day]) => day >= chunk.start && day <= chunk.end));
    settled(true);                               // "what I have for this view is complete"
    return {
      setWindow(window) {},                      // { unit, ranges: [[from, to], …] } to draw; null = nothing
      histogram(viewport) { return mine; },      // { bucketKey: count } for what is in view
      freeze() {},                               // keep showing what you show: a successor is loading
      destroy() {},
    };
  },
};

const set = createChunkSet({
  chunks: chunksFromTemplate({ template: 'https://example.org/{YYYY}-{MM}.bin', period: 'month', start: '20240101', end: '20240229', format: 'memory' }),
  formats: { memory: memoryFormat },
});
set.setViewport({ bbox: [-180, -85, 180, 85], zoom: 2 });
set.setView({ from: '20240101', to: '20240229' });
set.setSelection({ from: '20240105', to: '20240210' });
// ...a moment later:
set.state.drawing.length;   // 2 -- the selection spans both chunks, so both draw
set.state.histogram;        // { 20240105: 3, 20240106: 5, 20240210: 2 }
set.destroy();
```

On a map, `registerChunkFormat(name, factory)` from `@cngeo/maplibre` adds
such a format to the timeline layer; its mounts also return deck.gl layers.
**No GeoParquet format is built.** The interface is the place for one.

Hard rules:

- **A descriptor must say what its file really holds.** One that claims more
  shows the difference as loaded-and-empty: false zeros, indistinguishable
  from "no fires". For a file whose span is not in its name (a rolling
  "latest", an overview rebuilt monthly) ask the file:
  `describePmtilesChunk(url)`. A catalog's item dates can lag its file too.
- The **axis** is the whole chunk set; what is **loaded** follows the view
  (`cap`, default 3 big chunks); what **draws** follows the selection. What is
  not loaded is hatched, never drawn as zero: `state.gaps`. A chunk wholly
  inside another's span (a rolling "latest" week inside its year) is an
  **overlay** and is capped separately — at most `cap` of them, nearest the
  middle of the view — so `forView` returns at most `2 × cap` chunks. A
  bucket whose overlay did not load is drawn from the chunk that contains
  it, not as a gap.
- Where chunks overlap, each bucket has **one owner**: higher `priority`,
  then the narrower span.
- A chunk that will not open is in `state.failed`, with a `retry(id)`. It
  does not fail the layer unless the layer has never shown anything.
- Day keys are **UTC calendar days**. A date-time with no zone is read as
  UTC, not in the viewer's zone. A date in a descriptor must be a day key
  (`YYYYMMDD`) or ISO 8601; any other string (`'2024/01/01'`) is refused with
  `TIMELINE_INVALID` rather than read in the viewer's zone.
- A page with a timeline needs `@cngeo/timeline` in its import map (see
  Setup). It fails when the layer is added, not at load, without it.

## Recipe 10 — an Apache Iceberg table, and its history

A published Iceberg table is `metadata.json` + manifests + Parquet files on
object storage, which is a cloud-native dataset like any other here: no
server, no catalog service, range requests only. What Iceberg adds is a
**history** — every commit is a snapshot you can read — and **manifests**,
which carry each data file's row count, byte size and, in format-version 3,
its geometry's bounding box. Those bounds are what makes a large table
usable: a file the view cannot touch is never opened.

The reader is [icebird](https://github.com/hyparam/icebird) (MIT, hyparam),
loaded lazily from a committed bundle (`packages/stac/vendor/icebird.js`,
built by `npm run build:icebird`, held to a fresh build by
`npm run check:icebird`) the first time a table is opened.

```js
import { openIcebergTable } from '@cngeo/stac';

const table = await openIcebergTable(
  'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/warehouse/fixtures/snapshots_basic/metadata/v6.metadata.json',
);

table.formatVersion;        // 3
table.snapshots;            // newest first, `current` flagged -- a time-travel picker
table.snapshots[0];         // { id, timestamp, operation, rows, files, current, schemaId, sequence }
table.rowCount();           // 20000  (of the current snapshot, from its summary)
table.currentSnapshotId;    // '2423705212070091269' -- a STRING, always

const schema = table.schema();
schema.geometry;            // { id, name: 'geometry', type, crs: 'OGC:CRS84', required }
schema.fields;              // every column, with its Iceberg type as text

table.stats;                // { requests: 1, bytes: 3769 } -- ALL of the above is one read
table.close();
```

`openIcebergTable` takes the **`metadata.json`**, not the table folder. For
a folder, a STAC document or anything a user typed, see `resolveIcebergInput`
below.

### Reading features, and being told what you got

```js
const { files } = await table.files();   // the manifests; no data file opened
files[0];        // { url, rows, bytes, bbox }  -- bbox is in the TABLE's CRS, or null

const fc = await table.features({ limit: 200, fields: ['id', 'feature_name'] });
fc.type;                  // 'FeatureCollection' -- lon/lat, whatever the table's CRS
fc.complete;              // false
fc.reason;                // 'the first 200 features of the table, stopped at the limit'
fc.counts;                // { features: 200, rowsScanned: 200, rowsAvailable: 20000,
                          //   filesRead: 1, filesSelected: 3, filesTotal: 3,
                          //   filesPruned: 0, outsideBbox: 0, droppedFeatures: 0 }
fc.read;                  // { requests: 1, bytes: 148830 } -- what THIS call spent
fc.budgetStopped;         // true when BYTES, not the row limit, ended the read
fc.unusableFields;        // columns the snapshot has that cannot be a property (a MAP, a struct)
fc.crs;                   // 'OGC:CRS84'; `reprojectedFrom` names a transform, if one ran

// A bbox narrows it twice: whole files go by their manifest bounds with no
// data request at all, and inside a surviving file only the row groups whose
// own bounding box touches the view are read.
const box = await table.features({ limit: 500, bbox: [-160, 18, -154, 23] });
box.features.length;      // 18
box.complete;             // true  <- under the limit, so this IS every feature in the box
box.counts.filesPruned;   // files ruled out by the manifests
box.counts.rowGroupsRead; // of `rowGroupsTotal` -- null when nothing could be narrowed
await table.extent();     // [w, s, e, n] of the whole table, from the manifests
```

**`complete: false` means what you have is a sample.** Say so in the UI. A
feature count that is really a row limit is the one bug this reader could
ship that nobody would notice, which is why it is a field and not a warning.

### One URL, five shapes

```js
import { resolveIcebergInput, layersFromCollection } from '@cngeo/stac';

// A STAC collection with an Iceberg asset -> one table.
(await resolveIcebergInput(COLLECTION_URL)).kind;    // 'collection'
// A STAC catalog -> every collection under it that has one (walked, bounded).
(await resolveIcebergInput(CATALOG_URL)).tables.length;   // 7
// A bare table FOLDER -> its current metadata file, from metadata/version-hint.text
// (an integer for a Hadoop-style writer, a UUID for DuckDB).
(await resolveIcebergInput(TABLE_ROOT)).tables[0].url;    // '…/metadata/v11.metadata.json'
// A metadata.json -> itself.
(await resolveIcebergInput(METADATA_URL)).kind;      // 'table'
// An Iceberg REST catalog -> every table in every namespace.
const rest = await resolveIcebergInput(
  'https://data.source.coop/portolan-mirrors/iceberg-testbed/hydrography/iceberg-rest/v1/config',
);
rest.kind;                 // 'rest-catalog'
rest.tables.length;        // 15
rest.tables[0].title;      // 'nhdplus_hr.nhd_flowline' -- namespace.table
rest.tables[0].url;        // the `metadata-location` the catalog published
rest.tables[0].rowCount;   // 1943065 -- loadTable carried the metadata, so this cost no extra read
```

It is told apart from **what comes back**, never from how the URL is spelt,
and a failure says what was tried: `ICEBERG_METADATA_NOT_FOUND` carries
`context.tried`, a list of `{ url, outcome }`.

**A REST catalog is read, not talked to.** Three GETs — `/v1/namespaces`,
`/v1/{ns}/tables`, and one `loadTable` per table — which is exactly what a
**static** catalog (a tree of JSON files on object storage, like the
testbed's `hydrography/iceberg-rest`) can answer with no service running and
no credentials. The catalog ROOT works as well as its `/v1/config`: a URL
that is nothing else is asked for `/v1/config` last, after the table-root
attempt. A credentialled service answers the same three and works here too
when it is open to the browser; one that is not fails at `/v1/namespaces`
with its own status, said plainly. A table whose `metadata-location` is not
http(s) — an `s3://` URI, the usual case for a warehouse not published for
the web — is listed in `skipped` with that reason rather than offered as a
table that cannot be opened. `walkIcebergRest(config, { baseUrl })` is the
walk on its own, and `prefix` from the config's `defaults`/`overrides` is
honoured.

And with no fetch at all, from a collection document you already have:

```js
const [layer] = layersFromCollection(collection, { baseUrl: COLLECTION_URL });
layer.kind;                 // 'iceberg'
layer.source.url;           // the metadata.json, made absolute
layer.source.snapshotId;    // '2423705212070091269' -- from iceberg:current_snapshot_id
```

### Time travel

```js
const oldest = table.snapshots.at(-1);
table.schema({ snapshotId: oldest.id }).fields;      // the columns AT THAT COMMIT
await table.features({ limit: 10, snapshotId: oldest.id });
table.resolveSnapshotId('latest');   // the current id: an unknown pin is ignored, not an error
```

A snapshot that named an older schema reads that older schema — four of the
fixtures exist to prove it. A **stale pin** (a STAC document naming a
snapshot a re-upload dropped) reads the current snapshot rather than turning
a readable table into an error.

### On a map

`kind: 'iceberg'` is drawable. `source` is `{ url, snapshotId?,
geometryColumn?, fields?, maxFeatures?, followView?, rowCount?, tableId? }`
— or `{ local: true, ref }` for a table the page holds in memory (a drop).

```js
import { LayerManager, LayerControl, IcebergControl, icebergAddProvider } from '@cngeo/maplibre';

const manager = new LayerManager(map);
const iceberg = new IcebergControl({ manager, maxFeatures: 2000, onError: (err) => report(err) });
map.addControl(iceberg, 'top-left');
map.addControl(new LayerControl({ manager, addProviders: [icebergAddProvider(iceberg)] }), 'top-right');

await iceberg.openUrl(COLLECTION_URL);     // or the user types it, or drops a folder

const session = manager.handle(layerId);   // what the panel drives
session.state;                             // { status, snapshots, snapshotId, schema, result, followView, extent }
await session.setSnapshot(oldest.id);      // re-reads and redraws: the map IS the time machine
await session.setFollowView(false);        // stop re-reading on every pan
session.on((state) => render(state));
```

The panel takes a URL, a dragged link, a dropped `*.metadata.json`, a dropped
STAC document, or a whole dropped table **folder** — read from the `File`
objects with no upload (measured: a 5-file table folder drew all 87 features
with zero requests for the table's own files). It has a hidden
`<input type="file">` and a hidden `<input type="file" webkitdirectory>`,
which are the only drop paths browser automation can drive
(`examples/iceberg-viewer/verify.mjs`, 55 checks).

Hard rules:

- **`openIcebergTable` takes the metadata.json**, in a `metadata/` folder
  under the table root — the layout every writer produces and the one
  icebird addresses. Anything else is `ICEBERG_INVALID_URL`.
- A **snapshot id is a string of digits**, everywhere, in the spec and in
  the API. It is 64-bit and does not survive a JSON round trip as a number
  (see pitfall 14).
- `features()` is bounded by `limit` (default 5,000), by `maxBytes` (default
  32 MiB, `DEFAULT_BYTE_BUDGET`) and, when you pass one, by `bbox`. None is
  optional on a big table: there is no streaming back-pressure here, only
  caps. **Pass the view's bbox** — it is what makes the three pruning steps
  fire (manifest bounds, then row groups, then the row itself).
- **A row limit is not a byte limit** (pitfall 18). The byte budget is what
  makes a table of megabyte rows openable at all.
- A table with **no geometry or geography column** is `ICEBERG_NO_GEOMETRY`,
  and the message names the columns it does have.
- **Any EPSG code draws.** lon/lat (4326, CRS84, NAD83, ETRS89, GDA94)
  passes through; EPSG:3857 is four lines of arithmetic; a UTM zone comes
  from the 221 definitions `@cngeo/maplibre` already generates; and anything
  else is looked up once, cached, from `EPSG_DEFINITION_URL`
  (`https://epsg.io/{code}.proj4` — CORS-open plain text, with `+units=us-ft`
  intact, which is what State Plane needs). `setCrsRegistry(fn)` replaces
  that lookup with your own, `setCrsRegistry(null)` makes every unknown code
  a refusal with no third-party request at all, and a definition in
  `crsDefinitions` always wins. Only a code nothing can resolve is
  `ICEBERG_CRS_UNSUPPORTED` — refused, never drawn near 0/0. Verified live
  on two State Plane tables in US survey feet: EPSG:3566 parcels land in
  Sandy, Utah and EPSG:2263 flood zones on Long Island's east end, inside
  their collections' declared extents.
- **A table's own bounds are in its own CRS**, so a lon/lat view box is
  projected INTO that CRS before any pruning compares anything — sampled
  along its edges, not corner to corner, because a conic projection
  (every State Plane zone) curves them and a box that is too small prunes
  away data that is really in view.
- **A pre-v3 table has no geometry type**, so one is guessed: a `binary`
  column named `geometry`, `geom`, `wkb_geometry`, `the_geom`, `geography`
  or `shape` (or the one `table:primary_geometry` names) is read as WKB, and
  `schema().geometry.encoding` is `'wkb'` rather than `'native'` to say that
  it was a guess. A declared geo type is never second-guessed, so a stray
  `binary` column called `shape` beside a real geometry column stays an
  ordinary column. The decoder is the one `@cngeo/extract-core` uses for
  GeoParquet: Point, MultiPoint, Polygon and MultiPolygon. A column that
  turns out not to hold WKB at all fails with `ICEBERG_NO_GEOMETRY` after ten
  rows rather than quietly drawing nothing — but a pre-v3 table of
  LINESTRINGs is **not supported**, and that is how it reports.
- **Writing is not implemented.** This reads static files. A table whose
  `iceberg:catalog_type` is not `static` is still offered, with `unsupported`
  set to a sentence saying the read may fail for want of credentials; icebird
  itself has the REST, Glue and S3 Tables clients if you need them.
- **A REST catalog is read, not talked to.** `resolveIcebergInput` asks an
  Iceberg REST catalog's three read endpoints and nothing else — no token
  endpoint, no credentials, no write — which is exactly what a *static*
  catalog can answer. Glue, Hive and S3 Tables have no such HTTP surface and
  are not reached at all; a table of theirs is opened by its own
  `metadata.json` URL, like any other.

### Checking a table out: the working copy

Everything above re-reads the table whenever the view changes. A **working
copy** reads once instead and holds the rows, so that filtering, sorting and
panning are local, instant and **exact** — the copy is its own denominator.
The model is
[portolan-browser PR #201](https://github.com/portolan-sdi/portolan-browser/pull/201)'s;
the engine is `@cngeo/extract-core`, the Iceberg half is `@cngeo/stac`, and a
layer opts in with one field.

```js
import { openIcebergTable, icebergCopySource } from '@cngeo/stac';
import { fillWorkingCopy, createCopyDefinition, queryCopy, coversBbox, copyRowAt, COPY_BYTES } from '@cngeo/extract-core';

const table = await openIcebergTable(METADATA_URL);
const { copy } = await fillWorkingCopy(icebergCopySource(table), createCopyDefinition({}), { budget: COPY_BYTES });

copy.provenance.scope;          // 'entire' | 'subset' | 'sample'
copy.provenance.complete;       // true -- 20,000 points fit under the budget
copy.rows.length;               // 20000, and `totalRowsExact: true`

const before = table.stats.requests;
queryCopy(copy, { bbox: [-180, -90, 0, 90] }).count;          // exact
queryCopy(copy, { sort: { column: 'id', direction: 'desc' } });
queryCopy(copy, { conditions: [{ id: 1, column: 'id', kind: 'text', op: 'contains', value: '107' }] }).count;  // 2108
table.stats.requests === before;   // true -- none of that touched the network
coversBbox(copy, [-10, -10, 10, 10]);   // 'inside': it holds everything there is
```

Measured live: 20,000 points cost **1.3 MB and 11 requests** to check out, and
100,000 rows filter-and-sort in **~8 ms**.

On a map, `source.copy` (`true`, or `{ budget, maxRows }`) turns it on, and
`IcebergControl({ copy })` passes it to every table the panel opens:

```js
map.addControl(new IcebergControl({ manager, copy: { budget: 48 * 1024 * 1024, maxRows: 200000 } }), 'top-left');

const session = manager.handle(layerId);
session.state.copy;        // the provenance object: scope, complete, rows, totalRows, bytes, which rail stopped it
session.state.view;        // { count, bounds } -- what is drawn, counted off the copy
session.state.coverage;    // 'inside' | 'partial' | 'outside' for the current view
session.setConditions(conditions);   // local, no network
session.setSort({ column: 'id', direction: 'desc' });   // local, no network
await session.updateCopy({ area });  // the ONE network action after the first fill
```

Hard rules:

- **`scope` is the claim, and a UI must render it.** `entire` = the read
  finished and nothing narrowed it; `subset` = every row the definition
  selects, with an edge the reader can see; `sample` = the first rows, with
  nothing to show for a boundary and nothing to promise. Completeness is the
  axis, not geometry: a complete read under conditions alone is a **subset**,
  not a sample.
- **An incomplete copy never reports `coverage: 'inside'`**, however the
  geometry works out — `inside` is a promise that a count from the copy is the
  real count. A box in the *notch* of a concave boundary is `outside`, because
  it holds none of the copy's rows; and the box a copy was read FOR is
  `inside`, edges included (that one needed an epsilon — a corner exactly on
  the ring is not inside a polygon by a ray cast, and without it a panel told
  readers to refresh what they had just refreshed).
- **The first fill is sized to the table.** Under the row rail it is taken
  whole, and then every view is free; over it the copy is taken for the
  current **view** instead, because copying the first slice of a
  58-million-row table spends both rails on an arbitrary sample, where the
  same read bounded by a box prunes files and row groups and comes back a
  subset. A table that states no `rowCount` is assumed big.
- **Pruning is a property of a bounded read.** A copy of a whole table reads
  every file, by design. Measured: sandy-parcels bounded to one view reads
  **8 of 48 row groups**, in the table's own CRS (US survey feet).
- **`setConditions`/`setSort` are local and synchronous and throw
  `COPY_INVALID` on a layer with no copy** — a filter a reader sets and cannot
  see the effect of is the failure this model exists to prevent.
- A **snapshot change is a refetch, never a local recompute**, and it drops
  the old rows rather than mixing them: another snapshot is another table.
- **There is no second evaluator.** `queryCopy` compiles conditions with
  `compileConditions` and runs `evaluateWhere` — the predicate `prune.js`
  pushes down. A filter naming a column the copy does not hold **matches
  nothing** and says so in `missingColumns`.
- `state.result` still carries the underlying read's facts on the copy path
  (files pruned, row groups narrowed, `reprojectedFrom`, `unusableFields`): a
  copy is still a read, and those are not re-derivable from the rows.
- The engine and the copy source are **lazily loaded**, through
  `setCopyEngineModules(core)` and the existing `setIcebergModules()`. A page
  with a copy layer needs `@cngeo/extract-core` in its import map, or that
  call; it fails when such a layer is added, not at page load.

---

## The manifest contract

`indexUrl` points at ~10 KB of JSON that describes the whole gazetteer. You can
read it directly; `geocoder-core` does nothing you cannot.

```js
const manifest = await fetch(indexUrl).then((r) => r.json());
manifest.spec;             // 'cnmw-index/1.0'  <- anything else is refused
manifest.source;           // 'geoboundaries-cgaz'
manifest.catalog_version;  // 'geoboundaries-cgaz-2026-11-12'
manifest.rows;             // 52398
manifest.levels;           // [0, 1, 2]
manifest.attribution;      // [{ text, license, url, share_alike }]  <- snake_case
```

| field | required | notes |
|---|---|---|
| `spec` | yes | `'cnmw-index/1.0'`. A mismatch throws `INDEX_SCHEMA_MISMATCH`. |
| `source`, `index_version`, `catalog_version`, `rows`, `levels` | yes | `source` also defaults the index's per-row `source` when the column is absent. |
| `index.url`, `.size`, `.row_groups` | yes | `size` drives the `auto` full-vs-range choice (`<= 5 MiB` → full). |
| `index.feature_id_column` | no | Defaults `'feature_id'`. geoBoundaries publishes `'shape_id'`. |
| `index.footer_metadata_bytes` | no | **The thrift footer alone — this is what a hyparquet client should ask for.** |
| `index.footer_bytes` | no | Footer **+ page index**. Larger; hyparquet never reads page-index bodies, so asking for this over-fetches. Used only as a fallback. |
| `prominent_index` | no | A small eager-loaded strict row subset, same schema and sort. Enables two-wave search. Absence is a complete no-op. |
| `index.planning_index`, `prominent_index.planning_index` | no | `{ url, spec }`, `spec` any `'cng-pqidx/1.x'` — a small published index of that file's own footer (`cng-pqidx/1.0`, [`spec-draft/parquet-sidecar.md`](spec-draft/parquet-sidecar.md)). `openRangeIndex` plans the row-group layout from it instead of a HEAD + footer GET. **Never changes which rows a query returns** — any failure to fetch, parse, or cover the columns/statistics this package needs, and any sidecar whose `file.href` names a different file, falls back to the footer and reports `PLANNING_INDEX_FAILED` (`reason`: `'fetch-failed'`/`'spec'`/`'invalid'`/`'coverage'`/`'statistics'`; a declaration refused at *discovery*, for an unrecognised or absent `cng:index_spec`, reports `reason: 'spec'` too, rather than nothing at all); a plan that later turns out to describe a republished file is caught mid-read and triggers one footer re-plan (`PLANNING_INDEX_STALE`), not a wrong answer. `geocoder.info.planningSource` (`'sidecar'`\|`'footer'`\|absent on the full-load path) says which one won. Measured against the three live catalogs this mirrors: 2.1–4.3× smaller than the footer it replaces (not the 10× a sidecar would need to also shrink request depth), for an **8.4–33.7% cut in cold bytes per range-path query** with zero change to results. Absence is a complete no-op. |
| `vocabulary` | no | `{ url }` to a `cng-gazvocab/1.0` sidecar: the index's distinct first `name_norm` tokens, each with the row-group span it occupies. Fetched lazily — once per `Geocoder`, only on the first query the fuzzy fallback cannot answer from memory — and used **only on a catalog with no `prominent_index`**: where one exists, its resident scan always gets first refusal. A fetch or parse failure is `VOCABULARY_FAILED`, emitted once, after which typo correction is simply unavailable for that session; every exact query is unaffected. Measured per-catalog, not universally: on Bexar-shaped address catalogs it resolves typos a resident prominent scan misses (14/18 vs. 9/18 non-address typos) at about 1/5 the session-amortized bytes (0.24 MiB lazy vs. 1.28 MiB eager); on St. Louis it loses to an already-near-perfect prominent baseline (14/16 vs. 16/16); on a global, multilingual index (Overture) the vocabulary itself is 60 MiB — 30× over a sane budget — so it does not ship there regardless. Absence is a complete no-op. |
| `boundaries[].level`, `.geometry_column`, `.full.url` | yes | |
| `boundaries[].display.url` | no | The pre-simplified variant. A level without one falls back to `'full'` for every resolution mode. |
| `boundaries[].feature_id_column` | no | The boundary file's join column. **`null` is legal** — CGAZ ADM0 has no `shapeID` column at all. |
| `boundaries[].index_key_column` | no | Which *index* column is the join key. `'country'` for CGAZ ADM0, matched against `country_column`. |
| `boundaries[].country_column` | no | e.g. `'shapeGroup'`. Narrows candidate row groups. |
| `boundaries[].row_group_rows` | no | Required for the `geometry_ref` fast path: the ref's `row_group` is checked against `floor(row / row_group_rows)`. |
| `stats_truncated`, `dropped_unnamed` | no | Honesty fields. geoBoundaries drops 37 unnamed ADM2 rows and says so. |

Index columns — required: `name`, `name_norm`, `level`, `country`,
`feature_id` (renamable), `source` (defaultable), `bbox`. Read when present:
`parent_name`, `parent_id`, `country_name`, `area_km2`, `geometry_ref`,
`name_lang`, `alt_of`, `class`, `population`, and — for addresses (Recipe 1b)
— `addr_low`, `addr_high`, `addr_parity` when the catalog declares them under
`gazetteer:range_encoding.columns`. A missing required column throws
`INDEX_SCHEMA_MISMATCH` naming it. No silent coercion.

### A STAC Collection instead of a manifest

`indexUrl` also takes a STAC Collection declaring the
[`gazetteer` extension](https://github.com/cholmes/stac-gazetteer) —
`loadManifest` sniffs `stac_extensions[]` for a `/gazetteer/` URI and maps it
onto the shape above, so nothing downstream knows the difference. The mapping:

| Collection | manifest |
|---|---|
| the asset with `roles: ['gazetteer-index']` | `index.url`/`.size`/`.row_groups`/… |
| the same asset also tagged `prominent` | `prominent_index` |
| `gazetteer:levels` | `levels` |
| assets with `roles: ['gazetteer-boundaries']`, grouped by `gazetteer:level` | `boundaries[]` |
| `license` + `providers[]` + `sci:citation` | `attribution[]` |
| an asset with `roles: ['index']`, bound by `cng:indexes` to the gazetteer-index (or prominent-index) asset's own key, declaring `cng:index_spec: 'cng-pqidx/1.x'` | `index.planning_index` / `prominent_index.planning_index` |
| an asset with `roles: ['gazetteer-vocabulary']` | `vocabulary` |

Five more are read when present, all **proposed** for that extension's v1.1.0
and declared by nothing yet (Recipe 1b): `gazetteer:range_encoding`,
`gazetteer:aliases` (inline, `{ href }`, or an asset with role
`gazetteer-aliases`), `gazetteer:postal_pattern`, `gazetteer:classes`,
`gazetteer:labels`. **A Collection that declares `gazetteer:range_encoding`
switches `addresses: 'auto'` on by itself** — that declaration is the
publisher stating its rows encode address ranges, which is the one fact a
client cannot discover without reading data.

Two live Collections, neither of which declares any of the five:

```
STL  https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json
     786,159 rows, levels 0-3, addresses + streets + POIs, 35.7 MB (range path), no boundary assets
BEX  https://data.source.coop/isaaccorley/210maps/boundaries/bexar-gazetteer/collection.json
     997,118 rows, levels 1-3, one row per address (no parcel ranges), 26.5 MB (range path)
```

**The sort guarantee:** rows ascend by `name_norm` compared **byte-wise on its
UTF-8 encoding** — not locale collation — so a JavaScript `a < b` agrees with
the file. `normalizeName` from `@cngeo/spec` is the function that produces it:
NFD → strip `\p{M}` → lowercase → keep only `[\p{L}\p{N} '-]` → collapse
whitespace → trim. Override `GeocoderOptions.normalize` and you break the
binary search unless you also rebuilt the index.

Full contract: [design doc §6](docs/design/widgets-architecture.md#6-index-file-interface).

---

## Pitfalls

Ordered by how badly they bite. The first three cause **silently wrong
answers**; the rest cause hangs, crashes or slowness.

### 1. hyparquet needs `geoparquet: false` AND `utf8: false` for raw WKB

Two flags, both required, in two different places. Getting one right is worse
than getting both wrong, because it fails silently.

```js
// geoparquet:false goes on the METADATA call (it lives on the schema).
const metadata = await hyparquet.parquetMetadataAsync(file, {
  initialFetchSize: 65_536,
  geoparquet: false,
});
// utf8:false goes on EVERY READ call.
const [row] = await hyparquet.parquetReadObjects({
  file, metadata, columns: ['geometry'], rowStart: 0, rowEnd: 1,
  utf8: false, compressors,
});
row.geometry instanceof Uint8Array;   // true
row.geometry[0];                      // 1 -- the little-endian WKB marker
```

Without `geoparquet: false`: hyparquet replaces the WKB with its own decoded
GeoJSON object. Without `utf8: false`: the untyped BYTE_ARRAY column falls back
to hyparquet's `utf8: true` default and the binary is **mangled into a JS
string**, one UTF-16 unit per byte. A real string column is unaffected by
`utf8: false`, so always pass it.

Also: **`parquetMetadataAsync(file, 65536)` silently ignores the number.** The
second argument is always an options object; destructuring off a `Number`
yields `undefined` for everything and you quietly get the defaults. This
dormant-bug shape existed in two packages here.

And separately again: a GeoParquet **2.0** file (native Parquet `GEOMETRY`
logical type — FIRMS, s2-stac-geoparquet) is auto-decoded *unconditionally*,
independent of the `geoparquet` flag, which only ever governed the older
sidecar-metadata convention. Use `decodeWkbGeometry` from
`@cngeo/extract-core`, which normalizes bytes-or-object.

### 2. `area.filterGeometry` can be `null`

It is a real state, not an error: the filter geometry could not be produced
within the 5% `areaDeltaMaxRatio`. Filtering falls back to `bboxes` alone and
`estimate()` raises `degraded-to-bbox`. If you dereference
`area.filterGeometry.coordinates`, you crash on exactly the big countries users
search for first.

### 3. Attribution casing: normalized now, but normalize yours too

The manifest declares `share_alike` (snake_case); the documented
`AreaAttribution` shape names it `shareAlike`. `geocoder-core` now
normalizes on ingestion and keeps the raw key alongside it, so an `Area`
carries **both**, in agreement — reading either is correct, and
`a.shareAlike ?? a.share_alike` still works. Worth knowing because the
hazard it replaced was silent: before the normalization, checking only
`shareAlike` reported *no* share-alike obligation on ODbL (Overture)
data. If you ingest a manifest yourself, normalize it the same way.

### 4. A ceiling breach rejects — catch it, don't mistake it for a failure

Covered in recipe 4. `handle.result` rejects with `CeilingExceededError`
(`code: 'CEILING_EXCEEDED'`, the estimate on `err.context.estimate`), and
`handle.acceptCeiling()` returns the **continued** run's promise, because
the one you were awaiting has already settled. A promise captured before
the breach stays rejected; re-read `handle.result` after accepting.
*(Until 2026-11-12 this entry said the opposite — `result` never settled at
all, which hung any caller that awaited it. If you are working from an
older copy of this file, that is the change.)*

### 5. Parquet `INT64` columns decode as `BigInt`

hyparquet decodes `INT64` as `BigInt`, and one `BigInt` anywhere in an
object graph makes `JSON.stringify` **throw** `TypeError: Do not know how to
serialize a BigInt`. `SearchResult` is coerced at its boundary, so
`geometryRef.row` and `population` are plain numbers and a result
serializes. **If you decode index or dataset rows yourself, coerce
`number|bigint` rather than testing for `number`** — that exact mistake
dropped the Who's On First `population` column on every row and silently
disabled a whole ranking component until it was measured.

```js
const n = typeof v === 'bigint' ? Number(v) : v;   // then range-check it
```

### 6. `bbox` can have `west > east`

Anything doing `east - west` on `Area.bbox` is wrong for Fiji and Russia.
Use `bboxes`.

### 7. Synchronous simplification is O(m²)

`@cngeo/spec`'s `simplifyToVertexCeiling` measured 38 ms at 1,000 vertices,
921 ms at 5,000, 3,852 ms at 10,000 — and a little over the ceiling is not
cheap, because one binary-search trial always strips the ring to nothing.
Canada's ADM0 ring is ~195,000 points and hung a browser for ~24 s before the
guard existed. Pass `maxSyncInputVertices: MAX_SYNC_SIMPLIFY_VERTICES` (1500)
and accept a bbox degradation, or use `simplifyToVertexCeilingAsync`.
`geocoder-core`'s `select()` already does the former, plus a background upgrade.

### 8. Range reads need `cache: 'no-store'`

Which these packages do internally. Chrome serializes concurrent reads of one
URL behind its cache lock: 2.1 s → 0.4 s for the same eight reads, measured. If
you write your own reader, pass it.

### 9. Reads are parallel (12 by default); still plan for request count

`maxConcurrentRequests` defaults to **12**: row groups are fetched in
parallel, and `onBatch` still delivers them in row-group order, so output
order is unchanged. Request *depth* is still the latency on this path, so
`est.requests` is still the number to show a user and to budget against.
Lower the option for a file with very large row groups: peak memory is one
decoded row group per concurrent read.

**`est.requests` used to be one per selected row group, and that was about
4x too low.** A projected read is several column chunks and they are not
adjacent: hyparquet merges gaps up to 8 KiB, which leaves about four range
requests per row group on the s2 item table (measured live: **87 requests**
for 21 selected row groups, where the old model said 22). It now counts the
runs, from the chunk offsets the footer or the published index already
carries, and a unit test holds the number to what a real read issues.

**You can trade bytes for requests, and by default nothing does.**
`coalesce: true` (on `estimate`, `download`, `queryRows` and
`new ImagerySearch`) merges a read's column-chunk ranges that sit within
64 KiB of each other, inside four bounds — an absolute gap cap, an absolute
waste cap, an adaptive waste *ratio* against the bytes the run wants, and a
span cap that keeps peak memory near one row group per concurrent read. On
recipe 7's s2 imagery search -- nine columns, whose chunks sit tens of KB
apart -- it does what it says: **87 range requests become 47**
(84 → 44 on the index path) for **+2.1 MB, +26% of the row bytes**, with
the same 18 scenes. What it does *not* buy is time, at 12 concurrent reads:
5 paired runs of 5 were **slower** with it (index path 5.7–6.6 s off,
6.2–7.4 s on), because at that parallelism the extra bytes cost more than
the saved requests. At 4 concurrent reads the same query is marginally
faster with it. So it is off unless asked for; turn it on where the request
count is what binds (a browser capped at 6 connections per host, a host
charged per request, a low-concurrency read), and measure. `coalesce:
false` and `{ gapBytes: 0 }` are the same as not asking.
`est.coalesce.wasteBytes` is what it will read and throw away;
`est.readBytes` deliberately does **not** move (it is the column-chunk
bytes, exact, and the ceiling gates on it). FIRMS detections, measured the
same way, goes from 10 requests to 7 for +0.05 MB, and recipe 3c's
four-column footprint estimate does not change at all (86 requests either
way, `wasteBytes: 0`) — on a narrow projection the waste ratio declines
every candidate merge, which is the bound working, not a no-op.

"Still delivers in row-group order" is the *default*, not the only mode.
`queryRows`'s (and so `ImagerySearch.search()`'s) internal engine call can
pass `deliveryOrder: 'completion'`: `onBatch`/`onRows` then fires the
moment each row group's OWN read finishes, instead of waiting for every
earlier one to arrive first — which is what let a slow first row group of
a Sentinel-2 search hold up every scene behind it, even ones already read.
`download()` and every format writer keep the default (`'file'`): a file's
row order has to be stable, and `filter.limit` with `'completion'` is
honoured by *completion* order, not file order (a deliberate difference,
fine for a search's `scanLimit`, wrong for a download's page of rows).

### 10. `includeBbox: true` is a no-op without a covering — but `{ kind: 'none' }` no longer means "full scan"

The covering *columns* come from `table.bbox`. On `{ kind: 'none' }` there is
nothing to include. (The `geoparquet` *writer* always computes its own from the
geometry when `writeCovering` is on — that is a different thing.)

**Pruning is now separate from that.** A GeoParquet 2.0 file (native Parquet
`GEOMETRY` logical type) carries a per-row-group bbox in the footer as
`GeospatialStatistics`, with no covering column anywhere. `estimate()` falls
back to those automatically, and the `row-group-bbox` stage then reports
`basis: 'native geometry statistics'` and no `no-covering` warning. Measured
live on 2026-11-17, against a Kenya bbox:

| dataset | row groups before | after |
|---|---|---|
| s2-stac-geoparquet (2025) | 825 | **27** |
| FIRMS detections (2025) | 582 | **6** |
| fieldmaps subnational ADM2 | 68 | **5** |

The fallback also fires when a declared covering turns out to be *unusable* —
which is not hypothetical: a STAC-GeoParquet `bbox` column is a LIST
(`[xmin, ymin, xmax, ymax]`), not a struct, so a `struct` covering inferred
from its name read `bbox.xmin` and got nothing. Two things changed in 0.4:
the inference now requires a *plain* struct, so a LIST named `bbox` infers
`{ kind: 'none' }` in the first place; and a **declared** covering that no
selected file can be read from is downgraded to `{ kind: 'none' }` at plan
time when there are no native statistics to fall back to — the stage then
reports `no covering — full scan`, `no-covering` fires, and the row-level
test reads the geometry. That last part is a correctness fix, not
cosmetics: a row whose bbox is *unknowable* was being treated as a row
outside the area, which returned **zero rows** for a `dropGeometry` or
`mode: 'bbox'` request against such a file.

There is still no per-ROW bbox in a native-stats file, so a row-level test
decodes geometry exactly as `{ kind: 'none' }` does.

### 11. Raw passthrough (recipe 3e) is complete and unfiltered, and its `rows` can be `null`

Moved above pitfalls 12/13 (whole-branch review, final fix wave): this list
is explicitly "ordered by how badly they bite", and silently-unfiltered
output bites harder than an unimplemented `clip` mode or an inert
version-skew check — the gap this pitfall describes was a CRITICAL finding
in review, reachable in two clicks through the demo's "Max rows" input.

`output.format: 'parquet-raw'` applies `where`, `columns`, `filter.limit`,
and row-level spatial filtering to **nothing** — only whole-file pruning
runs (partition/time/bbox against a file's own declared metadata), because
nothing is ever decoded. Row-level spatial filtering is dropped whenever
**any `Area` is passed at all**, regardless of `filter.spatial.mode` —
`'bbox'` filters rows by their own bbox on the decoded path just as
`'intersects'`/`'clip'` do, and an omitted `spatial` block defaults to
`'intersects'` downstream, so there is no mode that makes row-level
filtering a no-op once an area exists. `est.warnings`'
`raw-passthrough-unfiltered` names which of `where`/`columns`/
`spatial-row-level`/`limit` your filter asked for and got silently skipped;
read it, or a user gets every row of a file bigger than the request implied,
with no explanation why. `DownloadResult.truncated` stays `false` on this
path regardless — the warning is disclosure, not a change to that field.

`est.rows` is `null`, not a `Bounded`, whenever any selected file has no
declared `rowCount` — most STAC-sourced datasets, always. This is honesty,
not a bug: a modeled guess has no place on the one path whose entire point
is exactness. Don't call `.max`/`.estimate` on it unconditionally the way you
would on every other recipe's `est.rows`.

An unknown file **size** is handled differently and does NOT block the
download: the ceiling's `outputBytes`/`readBytes` checks compare against the
sum of KNOWN sizes only, while the `Bounded` reported back still carries
`max: Infinity` and `exact: false` so nothing mistakes that partial sum for
a real bound. `files` (the file count) is the one ceiling dimension an
unknown size can never evade — it is always known. This is a deliberate
choice ("warn distinctly, always proceed", not "warn, then require explicit
acceptance"): the common case — every STAC-sourced file — publishes no size
at all, and refusing by default there would make the feature unusable for
exactly the datasets it targets.

One consequence of "warn distinctly, always proceed" worth stating plainly:
in a browser with no File System Access API (Firefox, Safari as of this
writing), `autoSink` falls back to `blobSink`, which caps **any** download
at 256 MiB and refuses above it with `SINK_QUOTA_EXCEEDED`. On the raw path
that cap cannot be predicted up front whenever part sizes are unpublished
(the STAC-sourced case above) — the run starts, streams, and only then dies
at 256 MiB, because there was nothing to evaluate the ceiling against
before the first byte moved. This is the accepted trade-off of proceeding
on an unknown size, not a bug to work around; `SINK_QUOTA_EXCEEDED` already
names the lever (a filesystem-backed sink has no such cap).

The public `estimate()` (from `@cngeo/extract-core`'s `index.js`) routes
`output.format === 'parquet-raw'` to `planRaw`/`rawEstimate` — both
exported — and reads **no parquet footers at all**, which is the point of
the path. `estimate` imported directly from `extract-core/src/estimate.js`
(as that module's own unit tests do) does **not** route; only the package's
public entry point does, so always import `estimate` from
`@cngeo/extract-core` itself, never a deeper path.

`suggestedFormats` (on a `CEILING_EXCEEDED` error's context, recipe 4) never
names `parquet-raw`: it works by running each registered format's
synchronous `estimateBytes` and comparing against that format's own
ceiling, and `parquet-raw` has no `estimateBytes` — its size comes from part
metadata, not a schema+rows model. So a gpkg ceiling breach can suggest
`geojson`/`geoparquet` but will never suggest the raw path, even when raw
would be the best answer ("gpkg won't fit, but raw streams to disk
unbounded"). Discovery doesn't depend on the suggestion list: offer
`parquet-raw` directly in your own format picker, the way the demo does.

Also worth knowing: `raw-no-pruning`'s `basis` field can go silent on a
**mixed** dataset — some selected parts declare a `bbox`/`interval` and
genuinely match, others declare neither and pass trivially — because the
check is `selected.every(...)`. Neither branch fires in that case, so a
user sees no pruning warning at all on a selection that partly "matched"
only by having nothing to check against. Not a correctness bug (the
`basis` string, when present, is never wrong) — just a gap this single
string can't yet express.

### 12. `clip` is not implemented

`spatial.mode: 'clip'` fails with `FILTER_REQUIRES_ENGINE` before any fetch.
Use `'intersects'`. Same for `whereSql` (needs `'sql'`) and an `Area` with
`combine: 'dissolve'` (needs `'dissolve'`).

### 13. Version-skew checking is currently inert

The live catalogs publish no `cng:catalog_version` footer key, so
`onVersionSkew: 'error'` neither errors nor warns. Identity is still safe —
resolution always re-locates rows by key, never by a cached offset — but do not
rely on the check catching a rebuilt catalog.

### 14. An Iceberg snapshot id does not survive `JSON.parse`

Iceberg writes a 64-bit snapshot id as a bare JSON number.
`JSON.parse('{"current-snapshot-id":7026158470797148354}')` gives
`7026158470797148000` — and time travel then asks for a snapshot the table
does not have. `@cngeo/stac` never parses table metadata with `JSON.parse`:
`openIcebergTable` goes through icebird's own `parseIcebergJson`, which keeps
such a literal as a `BigInt`, and `openIcebergTableWith` takes the metadata
**text** for the same reason. Every id this API hands you or takes from you
is a decimal **string**. If you read a `metadata.json` yourself, do the same
— the failure is silent and looks like a missing snapshot.

### 15. A row limit is not a byte limit: one row group can be 15 MB

`features({ limit: 200 })` asks hyparquet for the first 200 rows, which
bounds the row groups it plans — but the smallest thing a Parquet reader can
fetch is one row group. The polygon fixtures are written as a SINGLE row
group of up to 14.7 MB, so 200 features of `geometry_default_crs` cost
15.3 MB (measured, 2026-12-03). That is the writer's doing and there is
nothing the reader can do about it. For point tables written in sensible
groups the limit does what you would hope: 200 features of
`snapshots_basic` cost 149 KB, and 500 of `hilbert_unsorted` cost 58 KB of
one file out of eight.

**A bbox is pruned at three levels, and you want all three.** Measured on
the local Iceberg testbed (DuckDB-written, format-version 3), reading 1,000
features for a bbox, before and after row-group narrowing was added:

| table | rows | files | bbox read before | after |
|---|---|---|---|---|
| firms-detections-2025 | 58,352,900 | 18 | 17.8 MB, 2.2 M rows scanned | **1.3 MB, 18 k** |
| census-blocks-ca | 519,723 | 10 | 14.8 MB | **2.3 MB** |
| geoboundaries-adm2 | 49,349 | 4 | 95.5 MB | **10.9 MB** |
| osm-airfield-features | 527,293 | 3 | 53.4 MB | **4.9 MB** |

A read with no bbox at all is cheaper still (the first rows of the first
file: 0.8 MB for FIRMS), and useless for a map that is looking somewhere in
particular. The three levels, in order, each with its count in
`counts`:

1. **files**, from the manifests' own geometry bounds — zero data requests
   (`filesPruned`; 16 of 18 FIRMS files for a Bay Area box);
2. **row groups**, from each surviving file's footer: native Parquet
   `GeospatialStatistics`, one bbox per group, which is a contiguous run of
   rows and therefore a row range (`rowGroupsRead` of `rowGroupsTotal`; 5 of
   91). One extra read per file buys this. It applies to a snapshot with
   **delete files** too: `readDataFile`'s `fileRowStart`/`fileRowEnd` are
   PHYSICAL positions in one file and a deletion vector addresses rows by the
   same physical position, so a range selects the same rows either way. (It is
   `icebergRead`'s table-wide `rowStart`/`rowEnd` that are post-delete
   coordinates and cannot be pushed down.) Proven rather than reasoned: with
   it on, all six snapshots of the testbed's `airports-edits` still count what
   DuckDB counts, deletion vectors and all;
3. **rows**, by decoding each surviving geometry (`outsideBbox`).

A level that cannot rule something out keeps it: a file or a group with no
bounds is read, and `rowGroupsTotal: null` means no row-group narrowing was
possible at all -- by bbox or by byte budget -- not "nothing was pruned".

Two more things about what is read:

- **A `geography` column publishes no file bounds** (iceberg-go writes none),
  so a bbox can prune nothing there and every selected file is read. `files()`
  shows it: `bbox: null`.
- icebird's own query path (`icebergDataSource` + `icebergQuery`) cannot be
  told which files to open: `SELECT geometry FROM t LIMIT 10` over
  `hilbert_sorted` read all 495 KB of the table. That is why `features()`
  drives the per-file reader instead, and why `@cngeo/stac` imports four
  icebird modules rather than one.

### 16. One hyparquet on a page that does both Iceberg and GeoParquet

The icebird bundle (`packages/stac/vendor/icebird.js`) does not contain
hyparquet: it imports it (and hyparquet-compressors) from the exact jsdelivr
URLs `@cngeo/extract-core` pins, so a page that opens an Iceberg table *and*
downloads GeoParquet shares one hyparquet module instance. The bundle build
fails on a version mismatch (`tools/build-icebird-bundle.mjs`), which is what
keeps the pins in step. `setIcebirdModules()` remains for Node (no network
imports) and for a bundled host that carries its own icebird — hand one in,
and nothing is fetched here at all. (`setDeckModules`-style identity failures
cannot happen here; nothing crosses the icebird/extract-core boundary but
plain rows and plain objects.)

### 17. A dropped table folder is a tab-local layer, not a spec

A table read from dropped `File` objects has no URL, so its LayerSpec is
`{ local: true, ref }` and the open table is handed to the renderer
separately (`provideIcebergTable(ref, table)`). Save such a stack, reload,
and that layer reports `ICEBERG_READER_UNAVAILABLE` telling the user to drop
it again — which is the honest answer for a layer that only ever existed in
one tab. Everything else about it is a normal layer.

Browsers: `<input type="file" webkitdirectory multiple>` works in Chrome,
Edge, Safari and Firefox, and is the only folder path automation can drive.
A folder **drag** needs `webkitGetAsEntry()` and a recursive walk whose
`readEntries()` returns at most 100 entries per call in Chromium — call it
until it comes back empty, or files go missing with no error.
`getAsFileSystemHandle()` and `showDirectoryPicker()` are Chromium-only and
nothing here depends on them.

### 18. A row limit is no protection: the byte budget is

`features({ limit })` counts FEATURES, and the smallest thing a parquet
reader can fetch is a row group. On the Portolan testbed's
`unosat-pakistan-flood-2025` — 45 rows in 554 MB — every row group holds
**one row of 14.6 MB**, so asking for 20 features asks for about 300 MB.
Measured on 2026-12-03, before the budget existed: Node died with `Reached
heap limit` after 100 s, and a browser tab pulled **416 MB over 179 s and
then crashed**, having drawn nothing.

So every read also has `maxBytes` (`DEFAULT_BYTE_BUDGET`, 32 MiB), counted
over the COMPRESSED size of the columns the read actually fetches, from each
file's footer. The same table now draws in 11 s for 30 MB and says why it
stopped:

```
2 features is what 28 MB of this table holds — the rest was not read
  — zoom in, or raise the byte budget
```

Rules it follows, each of which was a bug first:

- the budget is for the WHOLE read, not per file (13 files × "always allow
  one group" was 80 MB against a 48 MB budget);
- the very first row group is always allowed, however big, so a table whose
  every group exceeds the budget still shows a feature rather than nothing;
- `budgetStopped` is a separate field from `truncated`, and `reason` says
  bytes rather than rows, because "the first 2 of 45 rows" reads as a bug
  until you know those two rows were 30 MB;
- an `iceberg` LayerSpec carries it as `source.maxBytes`, and
  `IcebergControl` takes `maxBytes`.

`maxBytes: Infinity` turns it off, on every path — `table.features()`, a
LayerSpec's `source.maxBytes` (`validateLayerSpec` accepts `Infinity` for
exactly this reason) and `IcebergControl({ maxBytes })`. One caveat:
`Infinity` does not survive a JSON round trip, so a spec SERIALIZED to JSON
cannot carry it — a persisted stack needs a very large finite number
instead. Turn it off at all only where a user cannot be hurt by it.

### 19. Only scalars become feature properties, and now they say so

A `map`, `struct` or `list` column cannot be a MapLibre style value and would
bloat a GeoJSON source, so it is dropped — the testbed's
`osm-airfield-features.source_tags` is a MAP and used to vanish without a
word. A read now reports those columns in **`unusableFields`**, which is a
different thing from `missingFields` (names the snapshot does not have at
all). Show both; a column that silently disappears is the kind of thing a
user discovers a week later.

Timestamps are not affected: `timestamp` and `timestamptz` arrive as ISO
strings (`"2025-03-11T05:18:00.000Z"`), and an `int64` is a plain number
unless the column holds one past the safe range, in which case the whole
column becomes strings (pitfall 5).

### Pitfalls of the map widgets

Same ordering: the first three give a wrong answer with no error.

**W1. An option a search does not know is ignored.** `CatalogIndex.search({
within: 'unosat' })` returns every catalog's results; the option is
`catalog`. Nothing validates the query object, so check a name against
recipe 8 rather than trusting that no error means it was applied.

**W2. A chunk descriptor that claims more than its file holds shows false
zeros.** The timeline hatches what is *not loaded*; a day a loaded chunk
claims and has nothing for is drawn as a real zero. `chunksFromTemplate`'s
`end` defaults to today, which is right only for a file rebuilt today. Ask
the file (`describePmtilesChunk`) when in doubt, and do not assume a
catalog's item dates are current either.

**W3. `kinds` is empty on an index with no `render` column** — the live
registry — so a `kinds` filter there matches nothing rather than failing.
Check `index.hasRender` before offering one.

**W4. One deck.gl on the page.** COGs and the timeline draw through a
deck.gl bundle that `@cngeo/maplibre` loads itself, and deck.gl-raster needs
exactly one copy of `@deck.gl/core`. A host that already bundles deck.gl
hands its own in with `setDeckModules()` *before* the first such layer;
adding deck.gl to the page by another route beside the bundle is the thing
not to do.

**W5. A timeline needs `@cngeo/timeline` in the import map**, and its
absence shows when the layer is added, as a failed layer — not at page
load, and not on a page with no timeline.

**W6. A hidden timeline still loads.** Hiding stops the painting, not the
fetching: the track is about what is in view, drawn or not. Remove the
layer to stop the requests.

**W7. `add()` can reject and still leave a layer in the list**
(`LAYER_LOAD_FAILED`, `status: 'error'`), so the panel can show what failed
and why. There is no retry: `manager.remove(id)`, then `add()` again — which
is safe at any point, including while the first `add()` is still in flight:
the abandoned add resolves as removed, releases its own map ids and any
session it had opened, and a renderer with a request in flight is told to
abort it. Render from `manager.list()`, not from which promises resolved.

**W8. A panel's Add button is `aria-disabled`, not `disabled`, while a scene
or collection is being added or is added, so it keeps focus.** Playwright's
`click()` refuses an aria-disabled element, so a test that means to check
the refusal must dispatch the click (`el.click()`). The first panel of a
kind on a map keeps the documented source/layer ids; a second one derives
its own with a numeric suffix.

**W9. A COG that reports `ready` with every tile loaded can still be
black.** deck.gl-raster draws a file by what its TIFF tags say, and a uint16
band becomes an `r16unorm` texture — the shader reads DN / 65535, so a scene
whose digital numbers top out near 1,200 is at 2% brightness. Nothing fails:
no error, no missing tile. The `cog` renderer therefore gives any file wider
than 8 bits a display range — `spec.source.rescale` when the publisher
declares one, otherwise the 2nd–98th percentile of one tile of the file's
smallest overview — and writes what it used onto the layer (`entry.note`).
When you add a `cog` layer of your own from a 16-bit file, put the range in
`source.rescale` if you know it; and if an image looks black, read the note
before suspecting the data.

**W10. A tiles service's answer for one file says nothing about the next.**
`preferServerTiles` asks per href, because a Portolan tiles service keys
collection-level assets, collection item mirrors and zarr only. The scene
hrefs an imagery search returns are not in its index — checked against
tiles.portolan-sdi.org on 2026-12-15: NAIP's national overview is served,
and none of nine sampled scene COGs across NAIP, Sentinel-2 and
OpenAerialMap are. Never make "the service has this collection" mean "the
service has this file": `moved` and `kept` are the per-file answer.

---

## Error handling

```js
import { isCngError } from '@cngeo/spec';   // or from @cngeo/extract-core

try {
  await handle.result;
} catch (err) {
  if (!isCngError(err)) throw err;
  switch (err.code) {
    case 'CEILING_EXCEEDED': /* show the estimate + a "download anyway" */ break;
    case 'CANCELLED':        /* never surface this */ break;
    case 'FORMAT_UNAVAILABLE': /* name the plugin needed */ break;
    default:
      if (err.retryable) retry();
      else report(err.code, err.message, err.context);
  }
}
```

**The `code` is the API. Messages are for humans and may be reworded; codes may
not.** `retryable` is `true` by default for `INDEX_FETCH_FAILED`,
`DATASET_UNRESOLVED`, `SINK_PERMISSION_DENIED`, `NETWORK`,
`FORMAT_LOAD_FAILED`, `DECK_LOAD_FAILED`, `LAYER_LOAD_FAILED`,
`FORMAT_WORKER_TIMEOUT`, `ICEBERG_READ_FAILED` and `ICEBERG_FETCH_FAILED`.
The Iceberg codes that describe the TABLE rather than the network --
`ICEBERG_INVALID_URL`, `ICEBERG_NOT_A_TABLE`, `ICEBERG_METADATA_NOT_FOUND`,
`ICEBERG_NO_GEOMETRY`, `ICEBERG_CRS_UNSUPPORTED`, `ICEBERG_LOCAL_PATHS`,
`ICEBERG_READER_UNAVAILABLE` -- are not: the same table fails the same way. A failed lazy
load of pmtiles, the layer panel or hyparquet is `NETWORK` (retryable, and
not remembered: the next call tries again); the deck.gl bundle is
`DECK_LOAD_FAILED`. One `DATASET_UNRESOLVED` sub-case opts out:
`context.reason: 'schema'` (a read of a column the file does not have)
carries `retryable: false` and `context.column`, and the engine does not
retry it. Full tables:
[extract-core](packages/extract-core/README.md#error-codes),
[upload-core](packages/upload-core/README.md#error-codes),
[spec](packages/spec/README.md#errors).

Codes reserved in the taxonomy but **not raised by this build**:
`DATASET_NO_GEOMETRY_COLUMN`,
`FILTER_UNKNOWN_COLUMN`, `CORS`, `HTTP_STATUS`, `AREA_ANTIMERIDIAN_CLIP`. Match
on them anyway; they will not change meaning.

---

## Verifying your work

```bash
npm test                              # 1,400+ unit tests. Offline, but for two integration tests
                                      # (extract-core, format-gpkg) that read source.coop and
                                      # fail when that host does: re-run before believing them.
npm run check:deck                    # the committed deck.gl bundle equals a fresh build
npm run check:icebird                 # the committed icebird bundle equals a fresh build
npm run check:types                   # every JSDoc `import('...').Type` resolves. Reports ONLY
                                      # TS2307/TS2694/TS2305 -- a reference to a type that does
                                      # not exist. The ~470 other errors tsc finds in plain JS
                                      # are out of scope and do not fail it. `-- --all` to see
                                      # the raw output. This is the ONLY typecheck; there is no
                                      # TypeScript build step and types are JSDoc typedefs.
node docs/verify-snippets.mjs         # every snippet in every doc, against live data
node docs/verify-snippets.mjs agents  # just this file's recipes 1, 1b and 2-5
node docs/verify-snippets.mjs widgets # recipes 6-9, the widgets' headless halves
node docs/verify-snippets.mjs iceberg # recipe 10, against the live Iceberg v3 fixtures
node docs/verify-snippets.mjs copy    # the working copy, against the same live fixtures

python3 serve.py 8000 &               # real Range support; -m http.server will not do
node examples/geocoder-simple/verify.mjs 8000
node examples/address-search/verify.mjs 8000   # recipe 1b, in a browser
node examples/download-demo/verify.mjs 8000
node examples/layers-demo/verify.mjs 8000        # recipe 6
node examples/imagery-search/verify.mjs 8000     # recipe 7: Sentinel-2, NAIP and OpenAerialMap (add `naip` for one)
node examples/imagery-search/verify.mjs 8000 pqidx   # the same query planned from a published footer index,
                                      # served locally against the live 6.31 GB file. Generate the index first:
                                      #   node tools/make-parquet-index.mjs \
                                      #     https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2025/items.parquet \
                                      #     --columns id,datetime,bbox,geometry,eo:cloud_cover,thumbnail_url,links,platform,constellation \
                                      #     --stats datetime,eo:cloud_cover --out 'examples/imagery-search/.pqidx/year=2025.items.pqidx.json'
                                      # (400 KB, generated, gitignored -- never committed)
node examples/catalog-search/verify.mjs 8000     # recipe 8
node examples/timeline-firms/verify.mjs 8000     # recipe 9
node examples/iceberg-viewer/verify.mjs 8000    # recipe 10 + the working copy: 55 checks, live Iceberg tables

# Starts its own server; needs no running serve.py. The File System Access
# path -- the one `npm test` cannot reach, because no Node runtime has a
# `FileSystemWritableFileStream` and no headless browser can open a save
# dialog. Drives the real `download()` into a real OPFS writable, which has
# the same swap-file commit semantics a picker handle does.
node packages/extract-core/test/browser/filesystem-sink.verify.mjs

# Same shape, same reason: `opfs-sahpool` needs a dedicated worker and a
# `FileSystemSyncAccessHandle`, which no Node runtime has. Drives the real
# `download()` for format: 'gpkg' through the real OPFS VFS and the real
# sqlite-wasm from the CDN, validates the bytes with ogrinfo + DuckDB, and
# checks that an abort leaves no OPFS directory behind. `--measure` adds
# the peak-memory table for both writers, `--large` a 1.2 GB download.
node packages/format-gpkg/test/browser/opfs-writer.verify.mjs

# Same shape, same reason: `@cngeo/format-shapefile` spools its component
# files to OPFS, which no Node runtime has. Drives the real `download()`
# for format: 'shapefile' through the real probe and the real OPFS spool,
# reads the committed archive back with ogrinfo, and checks that neither a
# finished run nor a cancelled one leaves a spool behind. `--rows N` sizes
# the big run.
node packages/format-shapefile/test/browser/opfs-spool.verify.mjs

# Address matching, measured rather than asserted: ~1,550 cases generated
# live from the St. Louis gazetteer (exact addresses, the perturbations a
# person actually types, house numbers inside published parcel ranges, a
# second publisher's formatting, and 100 hand-written colloquial queries),
# scored per category with a 90% blended acceptance bar as the exit code.
# Minutes, tens of MB of row groups -- which is why it is not a unit test.
# `--collection <url>` points it at another gazetteer, `--cases N` shrinks it.
node packages/geocoder-core/test/address-harness.verify.mjs

# The memory claim `capabilities.memoryFactor` makes, measured rather than
# reasoned about: one child process per spool backend, hundreds of
# megabytes of output, peak heap + arrayBuffers against it. Non-zero exit
# if the spool path's peak grows with the output. `--mb N` sizes it.
node packages/format-shapefile/test/memory.verify.mjs
```

If you add a widget to a page, copy the shape of one of the
[`examples/*/verify.mjs`](examples/) scripts: navigate, wait on a visible
status string, assert on the actual map source data
(`map.getSource('cng-area-display')._data`) rather than a screenshot, and fail
on any console error. That pattern caught every real bug in this repo's
history.
