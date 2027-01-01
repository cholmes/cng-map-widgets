# @cngeo/geocoder-core

Type a place name, get a boundary. Framework-agnostic, no DOM, no map library,
**no server** — it reads a published *cloud-native gazetteer* (a names index
parquet plus a small JSON manifest, or a STAC Collection declaring the
[`gazetteer` extension](https://github.com/cholmes/stac-gazetteer), on object
storage) directly from the browser with HTTP range requests.

This is lookup over gazetteer data, and what it can find is exactly what the
gazetteer publishes. "Contra Costa County" works against geoBoundaries.
**"2108 Blair Ave" works too, since 0.5.1** — against a gazetteer that
publishes street addresses, which the St. Louis and Bexar County instances do.
See [Addresses](#addresses).

```js
const geocoder = new Geocoder({ indexUrl: 'https://…/names/index.json' });
const results = await geocoder.search('contra costa');   // ranked, ~1 ms warm
const area = await geocoder.select(results[0]);          // -> an Area
```

The `Area` it returns is the same object `@cngeo/upload-core` produces and
`@cngeo/extract-core` consumes. That is the whole point.

- **Status:** experimental; on npm. See the [root README](../../README.md).
- **Normative design:** [`docs/design/widgets-architecture.md`](../../docs/design/widgets-architecture.md) §3.2 (API), §6 (index file interface).
- **UI:** this package has none. Use [`@cngeo/maplibre`](../maplibre/README.md) or [`@cngeo/openlayers`](../openlayers/README.md).
- **License:** MIT (code). **The data has its own license** — the manifest tells you which, and `Area.provenance.attribution` carries what you must display.

---

## Install / import

In a page with no build step, point an import map at the source:

```html
<script type="importmap">
{
  "imports": {
    "@cngeo/spec": "/packages/spec/src/index.js",
    "@cngeo/geocoder-core": "/packages/geocoder-core/src/index.js"
  }
}
</script>
<script type="module">
  import { Geocoder } from '@cngeo/geocoder-core';
</script>
```

`hyparquet` is **not** in that map: this package `import()`s it itself from a
pinned, exact CDN URL (`src/cdn.js`). In Node or inside a bundler that already
has hyparquet, hand yours in instead — see
[Node and bundlers](#node-and-bundlers).

From npm: `npm i @cngeo/geocoder-core`, or the CDN form
(`https://cdn.jsdelivr.net/npm/@cngeo/geocoder-core@0.6.0/src/index.js`).

## Size

| | files | raw | gzip | gzip, comments stripped | design-doc budget (§4.5) |
|---|---|---|---|---|---|
| `@cngeo/geocoder-core` src | 8 | 105.4 KiB | 32.5 KiB | **11.0 KiB** | ≤ 15 KB min+gz |
| `+ @cngeo/spec` | | | | 6.2 KiB | ≤ 10 KB |
| `+ hyparquet@1.33.0` | | 199.9 KiB | 46.9 KiB | — | 35 KB (measured at 1.26.0) |
| `+ hyparquet-compressors@1.1.3` | | | 69.1 KiB *(the jsdelivr `+esm` bundle, as fetched)* | — | 79 KB |

Measured with `cat src/*.js | gzip -9`; there is no minified build yet, so the
stripped column is the honest stand-in. **Measured on the wire:** the first
`load()` of the geocoder-simple page pulls **30 files / ≈324 KB from
cdn.jsdelivr.net**, 27 of them hyparquet's own modules — because hyparquet is
loaded as its unbundled `src/index.js`. If that waterfall matters, repoint
`hyparquet` at a single prebundled file with one import-map line, or inject it
(below).

---

## Quickstart

```js
import { Geocoder } from '@cngeo/geocoder-core';

const geocoder = new Geocoder({
  // The published geoBoundaries gazetteer: 52,398 named admin units,
  // ADM0/1/2, CC-BY-4.0.
  indexUrl: 'https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json',
  limit: 8,
});

// Call load() on focus of your search box, not on page load: the index is
// 3.9 MB and most page views never search.
const info = await geocoder.load();
info.source;      // 'geoboundaries-cgaz'
info.rows;        // 52398
info.levels;      // [0, 1, 2]
info.strategy;    // 'full'  -- 3.9 MB is under fullLoadMaxBytes (5 MiB)
info.attribution[0].license;   // 'CC-BY-4.0'

const results = await geocoder.search('contra costa');
results[0].name;              // 'Contra Costa'
results[0].country;           // 'USA'
results[0].level;             // 2
results[0].countryName;       // 'United States'  -- dropdown context
results[0].rank.matchClass;   // 'exact'
results[0].areaKm2;           // 1966.971

const area = await geocoder.select(results[0]);
area.geometry.type;                        // 'Polygon'
area.provenance.geometryVariant;           // 'display-simplified'
area.vertexCount.display;                  // 41
area.provenance.geocoder.boundaryUrl;      // '…/adm2/cgaz_adm2_display.parquet'
area.provenance.attribution[0].license;    // 'CC-BY-4.0'
```

Measured against the live catalog from Node, cold: manifest + 3.9 MB index in
**≈3.8 s**, warm `search()` in **≈1 ms**, `select()` in **≈0.4–2.7 s**
depending on level. In a browser the same load measured **1.9 s** with a warm
CDN and **5.3 s** genuinely cold (the extra is the hyparquet module
waterfall). The design doc's budget is 1 s cold on broadband — **that budget
is not met today**; see [Gotchas](#gotchas).

---

## API reference

Verified by [`docs/verify-snippets.mjs`](../../docs/verify-snippets.mjs)
(`node docs/verify-snippets.mjs geocoder`) against the live published catalog.

### `new Geocoder(options?)`

| option | type | default | honored? | notes |
|---|---|---|---|---|
| `indexUrl` | `string` | `DEFAULT_INDEX_URL` — the published geoBoundaries manifest | yes | The **manifest** URL (`index.json`), not the parquet. May be relative in a browser. |
| `loadStrategy` | `'full' \| 'range' \| 'auto'` | `'auto'` | yes | `auto` → `full` when `manifest.index.size <= fullLoadMaxBytes`, else `range`. |
| `fullLoadMaxBytes` | `number` | `5_242_880` | yes | |
| `limit` | `number` | `10` | yes | Default result count; overridable per call. |
| `minPrefixLength` | `number` | `1` | yes | Shorter queries return `[]` without touching the index. |
| `normalize` | `(string) => string` | `normalizeName` from `@cngeo/spec` | yes | **Must match the index builder's `name_norm`.** |
| `ranking` | `Partial<RankingOptions>` | see below | yes | Merged over the defaults. |
| `levels` | `number[]` | — | yes | Pre-filter, applied before ranking. |
| `countries` | `string[]` | — | yes | ISO-3166-1 alpha-3. |
| `diversity` | `DiversityOptions` | `{ dedupe: true, maxPerGroup: 3 }` | yes | |
| `fuzzy` | `boolean \| { minSimilarity?, minQueryLength? }` | `{ minSimilarity: 0.9, minQueryLength: 3 }` | yes | The typo fallback below. `false` disables it. |
| `geometry` | `GeometryResolverOptions` | `{ resolution: 'display' }` | yes | Defaults for `select()`. |
| `addresses` | `boolean \| 'auto' \| AddressOptions` | `'auto'` | yes | Address matching — see [Addresses](#addresses). `'auto'` is on only for a catalog declaring `gazetteer:range_encoding`; `true` opts in against one that declares nothing. |
| `groupCacheSize` | `number` | `DEFAULT_GROUP_CACHE_SIZE` (48) | yes | Size of the range-mode row-group LRU (`handle.groupCache`) — **shared** by plain search and the address ladder, not address-only despite `addresses.groupCacheSize` (kept working as an alias; this top-level field wins when both are given). Only read in `loadStrategy: 'range'`/`'auto'`-to-`'range'` mode. |
| `onVersionSkew` | `'error' \| 'warn' \| 'ignore'` | `'error'` | yes | |
| `fetch` | `typeof fetch` | `globalThis.fetch` | yes | Every request goes through this. |
| `signal` | `AbortSignal` | — | **no** | Pass a signal to `load()`/`search()`/`select()` instead. |
| `initialFetchSize` | `number` | — | **no** | Design doc §8 ("specified, not implemented"). The footer read size comes from the manifest's `footer_metadata_bytes`, which is exact per file; this option is ignored. |
| `indexUrl` as an **array** | `string[]` | — | **partly** | Multi-source search is design doc §8. A **one-element** array works (equivalent to the string). Two or more throw `INDEX_MULTI_SOURCE_UNSUPPORTED` — as of 2026-11-12; it used to silently load `DEFAULT_INDEX_URL` instead, i.e. an index you never named. Construct one `Geocoder` per index. |

`RankingOptions`: `{ viewportBoost = 1, nearFactor = 2, matchClasses = ['exact',
'prefix', 'word-prefix'], exactLevelPromotion = 1, altLevelDemotion = 1,
populationPromotionThreshold = 100_000, populationLevelPromotion = 1, … }`. The comparator is
actively being tuned — read
[`src/ranking.js`](src/ranking.js)'s `compareRanked` doc comment and design doc
§3.2 for the normative order, and treat the exported constants
(`DEFAULT_EXACT_LEVEL_PROMOTION`, `DEFAULT_ALT_LEVEL_DEMOTION`,
`DEFAULT_POPULATION_PROMOTION_THRESHOLD`, `DEFAULT_POPULATION_LEVEL_PROMOTION`,
`MATCH_CLASS_RANK`, `VIEWPORT_RANK`, `DEFAULT_DIVERSITY`) as the source of
truth for their defaults.

The three level adjustments are each bounded to **one** admin level, and that
bound is the whole design: an exact match reads as one level shallower, a
non-exact alt-name match as one level deeper, and a place whose `population`
is at or above `populationPromotionThreshold` as one level shallower. Set
`populationPromotionThreshold: Infinity` to opt the population promotion out
entirely. The threshold is 100,000 because measurement picked it: below it,
`prefix`-matched mid-size towns start out-ranking `exact` matches on the
queried name (Brooklyn, Ohio at 11,022 displaces the New York borough at a
10,000 threshold); above it, genuinely large cities stop being reachable
(Springfield, Missouri at 171,589 falls from 2nd to 6th at 250,000). See
design doc §3.2's "population-promotion follow-up" amendment for the full
sweep.

`DiversityOptions`: `{ dedupe = true, maxPerGroup = 3 }`. `dedupe` collapses
rows identical in `(nameNorm, country, level)` to the largest-`areaKm2` one,
annotated with `moreCount`. `maxPerGroup` caps rows per `(country, level)`
*before* the `limit` slice, so a capped group makes room for the next distinct
group instead of shrinking the list. `maxPerGroup: null` disables the cap.

`AddressOptions` (see [Addresses](#addresses)): `{ enabled, maxGroups = 24,
maxVariants = 6, maxDirectionals = 8, relaxMinTokens = 2, groupCacheSize,
interpolate = true, directional = true, suffix = true, relax = true,
suggest = true, locale, aliases }`. `enabled` is the tri-state behind
`addresses: true | false | 'auto'` — omit it and the object still means
`'auto'`. The five booleans turn individual rungs off. `locale` picks the
built-in folding table when the catalog declares none (an unrecognized one
folds nothing, deliberately); `aliases` hands in a `gazetteer:aliases`-shaped
table directly, and **wins over the catalog's**, so dropping it is the whole
migration once a catalog declares its own. `groupCacheSize` here is an
**alias** for the top-level `GeocoderOptions.groupCacheSize` (above) — it
reads as an address setting because that's where it used to live, but the
row-group cache it sizes is shared with plain search, and the top-level
field wins when both are set.

`GeometryResolverOptions`: `{ resolution = 'display', upgradeDisplay = false,
filterVertexCeiling = 10_000, displayVertexCeiling = 200_000 }`.
(`boundaryUrls` is design doc §8: specified, not implemented — boundary URLs
always come from the manifest, which is also what §6.4's version-skew check
relies on. Mirror the catalog and point `indexUrl` at your own manifest
instead.) `upgradeDisplay` only does anything with `resolution: 'both'` — see
`select()` below.

### Properties

| | type | notes |
|---|---|---|
| `geocoder.state` | `'idle' \| 'loading' \| 'ready' \| 'error'` | |
| `geocoder.info` | `IndexInfo \| null` | Populated once `load()` resolves. |
| `geocoder.attribution` | `object[]` | The manifest's `attribution`, verbatim (so `snake_case` keys — see [Gotchas](#gotchas)). |

### `load(signal?) => Promise<IndexInfo>`

Idempotent; concurrent calls share one promise. A failure clears the cached
promise so a retry is possible. **Call it on focus of the search box, not on
page load.**

`IndexInfo`: `{ url, source, indexVersion, catalogVersion, rows, levels, bytes,
strategy, attribution, loadMs, prominent?, planningSource? }`. `prominent` is
present only when the manifest declares a `prominent_index`, and
`prominent.ready` is `false` if that index itself failed to load (which never
fails `load()`). `planningSource` is `'sidecar'` when the range path's
row-group plan came from a declared `cng-pqidx/1.0` planning index, `'footer'`
when it came from the parquet's own footer (a declared-and-refused sidecar
included — the `PLANNING_INDEX_FAILED` warning is what tells those two apart),
and `undefined` on the full-load path, which plans nothing. See
[Planning and vocabulary sidecars](#planning-and-vocabulary-sidecars-optional).

### `search(prefix, options?) => Promise<SearchResult[]>`

Calls `load()` if needed. Safe to call on every keystroke. `options`:
`{ viewport?, limit?, levels?, countries?, diversity?, signal? }`.

**A superseded search resolves to `[]` — it never rejects.** This removes the
single most common source of unhandled rejections in typeahead code:

```js
const stale = geocoder.search('par');
const fresh = geocoder.search('paris');
await stale;   // []  -- not a rejection
await fresh;   // the real results
```

**Fuzzy fallback (typo tolerance).** When the prefix search matches
*nothing* and the normalized query is at least 3 characters, the query is
re-run as a Jaro-Winkler fuzzy scan over the rows already in memory:
`"liechtenstien"` → Liechtenstein (similarity 0.985), `"brookln"` →
Brooklyn. Fallback results carry `rank.matchClass: 'fuzzy'` plus
`rank.similarity` (0..1) and `rank.substring`; a UI can caption them
("showing close matches") off the match class. The rules, in one breath: a
non-empty prefix result is **never** reordered or augmented; a substring
hit (the name *contains* the query) outranks any raw similarity; otherwise
candidates need similarity ≥ `fuzzy.minSimilarity` (default 0.90,
measured — see the design doc's 2026-11-13 amendment for the
target/noise table); survivors order by similarity then the normal
comparator, so the population promotion still puts Brooklyn-the-borough
above closer-spelled hamlets. In range mode the scan covers the
**prominent index only — the fallback never issues range reads directly** —
and an index without a `prominent_index` falls back to the vocabulary
sidecar below, when the catalog declares one; otherwise it skips the
fallback entirely. The scan chunks and
yields every ~16K rows (52K-row geoBoundaries: 11–23 ms total, off the
critical path by definition — it only runs when there was nothing to
show). Adapted from [Development Seed's
gazet](https://github.com/developmentseed/gazet) (MIT) — see
[`src/fuzzy.js`](src/fuzzy.js) for the full credit and deviations.

**Two-wave search.** If the manifest declares a `prominent_index` (a small
eager-loaded subset — the Overture gazetteer ships one at 8.6 MiB / 108,919
rows against a 409 MB full index), `load()` resolves as soon as that subset is
ready and `search()` answers from it, tagging its `'results'` event
`wave: 'prominent'`. When the main index finishes in the background, the same
query re-runs and a second `'results'` event fires with `wave: 'final'` — but
only if it adds a row the first wave did not have. With no `prominent_index`
there is always exactly one wave, tagged `'final'`.

**On an addresses-enabled catalog, an address probe never answers from the
prominent wave.** The prominent subset never carries address rows
(`class: 'address'` rows are excluded by construction when it is built), so a
cold query that opens with a house number — the one unambiguous signal that a
person means an address — waits for the main range index to finish opening
rather than being answered (wrongly, or not at all) from whatever street/POI
rows happen to be resident: live-measured at 1–2+ seconds on St. Louis and
Bexar. A query that the prominent wave **can** answer — a typo'd place name,
any non-address query — is still given the fast wave's full turn first
(prefix search, then the resident fuzzy fallback) and only pays the wait if
that, too, comes back empty. One accepted trade-off: a numberless address
query (`'blanc rd'`) is not recognized as an address and is read as a place
name on the fast wave, answered from whichever resident row fuzzy-matches it,
and corrected by the usual second `'results'` event once the main index lands
— the two-wave contract above still holds, it is just slower to reach the
right answer for that one case. Gating the wait on "the prefix search found
nothing" alone (rather than on the house-number test) was tried and reverted:
it made every cold first-wave miss — including the ordinary typos the
prominent index exists to answer cheaply — pay the same wait, regressing
St. Louis's non-address typo median roughly 100× (24 ms → 2,893 ms). See
AGENTS.md's [Recipe 1b](../../AGENTS.md#recipe-1b--addresses-when-the-gazetteer-publishes-them)
for the user-facing summary.

### `searchSync(prefix, options?) => SearchResult[]`

Zero-await typeahead. Requires `state === 'ready'` **and** a full-loaded index;
throws `GEOCODER_NOT_LOADED` otherwise. Worth its API surface because a warm
full-load search is a binary search over an in-memory array (E1 measured 0.0 ms
p50 / 0.1 ms p95), so a promise per keystroke *is* the per-keystroke cost.

```js
geocoder.searchSync('contra costa')[0].name;   // 'Contra Costa'
new Geocoder({ indexUrl }).searchSync('paris'); // throws GEOCODER_NOT_LOADED
```

The fuzzy fallback applies here too, synchronously — a no-match query pays
the full scan in one block (11–23 ms at 52K rows) instead of `search()`'s
chunked version. If that occasional frame matters more to you than the
zero-await contract, use `search()`, or pass `fuzzy: false`.

### `select(result, options?) => Promise<Area>`

Fetches the geometry and builds the `Area`. `options` is
`GeometryResolverOptions & { onVersionSkew?, signal? }`.

| `resolution` | behaviour |
|---|---|
| `'display'` *(default)* | One read of the level's pre-simplified display file. Fast. `geometryVariant: 'display-simplified'`. |
| `'full'` | One read of the full-resolution file. `geometryVariant: 'full'`. |
| `'both'` | Returns the display `Area` immediately with `provenance.pendingUpgrade: true`, then fetches + simplifies the full-resolution geometry in the background and emits `'area:upgraded'` with a copy whose `filterGeometry` and `vertexCount.filter` reflect it. `Area.geometry` never changes — *unless* `upgradeDisplay: true`, see below. |

A level with no `display` file declared falls back to `'full'` for both
`'display'` and `'both'`. Calling `select()` again supersedes a pending
upgrade: the in-flight fetch/decode/simplify is aborted and its result dropped.

```js
const display = await geocoder.select(result);                          // 41 vertices
const full = await geocoder.select(result, { resolution: 'full' });     // 111 vertices
display.provenance.geocoder.boundaryUrl;  // '…/adm2/cgaz_adm2_display.parquet'
full.provenance.geocoder.boundaryUrl;     // '…/adm2/cgaz_adm2.parquet'
```

`'both'` is what keeps a 500,000-vertex ADM0 feature (Canada) from blocking the
main thread at all. Use it for anything interactive.

#### `upgradeDisplay: true` — swap the outline too, with a cancel handle

By default `resolution: 'both'` only ever upgrades `filterGeometry` —
`Area.geometry` (what you draw) stays the simplified outline forever, even
after the background fetch lands. Pass `upgradeDisplay: true` (per call, or
as a `Geocoder({ geometry: { resolution: 'both', upgradeDisplay: true } })`
default) to also swap `geometry` to the full-resolution fetch once it's in:

```js
const geocoder = new Geocoder({ indexUrl, geometry: { resolution: 'both', upgradeDisplay: true } });

geocoder.on('area:upgrading', ({ estimate }) => {
  // estimate: { bytes?, vertices? } -- a cheap manifest-derived guess,
  // present only when the manifest declares enough to compute one.
  console.log(estimate.vertices ? `loading ~${estimate.vertices} vertices…` : 'loading full detail…');
});
geocoder.on('area:upgraded', ({ area }) => {
  area.geometry;         // now the full-resolution geometry
  area.displayGeometry;  // the pre-upgrade simplified geometry, kept for reverting
});

const area = await geocoder.select(result);
// Changed your mind? Abort it and keep the simplified outline:
geocoder.cancelUpgrade();          // true if something was actually cancelled
geocoder.on('area:upgrade-cancelled', ({ area }) => { /* area is unchanged */ });
```

`cancelUpgrade()` only ever targets the `upgradeDisplay` full-resolution
upgrade above — not the unrelated filter-only vertex-ceiling-degrade upgrade
`select()` can also run in the background for an oversized geometry (see
"Known behaviors" below), which never touches the visible outline and so has
nothing for a cancel UI to be about. A later `select()` still silently
supersedes a pending upgrade exactly as before — `cancelUpgrade()` and
`'area:upgrade-cancelled'` are for an *explicit* user cancel, never for that.

### `on(event, handler) => unsubscribe`

Handlers run synchronously in registration order. A throwing handler is caught
and reported via `'error'` rather than stopping the others.

| event | payload | when |
|---|---|---|
| `state` | `{ state }` | Every transition. |
| `load` | `IndexInfo` | Once, when the index is usable. |
| `results` | `{ query, results, elapsedMs, wave: 'prominent'\|'final' }` | Per answered `search()`. |
| `select` | `{ result, area, elapsedMs }` | Per `select()`, as soon as it returns. |
| `area:upgrading` | `{ result, area, estimate: { bytes?, vertices? } }` | A `resolution: 'both'` background fetch just started (fires right after `select`). |
| `area:upgraded` | `{ result, area, elapsedMs }` | A background upgrade produced a better `filterGeometry` (and, with `upgradeDisplay: true`, a better `geometry`). |
| `area:upgrade-cancelled` | `{ result, area }` | `cancelUpgrade()` aborted it; `area` is unchanged. |
| `index:upgraded` | `{ strategy, loadMs }` | The main index finished loading behind a `prominent_index`. |
| `warning` | `{ code, message, detail? }` | Tolerated skew, `PROMINENT_INDEX_FAILED`, `GEOMETRY_REF_MISMATCH`, `PLANNING_INDEX_FAILED`, `PLANNING_INDEX_STALE`, `VOCABULARY_FAILED` (see [Planning and vocabulary sidecars](#planning-and-vocabulary-sidecars-optional) below). |
| `error` | `CngError` | |

`load:progress` is design doc §8: specified, not emitted by this build (nothing
counts bytes against `content-length`). Subscribing succeeds and the handler
never fires. For a loading indicator, use the `state` event's `'loading'` →
`'ready'` transition.

```js
const off = geocoder.on('load', (info) => console.log(info.rows));
geocoder.on('results', ({ query, results, wave }) => render(query, results, wave));
geocoder.on('select', ({ result }) => console.log('picked', result.name));
off();   // unsubscribe
```

### `cancelUpgrade() => boolean`

Aborts the currently pending `resolution: 'both'` background upgrade, if one
is in flight, and keeps the `Area` `select()` already returned exactly as it
is. Returns `false` (no-op, never throws) when there's nothing pending — no
`'both'` select() ran, its upgrade already finished/failed, a later
`select()` already superseded it, or this was already called for it.
`'area:upgrade-cancelled'` fires once the abort is actually observed.

### `close()`

Drops the in-memory index, invalidates in-flight searches, aborts pending
background upgrades, clears the boundary-handle cache, and returns `state` to
`'idle'`.

### `SearchResult`

| field | type | notes |
|---|---|---|
| `featureId` | `string` | The publisher's stable logical id (`shapeID` for geoBoundaries). Never a row offset. |
| `name` / `nameNorm` | `string` | Display name as published / the normalized sort key. |
| `level` | `number` | 0-based admin level. |
| `country` | `string` | ISO-3166-1 alpha-3. |
| `parentName` | `string?` | Overture's containing-unit name ("Rajasthan"). `undefined` if the index lacks the column. |
| `countryName` | `string?` | geoBoundaries' country display name ("United States"). The two sources are mutually exclusive on these columns. |
| `areaKm2` | `number?` | |
| `population` | `number?` | Populated on the Who's On First index (and `0` is a real value there, not "unknown"); absent on geoBoundaries. Decoded through a `number|bigint` coercion, because WOF types the column as parquet `INT64` — a plain `typeof === 'number'` test read every row as absent, which silently disabled the whole prominence tiebreak. |
| `class` | `string?` | The publisher's feature class. Unpopulated on geoBoundaries/Overture; the St. Louis and Bexar gazetteers populate it (`address`, `street`, `neighborhood`, `zip`, `landmark`, `poi`, …). |
| `classLabel` | `string?` | A display label for `class`, from the catalog's `gazetteer:labels`. Falls back to the raw `class` string — never a label invented by this package. |
| `postal` | `string \| null` | Extracted with the catalog's `gazetteer:postal_pattern`. **`null` when none is declared**, which is every catalog today. Never guessed; see [Addresses](#addresses). |
| `interpolated` | `object?` | Present only on a result the range interpolation synthesized: `{ number, low, high, fraction, step, sourceFeatureId, sourceName, structured, lon, lat }`. The audit trail for a point that is arithmetic, not a survey. |
| `bbox` | `BBox` | `[xmin, ymin, xmax, ymax]`, flattened from the index's struct column. |
| `source` | `string` | From the row's `source` column, else the manifest's top-level `source`. |
| `score` | `number` | Derived `0..1`, **for display only** — the sort never reads it. |
| `rank` | `object` | Why it ranked where it did: `matchClass`, `level`, `effLevel`, `levelAdjusted`, `viewportRank`, `nameLength`, `areaKm2`, `population`, `class`, `isAlt` — plus `similarity` and `substring` when `matchClass` is `'fuzzy'` (the typo fallback), and `matchStage`/`matchedPrefix`/`suggestion` when an address retry answered ([Addresses](#addresses)). `effLevel` is `level` after the three bounded one-level adjustments; the gap between them is the whole explanation of any surprising order. |
| `moreCount` | `number?` | Set when dedupe collapsed N identical rows into this one. Render as "(+N more)". |
| `geometryRef` | `{ file, rowGroup, row }?` | Advisory fast-path pointer. `row` is parquet `INT64`, converted to a plain `number` at this boundary so a `SearchResult` survives `JSON.stringify()`. |

The field is `rank.viewportRank`; the design doc used to write it as
`rank.viewport`, and was corrected 2026-11-12 to match the code.

### Filters and the viewport boost

```js
// Countries only, three of them.
const countries = await geocoder.search('a', { levels: [0], limit: 3 });

// One country's units at any level.
const swiss = await geocoder.search('zurich', { countries: ['CHE'] });
// -> Zürich ADM1, Zürich ADM2

// The viewport boost, which actually reorders:
await geocoder.search('contra', { limit: 5 });
// [0] 'Contralmirante Villar' (PER) -- ties Contra Costa on level, wins on area

await geocoder.search('contra', { viewport: [-122.6, 37.4, -121.7, 38.2], limit: 5 });
// [0] 'Contra Costa' (USA), rank.viewportRank 'inside',
//     rank.effLevel 2 -> rank.levelAdjusted 1
```

The boost is one admin level by default (`viewportBoost`), folded into
`levelAdjusted`. `viewportRank` is `inside` (the feature bbox's centre is in
the viewport), `overlap` (boxes intersect), `near` (intersects the viewport
scaled by `nearFactor`), or `outside`. Adapters supply the viewport
automatically; `viewportProvider(map)` is a one-liner over `map.getBounds()`.

### Pure helpers

These are exported for testing and for anyone reimplementing the search
(a QGIS plugin, a CLI):

| export | signature |
|---|---|
| `classifyMatch(nameNorm, queryNorm, allowedClasses)` | `=> 'exact'\|'prefix'\|'word-prefix'\|'substring'\|null` |
| `computeViewportRank(featureBBox, viewport, nearFactor)` | `=> 'inside'\|'overlap'\|'near'\|'outside'` |
| `rankRow(row, queryNorm, options)` | `=> rank \| null` |
| `compareRanked(a, b)` | the total-order comparator |
| `scoreOf(rank)` | `=> number` (0..1, display only) |
| `applyDiversity(sorted, options?)` | dedupe + per-group cap, **without** slicing to a limit |
| `dedupeByNameCountryLevel(sorted)` / `capPerCountryLevelGroup(rows, maxPerGroup)` | the two halves of it |
| `prefixRange(sortedArray, prefix)` | `=> [start, end)` — the whole full-load search |
| `findCandidateGroups(groups, prefix)` / `searchRangeIndex(handle, prefix)` | the range path |
| `resolveResolutionMode(requested, hasDisplay)` | the display→full fallback decision |
| `resolveJoinKey(manifestEntry, result)` / `geometryRefRowRange(ref, rowGroupRows)` / `firstMatch(items, concurrency, task)` | `select()`'s internals, unit-testable |
| `resolveGeometry(...)` / `openBoundaryFile(url, fetch, signal?, footerBytes?)` | the geometry fetch itself |
| `GenerationGuard` | the supersede-and-abort primitive |
| `CDN`, `loadHyparquet`, `setHyparquetModules`, `clearHyparquetModules` | the dependency seam |
| `DEFAULT_INDEX_URL`, `VERSION` | |

```js
import { classifyMatch, computeViewportRank, prefixRange } from '@cngeo/geocoder-core';

const allowed = ['exact', 'prefix', 'word-prefix'];
classifyMatch('paris', 'paris', allowed);                // 'exact'
classifyMatch('paris paris', 'paris', allowed);          // 'prefix' -- starts with, not equal
classifyMatch('saint andrew parish', 'paris', allowed);  // 'word-prefix'
classifyMatch('somewhere else', 'paris', allowed);       // null
classifyMatch('a paris b', 'paris', ['exact']);          // null -- class not allowed

const viewport = [-10, -10, 10, 10];
computeViewportRank([-1, -1, 1, 1], viewport, 2);        // 'inside'
computeViewportRank([9, 9, 30, 30], viewport, 2);        // 'overlap'
computeViewportRank([15, 0, 16, 1], viewport, 2);        // 'near'
computeViewportRank([100, 100, 101, 101], viewport, 2);  // 'outside'

prefixRange(['bag', 'baghdad', 'bago', 'zurich'], 'bag');   // [0, 3]
prefixRange(['bag', 'baghdad', 'bago', 'zurich'], 'zz');    // [4, 4]
```

---

## Node and bundlers

In a browser this package loads hyparquet by `import()`-ing a pinned absolute
CDN URL. Node has no network imports, and inside a bundler that URL is a
runtime-computed specifier no bundler can rewrite — so a host app that already
bundles hyparquet would end up running a second copy from the network.
`setHyparquetModules` is the seam for both cases. Call it **once, before the
first `load()`**:

```js
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { Geocoder, setHyparquetModules } from '@cngeo/geocoder-core';

setHyparquetModules({ hyparquet, compressors });

const geocoder = new Geocoder({ indexUrl: 'https://…/names/index.json' });
await geocoder.load();        // now works in Node, or against the host's copy
```

`clearHyparquetModules()` restores the CDN path. The pinned versions this
package expects are in `src/cdn.js`: `hyparquet@1.33.0`,
`hyparquet-compressors@1.1.3`.

On the CDN path a failed load is not remembered: it rejects with a retryable
`CngError` (`NETWORK`, the import failure as `cause`) and the next `load()`
tries again.

## Addresses

**New in 0.5.1, and conditional: this finds street addresses exactly where
the gazetteer publishes them.** Two do —
[St. Louis](https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json)
(786,159 rows, `level: 3` / `class: "address"`, plus streets and POIs) and
[Bexar County](https://data.source.coop/isaaccorley/210maps/boundaries/bexar-gazetteer/collection.json)
(997,118 rows). They are rows in the same sorted index, found by the same
range reads; nothing here calls an API or invents a location.

```js
const geocoder = new Geocoder({
  indexUrl: 'https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json',
  addresses: true,   // 'auto' (the default) waits for the catalog to declare it
});
await geocoder.load();

const [hit] = await geocoder.search('2108 Blair Ave');
hit.name;               // '2108 Blair Ave, St. Louis, MO 63106'
hit.rank.matchStage;    // 'interpolated'
hit.interpolated;       // { number: 2108, low: 2106, high: 2110, fraction: 0.5, … }
```

### Why this needed more than prefix search

A gazetteer that publishes parcel data stores one row per *run* of addresses:
`"2106-2110 Blair Ave, St. Louis, MO 63106"`. The number 2108 is not a row.
Worse, it is not even *near* the row that answers it: byte-wise UTF-8 order
puts `"2106-2110 blair ave"` after every `"2106 <letter>"` row, because `-`
(0x2D) sorts above a space (0x20). A prefix search cannot reach these rows at
all.

Measured against the live St. Louis index over a 1,554-case harness
([`test/address-harness.verify.mjs`](test/address-harness.verify.mjs)):

| category | before | after |
|---|---|---|
| exact address strings | 100% | 100% |
| the perturbations a person types | 99.4% | 99.8% |
| **a number inside a published parcel range** | **3%** | **99.6%** |
| a second publisher's formatting | 100% | 100% |
| colloquial queries (weak bar — read the answers) | 64% | 98% |
| **blended** | **79.4%** | **99.7%** |

### The retry ladder

`rank.matchStage` names which retry answered, and is **absent** when the plain
prefix search did. The ladder runs **only when the prefix search found
nothing** — the same rule as the fuzzy fallback, so no retry can demote an
answer the plain search already got right. Cheapest rung first; the first that
produces anything stops the ladder.

| stage | what it does | example |
|---|---|---|
| `'alias'` | folds the query toward abbreviations and unfolds it toward spellings, plus any declared `equivalences` | `'4608 Saint Louis Ave'` → `'4608 St Louis Ave, …'` |
| `'interpolated'` | probes the plausible range `low` values, then walks the matched run's bbox long axis | `'2108 Blair Ave'` → above |
| `'directional'` | adds or removes an N/S/E/W token | `'Skinker Blvd'` → `'N Skinker Blvd'` |
| `'suffix'` | the same street under another suffix | `'Olive Blvd'` → `'Olive St'` |
| `'relaxed'` | drops trailing tokens, longest stem first. **Sets `rank.suggestion: true`.** | `'fox theatre st louis'` → `'Fox Theatre'` |

`'suffix'` runs before `'relaxed'` for a reason worth knowing: relaxing
`'olive blvd'` by dropping its last token gives the bare prefix `'olive'`,
which matches **Olivette** — a municipality seven miles from Olive St,
returned confidently as the answer to a street query. Requiring the stem to be
followed by a *street-suffix token* keeps the streets and rejects it, with one
probe and no extra reads. Anything the relaxation does reach is flagged
`suggestion`, because at that point the honest UI is a did-you-mean.

### What it costs

Finding a range row means probing candidate `low` values, in widening stages
(12, then 30, then the declared `max_span`), unioning their row groups and
reading each once through a 24-entry LRU. Against the live 786,159-row index:
a plain prefix hit is ~130 ms at the median, an interpolated one ~390 ms
(p90 ~800 ms), reading 2–9 row groups (p50 4). Hard-capped at
`addresses.maxGroups` (24) row groups per query.

### Interpolation is arithmetic, and says so

`result.interpolated` carries `{ number, low, high, fraction, step,
sourceFeatureId, sourceName, structured, lon, lat }`, and `select()` copies it
onto `area.provenance.interpolated`. A client showing the point should be able
to say *why* it is there: "between 2106 and 2110, half way along" is the
truth, and a rooftop pin is not. The range row's bbox is the envelope of the
whole run, so its long axis is the street; the output bbox is sized to one
parcel's share of the run, not the block.

### `select()` on a gazetteer with no boundaries

Both address gazetteers declare **zero** `gazetteer-boundaries` assets — the
[`gazetteer` extension](https://github.com/cholmes/stac-gazetteer) exists so a
publisher need not produce any. `select()` therefore builds the `Area` from
the result's own bbox, with `provenance.bboxOnly: true` and
`geometryVariant: 'unknown'`. For an address or POI row that *is* the extent
as published, not a stand-in for a polygon nobody fetched. (Before 0.5.1 this
threw `GEOMETRY_NOT_FOUND`, which made the whole class of gazetteer unusable
past `search()`.) A result with no usable bbox still throws.

### Catalog metadata vs. client heuristic

Every client-side table this feature could have hardcoded is instead read from
the catalog where the catalog declares it. Those five fields are a
**proposal** against [cholmes/stac-gazetteer](https://github.com/cholmes/stac-gazetteer)
(`gazetteer` v1.1.0 draft) and **nothing published declares them yet**, so each
has a documented fallback:

| catalog field | replaces | fallback when undeclared |
|---|---|---|
| `gazetteer:range_encoding` | a guessed range format and window | textual `LOW-HIGH street`, separator `-`, `max_span: 100`, parity preserved. Also the trigger for `addresses: 'auto'`. |
| `gazetteer:aliases` | a hardcoded USPS suffix/directional/honorific table | `BUILT_IN_ALIAS_TABLES['en-US']`, and **an empty table for any other locale** — folding "boulevard" to "blvd" against a Japanese gazetteer is a wrong answer, not a degradation. |
| `gazetteer:postal_pattern` | a hardcoded ZIP regex | **nothing.** `postal` is `null`. The code this generalizes carried `/\b(78\d{3})\b/` — a San Antonio ZIP prefix — into a St. Louis deployment. |
| `gazetteer:labels` | a client-side kind-label map | the raw `class` string. A label map is wrong twice: one language, one catalog's classes. |
| `gazetteer:classes` | guessing which classes exist | nothing; a client that wants filter chips must read rows. |

A host can hand in a folding table before its catalog declares one —
`addresses: { enabled: true, aliases: { folding: {…}, equivalences: [['mlk', 'martin luther king']] } }`
— and the override wins over the catalog, so dropping it is the whole
migration once the catalog carries its own. `"MLK"` meaning Martin Luther King
is exactly the kind of local fact no built-in table can know and a publisher
can simply state.

One honest limitation of the structured columns: declaring `addr_low` /
`addr_high` makes a range row *parseable* without a regex, but what makes it
**findable** is still its `name_norm` sorting under its own `low`. A catalog
that drops the range from the name entirely cannot be range-searched by this
client, declared columns or not.

### The pure half

Everything that decides *what* to try is a pure function, exported and
unit-tested with no network: `resolveAliasTable`, `resolveRangeEncoding`,
`resolvePostalPattern`, `resolveLabel`, `foldTokens`, `expandAddressVariants`,
`directionalVariants`, `splitTrailingSuffix`, `continuesWithSuffix`,
`relaxTrailingTokens`, `parseAddressQuery`, `parseRangeName`, `parseRangeRow`,
`rangeCovers`, `candidateRangeLows`, `rangeFraction`, `interpolateInBbox`,
`interpolatedName`, `extractPostal`, `looksLikeAddress`. The one piece that
reads rows, `findRangeMatches`, takes its reading as an injected seam
(`prefixRows`, or `groupsFor` + `readGroup`) so it is testable with plain
arrays — and so a host can build its own ladder on the same primitives.

## The index contract, briefly

`indexUrl` points at a JSON manifest, not the parquet. You can read it yourself
— it is ~10 KB and documents the whole dataset:

```js
const manifest = await fetch(indexUrl).then((r) => r.json());
manifest.spec;                               // 'cnmw-index/1.0'
manifest.catalog_version;                    // 'geoboundaries-cgaz-2026-11-12'
manifest.index.feature_id_column;            // 'shape_id'  -- NOT 'feature_id'
manifest.index.footer_metadata_bytes;        // 75606 -- the exact footer read size
manifest.boundaries[0].index_key_column;     // 'country'  -- ADM0 has no shapeID at all
manifest.boundaries[0].feature_id_column;    // null
```

Required index columns: `name`, `name_norm`, `level`, `country`, `feature_id`
(renamable via `index.feature_id_column`), `source` (defaultable from the
manifest's top-level `source`), `bbox`. Optional and read when present:
`parent_name`, `parent_id`, `country_name`, `area_km2`, `geometry_ref`,
`class`, `population`. A missing required column throws
`INDEX_SCHEMA_MISMATCH` naming it — there is no silent coercion.

The sort guarantee matters: rows must be sorted ascending by `name_norm`
compared **byte-wise on its UTF-8 encoding**, so a JavaScript `a < b` agrees
with the file's order. A full load re-checks this and throws
`INDEX_SCHEMA_MISMATCH` if it is violated.

Full contract: design doc §6. Two live manifests to read:
[geoBoundaries](https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json)
(52,398 rows, CC-BY-4.0) and
[Overture](https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json)
(5.6M rows, multilingual, ODbL-1.0 — share-alike).

## Planning and vocabulary sidecars (optional)

Two more manifest fields a catalog MAY declare, both additive and both a
complete no-op when absent — nothing below changes behavior for a manifest
that declares neither. Both are read on a STAC Collection too; see the
mapping in AGENTS.md's ["A STAC Collection instead of a
manifest"](../../AGENTS.md#a-stac-collection-instead-of-a-manifest).

### A planning index (`cng-pqidx/1.0`)

`manifest.index.planning_index` (and, separately,
`manifest.prominent_index.planning_index`) is `{ url, spec }`, `spec` any
`'cng-pqidx/1.x'` (the reader accepts any MINOR of major 1, so discovery
does too) — a small published index of that parquet's own footer
([`spec-draft/parquet-sidecar.md`](../../spec-draft/parquet-sidecar.md)).
When present, `openRangeIndex` plans the range path's row-group layout from
this document instead of a HEAD plus a footer GET, retiring both:

```js
const manifest = await fetch(indexUrl).then((r) => r.json());
manifest.index.planning_index;   // { url: '…', spec: 'cng-pqidx/1.0' } -- or undefined
geocoder.info.planningSource;    // 'sidecar' once load() resolves, if it engaged
```

Two rules, enforced by the reader, not by convention:

- **Identical answers, or no plan at all.** A sidecar that does not cover
  every contract column the file actually has, carries no `name_norm`
  min/max statistics per row group, or whose `file.href` resolves to a
  file other than the one being planned, is refused outright — never read
  partially.
- **Never fatal.** Any refusal, and any fetch/parse failure, falls back to
  the parquet's own footer and appends one `PLANNING_INDEX_FAILED` warning
  (`{ code, reason, message, url, detail }`, `reason` one of
  `'fetch-failed'`/`'spec'`/`'invalid'`/`'coverage'`/`'statistics'`) —
  `geocoder.info.planningSource` is `'footer'` in that case, same as a
  manifest that declared no sidecar at all. A declaration refused at
  **discovery** rather than at read time (an `index`-role asset bound by
  `cng:indexes` whose `cng:index_spec` this build does not recognise, or
  which declares none) reports the same code with `reason: 'spec'`, so a
  publisher's mistyped declaration is visible rather than silently
  indistinguishable from no declaration. A plan later discovered to
  describe a **republished** file — its range response's `Content-Range`
  total, or its `Last-Modified`, no longer matching what the sidecar
  declared — is caught mid-read, before anything decodes at the wrong
  offset, and triggers exactly one footer re-plan, reported as
  `PLANNING_INDEX_STALE` (`{ code, message, detail }`) rather than a wrong
  or empty answer.

Measured against real sidecars built for the three live catalogs whose
range path can use one (geoBoundaries is full-load and has no footer to
replace): **2.1–4.3× smaller than the footer it replaces** — short of a
useful 10× target, because covering every contract column across hundreds
of row groups is a flatter encoding of mostly the same per-row-group facts,
not an order of magnitude fewer of them — and **cold request depth does not
move**, because the sidecar GET sits at the same position in the dependency
chain that an earlier, separate fix already shortened — the range path
already skips the HEAD request hyparquet would otherwise issue to learn the
parquet's size, when the manifest's own `index.size` is usable instead.
What it does move: **8.4–33.7% fewer cold bytes per range-path
query**, with **zero** change to which rows any query returns (identity
checked across 412 measured queries) and a 404'd-sidecar fallback that
costs exactly one extra request. A published planning sidecar is a bytes
optimization here, not a latency one. Full measurement:
[`experiments/e15-gazetteer-sidecars/RESULTS.md`](../../experiments/e15-gazetteer-sidecars/RESULTS.md)
("Candidate A").

A sidecar may additionally carry `computed_statistics`/a data-derived
`geometry.bbox` (pqidx 1.1, spec-draft §6.9). `footerLevelBounds` reads
these when present, alongside a column's native footer statistics and a
sidecar's `geometry.bbox`, as one of three optional sources for an
**experimental** reordering inside `searchRangeIndex` (an `order` option,
used by `selectCandidateGroups` to choose which candidate groups survive a
truncated, over-the-cap query). This shipped as code in task 11 and is
exercised by tests, but its own measurement (same RESULTS.md, "Candidate
B") found **0 of 7 recall@5** on a dedicated truncation corpus — a
per-row-group aggregate bound saturates exactly on the short, high-fan-out
prefixes where truncation bites hardest, so the reordering collapses to the
plain name order it started from. Treat `order` as an internal seam, not a
setting to turn on.

### A vocabulary sidecar (`cng-gazvocab/1.0`)

`manifest.vocabulary` is `{ url }` to a `cng-gazvocab/1.0` document: the
distinct first tokens of the index's own `name_norm` column, each carrying
the row-group span it was first seen in. It exists for a range-mode catalog
with **no** `prominent_index` — such a catalog has nothing resident in
memory to Jaro-Winkler against, and the fuzzy fallback never range-reads, so
without this it has no typo correction at all. Fetched lazily, at most once
per `Geocoder`, only from the fuzzy fallback's "nothing resident to scan"
branch — which is unreachable while a `prominent_index` exists, since that
index's own resident scan always gets first refusal:

```js
manifest.vocabulary;   // { url: '…' } -- or undefined
```

Only the query's **first** token is corrected — the one the sort orders by,
and therefore the one a correction can turn back into a prefix search — and
a rewrite that still matches nothing tries up to
`VOCABULARY_MAX_CANDIDATES` (3) more before giving up. A fetch or parse
failure is one `VOCABULARY_FAILED` warning
(`{ code, message, detail, context: { vocabularyUrl } }`), permanent for
that `Geocoder`'s lifetime — every exact query still answers, only the typo
correction is lost.

**The value is per-catalog, not a property of the mechanism**, measured
against the same three live catalogs against both a no-fallback control and
the Task 14 prominent-subset baseline:

| catalog | vocabulary size | vs. prominent baseline (non-address typos) |
|---|---|---|
| Bexar (one row per address, no usable prominent scan) | 0.24 MiB, lazy | **14/18 vs. 9/18** — wins, at ~1/5 the session-amortized bytes (1.28 MiB eager) |
| St. Louis (prominent already near-perfect) | 0.17 MiB, lazy | **14/16 vs. 16/16** — loses two, to a first-token-only rule against a prominent baseline with nothing left to improve on |
| Overture (global, multilingual) | 60.15 MiB | disqualified — 30× over a sane budget, and masked regardless by the catalog's own live `prominent_index` |

Ships scoped to an address/local gazetteer with no prominent index — not a
universal replacement for one. Full measurement: the same RESULTS.md
("Task 16: measuring Candidate C1").

## How `select()` finds a geometry

1. **`geometry_ref` fast path.** The index row carries a `{file, row_group, row}`
   pointer into the boundary file. `geometryRefRowRange` re-derives the row
   group from `row` and the manifest's `row_group_rows` and refuses the ref
   outright if they disagree. The join-key verification read and the geometry
   read for that same row are issued **in parallel**; on a key mismatch the
   speculative geometry read is discarded and a `GEOMETRY_REF_MISMATCH` warning
   fires. The ref is advisory and never trusted without verification.
2. **Stats-pruning fallback.** Candidate row groups are narrowed by the
   boundary file's `country_column` and join-column statistics, then scanned
   with bounded concurrency (5 at a time, stop on first match).
3. **`GEOMETRY_NOT_FOUND`** if the key is absent entirely.

Why the fast path exists: the published catalog's boundary files are
Hilbert-sorted for compactness, not sorted by `(country, feature_id)`, so
statistics prune weakly (34 of 55 candidate groups survive for Canada's ADM0
row) and `select()` measured **5.6–28.2 s** live before `geometry_ref` landed.

Open file handles and parsed footers are cached per `Geocoder` instance, keyed
by boundary URL, and warmed by a background prefetch that runs once `load()`
resolves (display variants first, one at a time via `requestIdleCallback`). A
cached handle never carries a caller's `AbortSignal`, so one caller's abort can
never cancel another's read of the same file.

---

## Gotchas

**`DEFAULT_INDEX_URL` is now the published catalog.** As of 2026-11-12 it is
`https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json`
(design call #10), so `new Geocoder()` with no options works. It used to be
`'./data/index.json'` — a relative *development* path that 404s anywhere but
this repo's own demo directory, and which `.gitignore` excludes even there.
geoBoundaries (CC-BY-4.0) rather than Overture, deliberately: a default nobody
chose must not impose ODbL share-alike terms. Pass `indexUrl` to pick the
other catalog or your own mirror.

**`indexUrl` takes one URL.** The designed multi-source form
(`indexUrl: [url1, url2]`) is design doc §8: specified, not implemented. A
one-element array is accepted; two or more throw
`INDEX_MULTI_SOURCE_UNSUPPORTED`. Before 2026-11-12 an array *silently* fell
back to `DEFAULT_INDEX_URL`, so naming two gazetteers got you a third with no
error at all.

**The 1 s cold-load budget is not met.** 3.9 MB over the public path measured
≈3.8 s from Node and ≈5.3 s in a browser (the extra being hyparquet's 27-file
module waterfall). The design doc's falsifiable budget was < 1 s on broadband.
What would close it, roughly in order: a prebundled hyparquet (one fetch, not
27), a `prominent_index` on the geoBoundaries catalog (the Overture one already
has one), and `loadStrategy: 'range'` for a cold first keystroke. Warm
keystrokes are ~1 ms and well inside budget.

**Parquet `INT64` columns decode as `BigInt` — handled, but know it is there.**
hyparquet decodes `INT64` as `BigInt`, and one `BigInt` anywhere in an object
graph makes `JSON.stringify` **throw** `TypeError: Do not know how to serialize
a BigInt`. A `SearchResult` is exactly what a caller persists or logs, so both
`INT64` columns it can carry are coerced at the result boundary:
`geometryRef.row` and `population` are plain `number`s, and
`JSON.stringify(searchResult)` works. (A `row` too large to be a safe integer
keeps its `BigInt` precision — it decides which row `select()` reads — and
carries a `toJSON` so serialization still works.)

This trap bit the implementation twice before it was fixed at the boundary: a
naive `Number.isInteger(ref.row)` check made the geometry fast path never fire
(the measured-slow behaviour it exists to prevent), and a `typeof population
=== 'number'` check read the Who's On First index's population column as absent
on every row, silently reducing the ranking comparator's prominence tiebreak to
a no-op. If you decode index rows yourself, coerce `number|bigint` rather than
testing for `number`.

**Attribution carries both casings, in agreement.** The manifest declares
`share_alike` (snake_case, like the rest of the manifest); the documented
`AreaAttribution` shape names it `shareAlike`. `geocoder.attribution`,
`IndexInfo.attribution` and every `Area.provenance.attribution` are
normalized on ingestion and keep the raw manifest keys alongside, so both
spellings are present and equal — reading either is correct. Before that
normalization the failure was silent and consequential: checking only
`shareAlike` on an Overture-sourced Area reported **no** share-alike
obligation on ODbL data. If you read a manifest's `attribution` directly,
rather than through a `Geocoder`, you still get only `share_alike`.

**Version skew is currently inert against the live catalog.** The published
parquet files carry no `cng:catalog_version` footer key, so
`onVersionSkew: 'error'` neither errors nor warns — the check reads `null` and
no-ops. Feature identity is still safe, because resolution always re-locates
the row by key and never by a cached offset.

**Range reads must be `cache: 'no-store'`,** which this package does
internally. Chrome serializes concurrent reads of one URL behind its cache
lock: 2.1 s → 0.4 s for the same eight reads, measured.

**A host that answers `Range` with a 200 breaks the range path silently.**
`python3 -m http.server` does exactly this — it returns the whole file and the
range path degrades into "mysteriously slow" rather than an error. Use the
repo's `serve.py`, or `npx serve`.

**`searchSync` throws on the range path** even when `state === 'ready'`: it
needs the whole index in memory.

## Tests

```
node --test packages/geocoder-core/test/*.test.js
```

A dozen files: ranking order and diversity, the prominent-index two-wave path,
range-request pruning, `select()` resolution modes and the `geometry_ref` fast
path, join-key resolution, the generation guard, and index projection.

`Geocoder#load()`/`select()` cannot run end-to-end under `node --test` without
a network and a browser-capable `import()` of an `https:` URL, so the suite
substitutes fakes through an internal `options.__deps` seam (never public API)
and the real end-to-end path is covered by
[`examples/geocoder-simple/verify.mjs`](../../examples/geocoder-simple/verify.mjs),
[`examples/geocoder-demo/verify-live.mjs`](../../examples/geocoder-demo/verify-live.mjs)
and `docs/verify-snippets.mjs`.
