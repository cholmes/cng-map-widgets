# @cngeo/extract-core

Give it an `Area` and a dataset, get a file. In the browser, against object
storage, with **no server and no API** — it reads GeoParquet footers over HTTP
range requests, prunes everything it can from metadata alone, filters the
surviving rows, and streams the result to disk.

```js
const est = await estimate(dataset, area, filter);     // footers only -- 2 HTTP requests
const handle = download(dataset, area, filter, output, { sink });
const result = await handle.result;                    // 769 rows, 938 KB written
```

Three things make this more than a parquet reader:

- **The estimate is honest.** Every number is a `Bounded` with an `exact` flag,
  so a UI can say "between 2,000 and 400,000 rows" instead of pretending to
  know. Read bytes come from column-chunk sizes and *are* exact; row counts
  come from a selectivity model and say so.
- **The ceiling is a refusal, not a cap.** Over a limit, the download stops and
  waits for an explicit `acceptCeiling()`. Nothing is silently truncated.
- **Nothing heavy is implicit.** hyparquet is the only engine in core
  (DuckDB-WASM would be 3–9 MB, 15–45× the whole widget). Formats and engines
  are *registered*, never lazily imported.

- **Status:** experimental; on npm. See the [root README](../../README.md).
- **Normative design:** [`docs/design/widgets-architecture.md`](../../docs/design/widgets-architecture.md) §2 (descriptor + filter + worked examples), §3.4 (API), §3.5 (errors).
- **License:** MIT (code). **Downloaded data keeps its own license** — `estimate()` raises a `share-alike` warning and `DownloadResult.attribution` carries what you must pass on.

---

## Install / import

```html
<script type="importmap">
{
  "imports": {
    "@cngeo/spec": "/packages/spec/src/index.js",
    "@cngeo/extract-core": "/packages/extract-core/src/index.js"
  }
}
</script>
<script type="module">
  import { estimate, download, autoSink } from '@cngeo/extract-core';
</script>
```

`hyparquet`, `hyparquet-compressors` and `hyparquet-writer` are **not** in that
map: this package `import()`s them from pinned, exact CDN URLs (`src/cdn.js`),
lazily — `hyparquet-writer` is only fetched if you actually write GeoParquet.
In Node or a bundler, inject your own: see [Node and bundlers](#node-and-bundlers).

**Coming:** `npm i @cngeo/extract-core`.

## Size

| | files | raw | gzip | gzip, comments stripped | design-doc budget (§4.5) |
|---|---|---|---|---|---|
| `@cngeo/extract-core` src | 21 | 125.3 KiB | 37.6 KiB | **19.8 KiB** | ≤ 30 KB min+gz |
| `+ @cngeo/spec` | | | | 6.2 KiB | ≤ 10 KB |
| `+ hyparquet@1.33.0` | | 199.9 KiB | 46.9 KiB | — | 35 KB (at 1.26.0) |
| `+ hyparquet-compressors@1.1.3` | | | 69.1 KiB *(jsdelivr `+esm`, as fetched)* | — | 79 KB |
| `+ hyparquet-writer@0.18.0` | | | 19.5 KiB *(jsdelivr `+esm`, as fetched)* | — | ~20 KB *(est.)* |

`hyparquet-writer` is loaded **only** by the `geoparquet` format plugin, on
first use. A GeoJSON-only page never pays for it.

---

## Minimal example

Everything below is real: a published GeoParquet file (Fields of The World's
Liechtenstein tile, 218 KB / 795 fields / 1 row group) and an `Area` from a
GeoJSON box. No fixtures.

```js
import { estimate, download, memorySink } from '@cngeo/extract-core';
import { areaFromGeoJson } from '@cngeo/upload-core';

const dataset = {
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
    crs: 'OGC:CRS84',
    bbox: { kind: 'struct', column: 'bbox' },     // the single most valuable field here
    columns: [
      { name: 'id', type: 'string' },
      { name: 'geometry', type: 'geometry' },
      { name: 'confidence', type: 'float32' },
      { name: 'bbox', type: 'struct' },
    ],
  },
  attribution: [{ text: 'Fields of The World', license: 'CC-BY-4.0', shareAlike: false }],
};

const filter = {
  spec: 'cng-filter/1.0',
  spatial: { mode: 'intersects' },
  where: [{ col: 'confidence', op: '>=', value: 0.5 }],
  columns: { include: ['id', 'confidence'] },
};

const { area } = await areaFromGeoJson(
  { type: 'Polygon', coordinates: [[[9.47, 47.05], [9.47, 47.28], [9.64, 47.28], [9.64, 47.05], [9.47, 47.05]]] },
  { name: 'liechtenstein-box' },
);

// --- estimate: parquet footers only, no row data -------------------------
const est = await estimate(dataset, area, filter);
est.readBytes;      // { min: 204945, max: 204945, estimate: 204945, exact: true }
est.rows;           // { min: 0, max: 795, estimate: …, exact: false }
est.files;          // { total: 1, selected: 1 }
est.rowGroups;      // { total: 1, selected: 1 }
est.requests;       // 2
est.columns;        // ['id', 'confidence', 'geometry']
est.warnings;       // [{ code: 'single-row-group', … }]
est.ceiling.exceeded;  // false
est.prune.map((s) => s.stage);   // ['row-group-bbox', 'row-group-stats', 'row-group-where']

// --- download ------------------------------------------------------------
const sink = memorySink();
const handle = download(dataset, area, filter,
  { spec: 'cng-output/1.0', format: 'geojson', filename: 'fields.geojson' },
  { sink });

handle.state;       // 'planning'  -- the handle exists before any await

const result = await handle.result;
result.rows;        // 769
result.bytes;       // 938135
result.requests;    // 1   -- the one range read the surviving row group needs
                    //       (its three projected chunks are adjacent)
result.readBytes;   // 204945
result.truncated;   // false
result.attribution[0].license;   // 'CC-BY-4.0'
```

In a browser, replace `memorySink()` with `await autoSink({ suggestedName:
'fields.geojson' })` to stream straight to disk — but call it from a user
gesture, because `showSaveFilePicker` requires one.

---

## The three documents

A download is described by plain, serializable JSON — no code. That is
deliberate: the same document can be pasted into a web app, a notebook, or the
QGIS plugin and produce the same rows.

### `DatasetDescriptor` — where the data is, what shape it has

`source.kind` is one of:

| kind | shape |
|---|---|
| `parquet` | `{ url }` — one GeoParquet file. |
| `parquet-set` | `{ urls[], parts? }` — an explicit list making one logical table. |
| `hive` | `{ scheme: 'hive', glob, keys[], strategy?, fileCount?, enumeration, parts? }` |
| `stac-geoparquet` | the same, plus `stac: { datetimeColumn, idColumn, collectionColumn }` defaults. |
| `portolan-collection` | `{ url, asset? }` — name a collection JSON and let `resolveDataset()` derive the rest. |
| `memory` | `{ kind: 'memory', rows, geometries, … }` — rows a host already decoded, built by [`createMemoryDataset()`](#sourcekind-memory--rows-a-host-already-has). Write-only: no network, and the read API refuses it. |

`table` is `{ geometryColumn, geometryEncoding, crs, bbox, timeColumn?,
rowCount?, columns? }`.

**`table.crs` is the CRS the source DECLARES, not a wish.** `resolveDataset()`
normalizes whatever a collection says -- a GeoParquet `columns[geom].crs`
(PROJJSON or a string), or the geometry column's own `geometry(EPSG:28992)`
type label -- through `normalizeDeclaredCrs()`:

| declared | `table.crs` |
|---|---|
| nothing at all | `'OGC:CRS84'` -- GeoParquet asserts lon/lat for a column with no `crs` key |
| any lon/lat spelling (`CRS84`, `EPSG:4326`, `WGS84`, the OGC/EPSG URNs) | `'OGC:CRS84'` |
| `'EPSG:28992'`, or PROJJSON with that `id` | `'EPSG:28992'` |
| PROJJSON with no resolvable `id` | `'UNKNOWN'` |
| an explicit `null` ("CRS undefined or unknown") | `'UNKNOWN'` |

Nothing in this package reprojects. So a declared CRS that is not lon/lat is
**refused, never laundered**: `download()` compares `table.crs` with the
format's `capabilities.crs` before `open()` and throws
`DATASET_CRS_UNSUPPORTED`, and a spatial filter against such a table is
refused by the planner with the same code (an `Area` is always EPSG:4326, so
the comparison would prune every row and call it a success). Convert the
source first -- `ogr2ogr -t_srs EPSG:4326` -- or extract it whole, with no
area, into a format that carries its own CRS.

**`table.bbox` is the single most valuable field in the whole descriptor** — it is what makes row-group pruning possible without
decoding geometry:

| `bbox` | meaning |
|---|---|
| `{ kind: 'struct', column: 'bbox', fields? }` | A struct column, as CGAZ/FTW publish and GeoParquet 1.1 specifies. |
| `{ kind: 'columns', xmin, ymin, xmax, ymax }` | Four top-level columns. |
| `{ kind: 'none' }` | No covering. Pruning cannot narrow the read, and the estimate says so (`no-covering`). |

**A covering the files cannot be read from is downgraded, not believed.** Once
the first footer is in, a declared `struct`/`columns` covering that yields no
bbox for any row group — a renamed field, or STAC-GeoParquet's `bbox`, which is
a LIST of four doubles and not a struct at all — falls back to the geometry
column's native statistics if the file has them, and otherwise becomes
`{ kind: 'none' }`: the `row-group-bbox` stage says `no covering — full scan`,
`no-covering` fires, and the row-level test reads the geometry instead. It has
to: a row whose bbox is *unknowable* is not a row outside the area, and
treating it as one returned zero rows for a `dropGeometry` or `mode: 'bbox'`
request against such a file. The output projection is unchanged by the
downgrade — the column is still a column of the file.

Omit `table` entirely and it is inferred from the first file's parquet schema —
`geometry` if present, a plain `bbox` **struct** if present (a LIST named
`bbox` is not one), and STAC's time columns by name **and type**: `datetime` becomes the `timeColumn`, and a
`start_datetime` / `end_datetime` pair becomes `timeInterval` (below), when
the column is a timestamp, a date or a string. A bare integer of that name is
left alone — seconds, milliseconds or a year cannot be told apart, and a
wrong guess returns nothing without saying why. Otherwise nothing.

### `FilterSpec` — which rows and columns

```js
{
  spec: 'cng-filter/1.0',
  area: { ref: 'area' },        // or an inline AreaDocument; see downloadRequest()
  spatial: { mode: 'intersects', includeBboxTouch: false },
  time: { column: 'acq_datetime', start: '2026-09-01T00:00:00Z', end: '2026-09-08T00:00:00Z', closed: '[)' },
  where: [ /* ANDed Predicates */ ],
  whereSql: { dialect: 'duckdb', fragment: '…' },   // needs an engine that can run it
  columns: { include: [...] } /* or */ { exclude: [...] },
  limit: 5000,
  partitions: { year: { op: 'in', values: [2026] } },
  requires: [],
}
```

`spatial.mode`:

| mode | behaviour |
|---|---|
| `bbox` | bbox prune only. Fastest, over-selects at the edges. |
| `intersects` | **the default** — bbox prune, then a real point-in-polygon / edge test against `Area.filterGeometry`. |
| `clip` | designed, **not implemented in core**: refused with `FILTER_REQUIRES_ENGINE`. Clipping mutates features, so it will never be implicit. |

`time.closed` defaults to `'[)'` so adjacent windows tile without
double-counting. The window is tested **per row** on the table's declared
`timeColumn`, with the same bounds the row-group statistics prune uses —
pruning alone only discards row groups wholly outside the window, and
before 0.3.0 that was all that ran, so a download carried every row of any
group that merely overlapped it. A row whose time is null is in no window.
With no declared `timeColumn` there is nothing to test per row; the
estimate says so with `no-statistics`.

**A declared time column is checked against the file.** `timeColumn` and
`timeInterval` are derived from a collection's `table:columns` by name, and
that list can describe another file or an older one — read literally, every
row-group read then failed with `parquet column not found: start_datetime`.
Planning now reconciles both against the first file's real footer and drops
what it cannot answer for: a column the file lacks, or whose type cannot hold
a time (an INT64 of epoch *seconds* read as epoch milliseconds prunes against
a window a thousand years off). `no-statistics` then says which columns, in
`warning.columns`, and the time filter is simply not applied to them. An
interval is dropped whole when either side fails, since both the span
predicate and the span prune need both columns.

An **empty** window matches nothing, per row and per row group: `[t, t)`,
`(t, t]` and `(t, t)` are empty, while `[t, t]` is the single instant `t`.

**Interval data.** A table whose rows cover a span declares
`table.timeInterval: { start, end }` beside `timeColumn` (found by name, as
above, or from a collection's `table:columns`). A row's span is then
`start ?? timeColumn` … `end ?? timeColumn`, each side falling back on its
own, and the row matches when that span **overlaps** the window — STAC
API's `datetime` semantics. This is what makes a time filter work on
OpenAerialMap, whose items have a start and an end and a null `datetime`:
the single-column test rejects a null, so before 0.4.0 a time filter there
matched nothing. Row groups are pruned only when no row's span can overlap.

### `OutputRequest` + `DownloadRequest`

```js
{ spec: 'cng-output/1.0', format: 'geojson', filename: 'fields.geojson', options: { precision: 6 } }
```

A `DownloadRequest` is `{ spec: 'cng-request/1.0', dataset, filter, output,
generator? }` — the copy-pasteable unit, runnable with `downloadRequest()`.

---

## API reference

Verified by [`docs/verify-snippets.mjs`](../../docs/verify-snippets.mjs)
(`node docs/verify-snippets.mjs download`) against live published data.

### `estimate(dataset, area, filter, options?) => Promise<Estimate>`

Metadata only: resolves the descriptor, enumerates and prunes partitions, reads
one footer per surviving file, prunes row groups by bbox-covering and time
statistics. **It never reads a data page.**

`Estimate`:

| field | type | notes |
|---|---|---|
| `requestDigest` | `string` | SHA-256 hex of the canonicalized dataset + area id + filter. Pairs an estimate with its download. |
| `rows` | `Bounded` | `exact: true` only when nothing filters at all. Otherwise a bbox-overlap-weighted selectivity model. |
| `readBytes` | `Bounded` | **Exact** — summed `total_compressed_size` of the columns actually read in the selected row groups. |
| `outputBytes` | `Bounded` | A bytes-per-row model, **never exact**. Standalone `estimate()` uses a generic, format-agnostic one (it has no `OutputRequest`, so it cannot know the format — treat it as order-of-magnitude only); `download()` recomputes it from the real format's `estimateBytes`, including the geometry term below, and *that* is the number its ceiling checks. |
| `files` | `{ total, selected }` | |
| `rowGroups` | `{ total, selected } \| null` | |
| `requests` | `number` | Range requests the download will issue: one per RUN of nearby column chunks in each selected row group, plus planning requests not already cached (a part's footer counts as the one request the model has always called it, though it is three). Surfaced because on this path request *depth* is the latency, not bytes. Through 0.4.0 this was one per row group, which measured about **4x too low** on Sentinel-2's item table — the projected chunks are not adjacent. |
| `coalesce` | `object \| null` | `null` unless `options.coalesce` asked for coalescing; then the policy in force plus `wasteBytes` (the bytes it will read and discard) and `requestsWithout` (what the same plan costs without it). Additive: `readBytes` keeps its exact, column-chunk meaning, and the ceiling still gates on that. |
| `prune` | `PruneStage[]` | `{ stage, before, after, basis }` per stage, in order. This is the narration a UI should show. |
| `columns` | `string[]` | The output projection. |
| `warnings` | `EstimateWarning[]` | |
| `metadataSource` | `'footer' \| 'index' \| 'mixed'` | Whether the plan was built from the files' own footers or from published `cng-pqidx/1.0` indexes (below). Additive; ignoring it is correct. **Absent** on a raw-passthrough estimate (`output.format: 'parquet-raw'`): that path opens neither a footer nor an index, so there is no "which kind" to report. |
| `ceiling` | `{ exceeded, limits, breaches }` | |
| `elapsedMs` | `number` | |

`Bounded` is `{ min, max, estimate, exact }`. **`exact: true` means the number
came from metadata, not a model.**

Warning codes: `no-covering`, `no-statistics`, `single-row-group`,
`degraded-to-bbox`, `antimeridian-split`, `estimate-wide` (`max/estimate > 10`),
`share-alike`, `large-download` (`{ bytes, estimatedSeconds }`, fires over
`largeDownloadBytes`, 1 GiB by default), `slow-download` (`{ estimatedSeconds
}`, fires over `SLOW_DOWNLOAD_SECONDS`, 120 s, at an assumed
`DEFAULT_THROUGHPUT_BYTES_PER_SECOND`, 10 MB/s), `index-unusable`
(`{ indexUrl, reason }`, `reason` one of `'spec'` / `'invalid'` /
`'fetch-failed'` / `'stale'`), `index-partial` (`{ indexUrl, missing }`) and
`data-asset-skipped` (`{ url, assets }` — a `data`-role, plainly-parquet
asset of the same STAC item or collection-mirror row was passed over
because another asset already qualified as the slice; FIRMS'
`aggregate-r5`/`aggregate-r8` beside `data` raise this correctly) — twelve
codes so far. `index-unusable`/`index-partial` are about a part's published
`cng-pqidx/1.0` index (below): it was found and not used, the footer was read
instead, and the answer is unchanged. All three of these are informational —
a UI should not show them to an end user — and the index pair is the only way
to tell a 0.25 MB plan from a 7.9 MB one after the fact.

Raw passthrough (`output.format: 'parquet-raw'`, below) adds three more:
`raw-passthrough-unfiltered` (`{ dropped }` — which
of `where` / `columns` / `spatial-row-level` / `limit` this path did NOT
apply, since nothing is decoded to apply them to; `spatial-row-level` fires
whenever any `Area` was passed, regardless of `filter.spatial.mode` — every
mode filters rows on the decoded path once an area exists; `limit` fires
whenever `filter.limit` was set, since a whole file is always returned
verbatim, never truncated), `raw-size-unknown` (`{
partsWithoutSize, partsTotal }` — at least one selected file's size could not
be resolved; `large-download`/`slow-download` are suppressed on that same
estimate rather than computed from a partial sum), `raw-no-pruning` (`{ basis
}` — the filter narrowed by area or time but every surviving file declares
no bbox/interval to prune by). `raw-no-pruning` checks `selected.every(...)`:
on a dataset where some files genuinely matched a declared bbox/interval and
others passed only because they declare none, neither this warning nor any
other signal fires for the second group — a known gap, not a correctness
bug.

**All fourteen codes above — the eleven first, plus these three raw-only ones
— are FLAT on the warning object**: `w.bytes`, never `w.context.bytes`.

Prune stages, in order: `partition` (explicit `filter.partitions`), `part-time`,
`part-bbox`, `row-group-bbox`, `row-group-stats` (the time column),
`row-group-where` (`filter.where` predicate pushdown, below). Every stage is
reported even when it pruned nothing, so the cascade's shape does not depend on
the query. Row-level filtering still happens during the download, not the
estimate.

#### Predicate pushdown: which `where[]` operators prune

A `where[]` predicate on a column with min/max footer statistics can drop whole
row groups *before* they are fetched, using the same machinery as the bbox and
time stages. Pruning is sound-only: a row group is dropped only when the
statistics **prove** no row in it can match. Anything unprovable keeps the row
group, and says so in the stage's `basis`.

| operator | prunes? |
|---|---|
| `=`, `!=`, `<`, `<=`, `>`, `>=` | yes |
| `in`, `not_in`, `between` | yes |
| `is_null`, `is_not_null` | yes |
| `like`, `ilike` | **no** — a prefix pattern is prunable in principle, but a leading `%` is not, and getting that wrong drops user data |
| `intersects` and any spatial op | no — that is the `row-group-bbox` stage's job |
| anything inside a negated `not` | no — the negation inverts what the statistics prove |
| a path with `[`, i.e. into a list/struct element | no — chunk statistics describe the leaf, not the element |

Always unprunable, whatever the operator: a column with no statistics in the
footer, statistics of a non-comparable or mixed type, and a comparison between
a string and a number. Each falls back to "keep the row group".

**Measured, live** (`estimate()` only — footers, no row data), reading the
`row-group-where` stage's own before/after:

| dataset + predicate | row groups | requests | read bytes |
|---|---|---|---|
| FIRMS 2024 Africa, `brightness >= 500` | 649 → **147** | 678 → 176 | **−77.4%** (1.13 GB → 254 MB) |
| s2 2025 Kenya, `_month = 7` | 825 → 808 | 839 → 822 | −2.0% |
| FIRMS 2024 Africa, `confidence_pct >= 95` | 649 → 649 | — | 0% (stats exist; every group's range spans 95) |
| FIRMS 2024 Africa, `satellite = "N"` | 649 → 649 | — | 0% |
| s2 2025 Kenya, `eo:cloud_cover <= 1` | 825 → 825 | — | 0% |
| s2 2025 Kenya, `s2:tile_id like 'S2B%'` | 825 → 825 | — | 0%, and the basis says `no statistics-prunable operator` |

So: when it works it is dramatic (a 77% smaller read), and on five of six real
predicates it does nothing at all. That is the honest shape of statistics
pruning on files that were not sorted for your predicate — the same lesson the
bbox stage already teaches on a dataset with no covering.

### `download(dataset, area, filter, output, options?) => DownloadHandle`

**Returns synchronously.** A handle that only existed after an `await` could not
be cancelled during planning, which is exactly when a user changes their mind.

| `options` | default | notes |
|---|---|---|
| `sink` | `await autoSink({ suggestedName: output.filename })` | |
| `acceptCeiling` | `false` | `true` pre-authorizes a breach. |
| `ceiling` | `effectiveCeiling({ format, sink })` | Partial override, merged in via `overrides`; see below. **Not** `defaultCeiling()` — that flat-`outputBytes` helper is unchanged but no longer what `estimate()`/`download()` use. |
| `engine` | the built-in hyparquet engine | |
| `fetch` | `globalThis.fetch` | |
| `signal` | — | Aborts reads; see the cancel gotcha below. |
| `maxConcurrentRequests` | `12` | Parallel row-group reads, with ordered delivery. Lower it for a file with very large row groups (up to this many decoded groups are live at once); `1` is the old sequential behaviour. |
| `coalesce` | off | Merge the column-chunk ranges of each row-group read that sit close together, trading bytes for requests. `true` for the defaults (gap 64 KiB, waste ≤ 1 MiB **and** ≤ 50% of the bytes the run wants, merged span ≤ 8 MiB), or an object overriding any of those; `false`/`{ gapBytes: 0 }` is off. **Measured** live on the Sentinel-2 item table: 87 range requests → 47 for +2.1 MB (+26% of the row bytes), identical rows — and *no* faster at `maxConcurrentRequests: 12` (slower in 5 paired runs of 5), marginally faster at 4. Off by default for exactly that reason; turn it on where the request count binds, such as a browser capped at 6 connections per host, and measure. |
| `readRetries` | `1` | How many times a row-group read that **fails** is made again before the run fails. A run is many range requests and one dropped connection used to fail all of it; a read is idempotent, so it is tried again — after a short wait (250 ms, then three times as long each time), because a host that just failed a request tends to fail the next one too. Never retried: a cancellation, or a file that changed since it was planned. `0` is the behaviour before 0.4.0. |

`DownloadHandle`:

| member | notes |
|---|---|
| `id`, `state` | `'planning' \| 'blocked' \| 'running' \| 'paused' \| 'done' \| 'cancelled' \| 'failed'`. |
| `estimate` | `Promise<Estimate>` — resolves even when the ceiling trips. |
| `result` | `Promise<DownloadResult>`. A **getter** over the live run's promise: it **rejects with `CeilingExceededError`** the moment the handle goes `blocked`, and `acceptCeiling()` installs a fresh one — see below. |
| `progress` | `AsyncIterable<Progress>`, latest-wins (a progress bar wants the newest number, not every number). |
| `on(event, handler)` | `=> unsubscribe`. |
| `acceptCeiling()` | The refusal override. **Returns the continued run's `Promise<DownloadResult>`**, because the one you were holding has already rejected. Idempotent when not `blocked`. |
| `pause()` / `resume()` | Cooperative, at row-group boundaries. |
| `cancel(reason?)` | Aborts reads, aborts the writer and sink, removes the partial file for a filesystem sink we created, and resolves once settled. |

Events: `state`, `estimate`, `ceiling` (once, before `blocked`), `progress`,
`warning`, `done`, `error`.

`Progress` phases: `planning`, `pruning`, `reading` (with `rowGroupsDone`,
`rowGroupsTotal`, `bytesRead`, `rowsScanned`, `rowsMatched`, `requests`),
`writing`, `finalizing`.

`DownloadResult`: `{ rows, bytes, format, filename, elapsedMs, requests,
readBytes, sink, estimate, truncated, attribution }`. `sink` is
`{ kind: 'memory', chunks }`, `{ kind: 'blob', blob }`,
`{ kind: 'filesystem', handle }` or `{ kind: 'stream' }`.

### The ceiling: refuse, then decide

A breach **rejects**; it does not wait. The rejection carries the estimate,
so awaiting `result` alone is a safe way to drive a download.

```js
// (1) Blocked: `result` rejects with CeilingExceededError.
const blocked = download(dataset, area, filter, output, { sink: memorySink(), ceiling: { rows: 10 } });
try {
  await blocked.result;
} catch (err) {
  err.code;                           // 'CEILING_EXCEEDED'
  err.context.breaches;               // ['rows']
  err.context.estimate.rows.max;      // 795 -- the whole Estimate is here
  blocked.state;                      // 'blocked' -- still decidable
}
await blocked.estimate;               // also still resolves, if you prefer that shape
await blocked.cancel('too big');
blocked.state;                        // 'cancelled'

// (2) Accepted from the event -- the auditable override. `acceptCeiling()`
//     returns the CONTINUED run's promise, because the one above is settled.
const accepted = download(dataset, area, filter, output, { sink: memorySink(), ceiling: { rows: 10 } });
const continued = await new Promise((r) => accepted.on('ceiling', () => r(accepted.acceptCeiling())));
continued.rows;                       // 769
(await accepted.result).rows;         // 769 -- `result` now returns that same promise

// (3) Pre-accepted, when the caller already decided: never blocks.
const pre = download(dataset, area, filter, output, { sink: memorySink(), ceiling: { rows: 10 }, acceptCeiling: true });
(await pre.result).rows;              // 769
```

Two consequences worth knowing:

- **A promise captured before the breach stays rejected.** Promises settle
  once, and the run does not end at a breach — so `result` is a getter over
  a per-run deferred, and you re-read it (or use `acceptCeiling()`'s return
  value) after accepting.
- **Declining does not re-settle it.** `cancel()` while `blocked` moves
  `state` to `'cancelled'` but leaves the promise rejected with the
  `CEILING_EXCEEDED` it was already given, rather than switching error codes
  underneath a caller who is holding it. Read `state`, or the `state` event,
  for the decision.

*Until 2026-11-12 this section documented the opposite — a blocked handle's
`result` never settled at all, and this README told automated callers to
inspect `handle.estimate` first to avoid deadlocking. That rule is gone.*

**A save dialog can appear moments before a refusal.** `effectiveCeiling`
needs the real sink kind (`blob` vs `filesystem` vs `memory` change the
number — see below), so `download()` now resolves/opens the sink —
including `autoSink`'s `showSaveFilePicker` — *before* the ceiling gate, not
after. A caller can see the picker, choose a file, and immediately get
`CEILING_EXCEEDED`. Mitigation: call `estimate()` with the same `output`
first and confirm before calling `download()` at all, so `download()`'s own
gate is only ever reached on a plan already approved.

`CeilingExceededError.context.suggestedFormats` lists other registered
formats whose own `effectiveCeiling` would fit this exact plan (`[]` when
none do). It is computed by running each candidate's synchronous
`estimateBytes` against the breaching plan and comparing it to *that*
candidate's own ceiling — never the breaching format's bytes against
another format's limit. It never names `parquet-raw`: that descriptor has
no `estimateBytes` (its size comes from file metadata, not a schema+rows
model), so the comparison loop skips it; a breach on the raw path itself
reports `suggestedFormats: []` outright, since no candidate loop runs there
at all. Don't read either list as exhaustive — call `formats()` directly if
an unusual format might actually serve the request.

### The ceiling: derived from the format and the sink, not one flat number

Since 2026-11-20, `estimate()`/`download()` compute the ceiling with
`effectiveCeiling({ format, sink, overrides: options.ceiling })` — a format's
own memory cost and the sink it is writing into, not one flat
`outputBytes` for every format. `defaultCeiling()` is **unchanged** (kept for
any existing caller that built on its flat shape directly) but is no longer
what the public functions use.

Flat limits, the same for every format (raised from `defaultCeiling()`'s
values now that `outputBytes` carries its own weight):

| limit | default |
|---|---|
| `rows` | 50,000,000 |
| `readBytes` | 64 GiB |
| `files` | 10,000 |
| `blobBytes` | 256 MiB — the budget for a streaming format's `outputBytes` on a `blob` sink, or when `sink` is not yet known, AND the clamp on a buffering format's `memoryBudget / memoryFactor` derivation on that same sink kind (never on `memory` or `filesystem`). |

`outputBytes` is derived from `memoryFactorOf(format)` — `format.capabilities.memoryFactor`,
read without needing the format's `load()` to have run, defaulting to `0` for
a `streaming` format and `3` otherwise:

- **`memoryFactor === 0`** (streaming — `geojson`, `geoparquet`, `parquet-raw`): the format
  holds nothing of its own, so `outputBytes` is the 1 TiB sentinel
  `UNBOUNDED_BYTES` on a disk-backed (`filesystem`) sink or a `memory` sink,
  and `blobBytes` on a `blob` sink or `sink: null` (not yet created — the
  conservative choice when the real sink isn't known).
- **`memoryFactor > 0`** (buffering — `@cngeo/format-gpkg`'s `gpkg` declares
  `2.9`; `geoparquet` declared `2` until it began streaming): `outputBytes = Math.floor(memoryBudget / memoryFactor)`,
  where `memoryBudget` defaults to **1 GiB** (`MEMORY_BUDGET_DEFAULT`) —
  because the cost (row arrays, a wasm heap, an export copy) is spent
  inside the writer itself, not wherever the bytes land, this derivation
  itself does not vary by sink kind. **But a `blob` sink (or `sink: null`,
  the same conservative treatment as the streaming case above) additionally
  clamps that number to `blobBytes`** (`Math.min(derived, blobBytes)`):
  `blobSink` genuinely refuses to write above 256 MiB regardless of what a
  format's memory factor would otherwise allow (`SINK_QUOTA_EXCEEDED` in
  `sinks.js`), so `gpkg` (~341 MiB derived) would otherwise pass the gate
  only to die at the sink's own
  write-time limit, with no `suggestedFormats` on that late failure. A
  `filesystem` sink is not clamped — it has no 256 MiB limit to predict.

**The `memory`-sink exemption applies only when `memoryFactor === 0`, and
only to `blobBytes` — never to a buffering format's own derivation.** A
buffering format is `memoryBudget / memoryFactor` on a `memorySink` exactly
as on any other sink, with **no** `blobBytes` clamp there either — it is not
a loophole, because the format's own buffering cost doesn't care where the
output ends up, and `memorySink` is this package's own test/advanced sink
with no real write-time cap to predict. (An earlier draft of this
derivation waived the budget for *any* format on a memory sink, which left
`gpkg` unbounded there; fixed before release.)

**`capabilities.maxOutputBytes` narrows either derivation.** It is a limit
the *format* imposes rather than one its writer's memory implies, and the
two are different questions: `@cngeo/format-shapefile` declares **2 GiB**,
because `.shx` stores byte offsets as signed int32 counts of 16-bit words
and `.shp`/`.dbf` stop being reliably readable around there — true however
much memory is going spare, and true on a server streaming straight to
disk. Before it existed, a format with a hard limit had to express it as a
memory factor, which both refused downloads that would have been fine and
gave the wrong reason for the ones it refused. `maxOutputBytesOf(format)`
reads it; a non-number, zero or negative value is ignored rather than
trusted into a zero-byte ceiling.

An explicit `overrides.outputBytes` (i.e. `options.ceiling.outputBytes`)
always wins over every derivation above, `maxOutputBytes` included. Import
`effectiveCeiling`, `memoryFactorOf`, `maxOutputBytesOf`,
`UNBOUNDED_BYTES`, `MEMORY_BUDGET_DEFAULT` to compute the same numbers a UI
would show before calling `download()`.

### `downloadRequest(request, area, options?) => DownloadHandle`

Runs a serialized `DownloadRequest`. An inline `filter.area` (an
`AreaDocument`) is used; `{ ref: 'area' }` defers to the `area` argument.

```js
import { toAreaDocument } from '@cngeo/spec';

const request = {
  spec: 'cng-request/1.0',
  dataset,
  filter: { ...filter, area: toAreaDocument(area), limit: 25 },
  output: { spec: 'cng-output/1.0', format: 'geojson', filename: 'fields.geojson' },
  generator: { name: 'my-app', version: '1.0.0', at: new Date().toISOString() },
};

const result = await downloadRequest(request, null, { sink: memorySink() }).result;
result.rows;        // 25
result.truncated;   // true -- `limit` bound
```

### `queryRows(dataset, area, filter, options?) => Promise<{ rows, truncated, plan }>`

The same resolve → prune → read pipeline as `download()`, with the matched
rows handed back as objects instead of written to a file. It is what a
search calls.

```js
import { queryRows, createPlanCache } from '@cngeo/extract-core';

const cache = createPlanCache();                 // keep it for the session
const { rows, truncated, plan } = await queryRows(dataset, area, filter, {
  cache,
  geometry: 'geojson',                           // 'geojson' (default) | 'wkb' | 'none'
  onPlan: (plan) => show(plan.rowGroups, plan.prune),
  onRows: (rows) => append(rows),                // per row group, in file order; awaited
  signal,
});
rows[0];            // { id: '…', datetime: '…', 'eo:cloud_cover': 3.2, geometry: { type: 'Polygon', … } }
plan.rowGroups;     // { total: 825, selected: 27 }
```

- A row holds the **output** columns; `filter.columns` projects exactly as it
  does for a download. `BigInt` values are coerced — to a number when that is
  exact, otherwise to a decimal string — so a row always survives
  `JSON.stringify`.
- `geometry: 'none'` leaves the geometry out, and does not read it unless the
  spatial filter needs it. `'wkb'` returns what the file holds.
- `filter.limit` is honoured and `truncated` reports it. There is **no
  ceiling** here — there is no output file to size — so bound a query with
  `limit`, and read `plan.rowGroups.selected` before deciding it is worth
  the wait. (`plan.requests` is what `estimate()`
  reports, and it is now the real range count -- one per run of nearby column
  chunks, about four per row group on Sentinel-2's item table -- not one per
  row group.)
- Cancelling rejects with `CANCELLED`.
- **With no area, a row with no geometry is returned like any other.** There
  is no spatial filter then, and an index of mixed things — a catalog index
  holds catalogs and non-spatial tables beside its maps — would otherwise
  lose them. With an area such a row is left out: it has no place to be in
  it. (A download still leaves out a row with no geometry either way.)
- `requestTimeoutMs` abandons a row read that has not finished — headers and
  body — in that time; it is then made again (`readRetries`). Off by default,
  and deliberately not offered as a default for downloads: the limit covers
  the whole response, so a large read on a slow connection would trip it.
  Set it when the reads are known to be small, as a search's are.
- `options.deliveryOrder: 'completion'` (default `'file'`) hands each row
  group's batch to `onRows`/`onProgress` the moment ITS OWN read finishes,
  instead of holding it for a strictly-earlier row group that is still
  being read — the fix behind `ImagerySearch`'s "first scenes" latency,
  which sets it. A search sorts its own results and has no use for file
  order; a download keeps `'file'`, the default, because a written file's
  row order has to be stable (AGENTS.md pitfall 9). One real consequence:
  with `'completion'`, `filter.limit`'s cutoff is by *completion* order —
  "the first `limit` matches found, in whichever order their row groups
  finished" — not file order. See `engine-hyparquet.js`'s module doc
  comment for the full reasoning.

### `describeDataset(dataset, options?) => Promise<{ dataset, parts, columns, table }>`

What is worth knowing before the first query, paid for once: the **resolved**
descriptor (pass it to `queryRows` so a `portolan-collection` is not fetched
again by every query), how many files it is made of, and — for a single-file
dataset — its real top-level columns, `[{ name, struct, fields? }]`, read
from the footer. With `options.cache`, the listing and the footer land in the
cache, so the first query does not pay for them again.

A partitioned dataset's footers are per part and can be megabytes each, so
`columns` is `null` there unless `options.schema: true` asks for the first
part's. `options.schema: false` never reads a footer.

With `options.columns` — what the queries this is preparing for will ask for
— the one metadata read may be the part's [published
index](#a-published-index-of-a-parquet-footer-cng-pqidx10) rather than its
footer. **This needs a descriptor that declares `table.columns`**: without
one, `projectionFor` has nothing to derive a projection from and returns
`null`, so an index is never even considered and the footer is read exactly
as if `options.columns` had been omitted -- true today of every single-file
`@cngeo/stac` imagery profile, whose dataset declares no `table` at all.
`columns` then describes what the FILE holds, from the index's
`coverage.file_columns`, never the index's pruned schema; those entries carry
a `name` and no `struct`, because an index says which columns exist and not
how they are encoded. **Treat a missing `struct` as "not known", never as
`false`.**

### `warmParts(dataset, window?, options?) => Promise<{ parts, warmed }>`

`describeDataset` lists a partitioned dataset's parts without reading any of
their footers — blindly opening every one of Sentinel-2's twelve years would
cost more than the thing it is meant to save. Once the WINDOW a query will
actually use is known (a search panel's date fields, say), `warmParts` opens
just the footer(s) that window selects, so a later `queryRows()`/`estimate()`/
`download()` call with that exact window finds them already in
`options.cache` and pays for row reads only.

```js
const cache = createPlanCache();
await warmParts(dataset, { time: { start: '2025-06-01T00:00:00Z', end: '2025-07-01T00:00:00Z' } }, { fetch, cache });
// later, with the SAME cache and the SAME window:
const result = await queryRows(dataset, area, filter, { fetch, cache });   // pays for rows only
```

- With no `window` (or one with neither `area` nor `time`), nothing beyond
  the listing itself is opened — this is the "do not warm every part
  blindly" guarantee, not an oversight.
- A dataset of one part needs no warming: its footer is read by the first
  real query regardless.
- A part whose footer fails to open here (a timeout, a transient 5xx) is not
  fatal and is not retried by this function — it simply is not in the cache
  afterwards, so the query that actually needs it reads the footer itself.
  Nothing `warmParts` does ever rejects.
- Without `options.cache`, calling this is wasted work: nothing it opens is
  kept for anything to reuse.
- `options.columns` — the columns the query this is warming for will ask for
  — is what lets it open a part's [published
  index](#a-published-index-of-a-parquet-footer-cng-pqidx10) instead of its
  footer when one covers that projection. Omit it and footers are warmed, as
  they always were.

### A published index of a parquet footer (`cng-pqidx/1.0`)

A wide parquet file's footer is disproportionately large, and nothing a
client does can overlap reading it: the 2025 Sentinel-2 part is 6.31 GB with
a **7,915,056-byte footer**, read as three sequential requests. A publisher
can instead publish a small JSON document beside the file carrying just the
slice of that footer a range-reading client needs — the column-chunk byte
ranges and the per-row-group statistics that decide which row groups to read
at all. The format is `spec-draft/parquet-sidecar.md`; the real index for the
nine columns an imagery search reads is **403,399 bytes**, one request.

Nothing is guessed and nothing is speculative: a part uses an index only
where one is declared (see [Partition enumeration](#partition-enumeration)),
and a dataset that declares none makes exactly the requests it always made.

The invariant, and the thing the tests defend: **with an index, the ROWS
returned are always identical to the footer path's.** `prune`, `rows`,
`readBytes`, `rowGroups` and `columns` are identical too only when the
index carries the same statistics as the footer for the columns the query
actually uses — a publisher may narrow `--stats` to fewer columns, in which
case pruning through the index is correspondingly weaker (more row groups
read, a `no-statistics` warning the footer path would not raise), and
`readBytes`/`rows` could trip a ceiling the footer path would pass.
`metadataSource` and the request log are what differ when nothing was
narrowed.

```js
const est = await estimate(dataset, area, filter, { fetch, cache });
est.metadataSource;   // 'index'
est.warnings;         // 'index-unusable' / 'index-partial' when one was found and NOT used
```

What it costs you to know:

- **An index is used only when the plan's projection is already known** —
  that is, when the descriptor declares `table.columns`. Without that, the
  table itself is inferred from the file's schema, and inferring it from an
  index's *pruned* schema could change the answer. An index makes a known
  plan cheaper; it never decides what the plan is.
- **An index that does not cover every column the plan reads is not used.**
  The footer is read and `index-partial` names the missing columns. A mixed
  workload against one part (a 9-column search, then a download of all 57)
  therefore pays the index once and the footer once.
- **A missing statistic degrades pruning, never correctness, and never
  triggers a footer read.** A `where` or time filter on a column the index
  carries no statistics for keeps every row group it cannot decide and
  raises the existing `no-statistics`: reading 7.9 MB to prune better is the
  wrong trade, and the publisher expressed a preference by not carrying it.
- **An index may be served from another host than the file** — its offsets
  are absolute — which is what makes it testable before a publisher
  republishes anything.
- **`est.readBytes` stays `exact: true` either way.** It is the summed
  `total_compressed_size` (column-chunk byte ranges), which every index
  carries regardless of `coverage.statistics` or the `uncompressed` field.
  What an index built without `uncompressed` (`--no-uncompressed`) degrades
  is `est.outputBytes`'s MODEL: with no per-row uncompressed-geometry figure
  to go on, a format's `estimateBytes` falls back to its generic per-row
  constant — the same fallback used when a dataset's geometry column has no
  chunks at all — rather than (as a past bug here did) reading the missing
  figure as zero and modelling an empty geometry.
- **`est.requests` is unchanged**: one metadata request per part either way.
  The win is bytes and latency, not request depth.
- **An index is bound to the file it describes** by the byte length and
  `Last-Modified` it declares, and every range read checks that binding for
  free, exactly as a kept footer's is checked. A file rewritten since the
  index was generated fails the first row read as a retryable
  `DATASET_UNRESOLVED` with `context.reason: 'index-stale'` and the index's
  URL — and the index is then distrusted for the rest of the cache's window,
  so the retry takes the footer path rather than rebuilding the same wrong
  plan. **An `estimate()` reads no rows, so it never reaches that check**: an
  index-built estimate is as trustworthy as its index, which is what
  `metadataSource` is there to tell you.
- `describeDataset` and `warmParts` take `options.columns` — what the queries
  they are preparing for will ask for — and open whichever of index or footer
  those queries will actually use. Warming the other one is worse than not
  warming: the query pays for its own anyway.

### `createPlanCache(options?) => PlanCache`

Planning learns which files a dataset is made of and what is in each file's
footer, and without a cache it learns both again on every call: measured on
Sentinel-2, 13 listing requests and a 7.9 MB footer before each search read a
row. Pass one cache as `options.cache` to `queryRows()` and `estimate()` and
both are kept. With none, nothing changes.

```js
const cache = createPlanCache({ maxAgeMs: 600_000, loadTimeoutMs: 120_000, maxEntries: 64 });   // the defaults
cache.stats();          // { partListings, footers, hits, misses }
cache.evict(url);       // forget one file's footer
cache.evictParts(key);  // forget one part listing (`plan.partsKey`, from partListingKey())
cache.clear();
```

- It holds metadata only — part lists and decoded footers — never rows.
- **It is bounded** (`maxEntries`, `PLAN_CACHE_MAX_ENTRIES` = 64 each for part
  listings and footers; `0` for no bound). An age alone frees nothing: an
  entry nobody asks for again is held until someone does, and one decoded
  Sentinel-2 footer is ~8 MB. Past the bound the least recently *used* entry
  goes (a hit counts as a use), expired entries first, and never one whose
  load is still in flight — that one is shared, and dropping it would send
  the next caller to the network for something already on its way. 64 is well
  above the parts of the dataset in front of a user (FIRMS: 27 files;
  Sentinel-2: 12) plus a few datasets they moved through, so the hit rate is
  unaffected.
- Concurrent plans share one load. A failed load is not kept.
- A cached footer costs **no** request, not even a `HEAD`.
- A load runs without the caller's abort signal: a search superseded
  mid-plan leaves its footers for the search that superseded it. The
  superseded caller is still released at once, with `CANCELLED`.
- **A load has a time limit** (`loadTimeoutMs`, 2 minutes; `0` for none).
  Because a load is shared and no caller can cancel it, a request that never
  answers would otherwise sit in the cache as a promise that never settles,
  handed to every later caller. Past the limit its requests are dropped and
  it fails as a retryable `NETWORK` error, `context.reason: 'timeout'` — and,
  being a failure, is not kept.
- **Published files get rewritten.** Every range read made against a kept
  footer checks two things the response says about the file: its current
  size (`Content-Range`) and its `Last-Modified`, against what was seen when
  the footer was read. If either differs, the footer is dropped and the read
  fails as a retryable `DATASET_UNRESOLVED` with
  `context.reason: 'file-changed'`, before a byte is decoded. `queryRows()`
  then re-plans once by itself, provided it has delivered no rows yet.
  - A browser script can always read `Last-Modified`. It can read
    `Content-Range` only where the host exposes it
    (`Access-Control-Expose-Headers`: source.coop sends `*`, GitHub Pages
    sends nothing).
  - Where a host shows neither, nothing can tell. So a `queryRows()` that
    fails while reading also drops the footers it used **and the part listing
    they came from**: a file rewritten under a kept footer is exactly when a
    dataset's set of parts may have changed too, and re-planning from the
    same kept list would plan over the old files again.
- A source that lists its own `parts` is never cached: it costs nothing to
  enumerate and has nothing to key on. Neither is one whose identity cannot
  be stated — `partListingKey()` is `null` for a source with no `url`, no
  `urls`, no `glob` and no `enumeration`, and an entry no key can tell from
  another dataset's is worse than no entry.

### `resolveDataset(descriptor, options?) => Promise<DatasetDescriptor>`

Turns a `portolan-collection` source into a concrete one. Every other kind is
returned unchanged. The derivation is the design doc's §2.4 table, so the
Python side can implement the same mapping.

```js
const dataset = await resolveDataset({
  spec: 'cng-dataset/1.0',
  id: 'firms-detections',
  source: { kind: 'portolan-collection', url: 'https://data.source.coop/portolan-mirrors/firms-catalog/detections/collection.json' },
});

dataset.source.kind;              // 'hive'
dataset.source.strategy;          // 'temporal'
dataset.source.fileCount;         // 27
dataset.source.keys;              // [{ name: 'year', type: 'int32', description: '…' }]
dataset.source.enumeration;       // { kind: 'stac-items', collectionUrl: '…' }
dataset.table.timeColumn;         // 'acq_datetime'
dataset.table.bbox;               // { kind: 'none' }  -- FIRMS publishes no covering
dataset.table.rowCount;           // 632471436
dataset.attribution[0].license;   // 'CC0-1.0'
dataset.source.glob;              // 's3://portolan-mirrors/…'  <-- see the gotcha
```

A collection that is **not** partitioned, has **no data parquet of its own**,
and publishes its STAC items as one parquet file — a `collection-mirror`
asset, as OpenAerialMap does — resolves to that file,
`{ kind: 'parquet', url }`: its item index is what there is to read. Before
0.4.0 such a collection was reported unsupported. A collection with a `data`
parquet resolves to that, mirror or no mirror, as it always did.

**`options.collectionDocument`**, when given, is used instead of fetching
`descriptor.source.url` — the seam for a caller that already has the
collection JSON in memory (it's what `@cngeo/stac`'s `imageryProfile()` reads
to build a profile, so `ImagerySearch` passes it straight through instead of
fetching it again). When it is *not* given and `resolveDataset` has to fetch
one, the fetched document is written back onto `options.collectionDocument`,
so `planRequest`/`describeDataset` (both of which resolve the dataset and
then enumerate its parts in the same call) forward that same document to a
`stac-items` enumeration instead of fetching the collection a second time.
Before this, a cold search of a hive/`stac-items` collection fetched its
`collection.json` three times over: once by the page, once here, and once
more inside `enumeratePartitions`.

### `descriptorFromCollection(collection, options?)` / `collectionDownloadSupport(collection, options?)`

The same derivation, **synchronous**, on a collection JSON you already have.
`options.baseUrl` is the collection's own URL — relative asset hrefs
(`./cgaz_adm0.parquet`, the Portolan norm) resolve against it.

`collectionDownloadSupport` is the non-throwing form, for a UI that renders
"unsupported" as the *absence* of a widget rather than an error dialog:

```js
collectionDownloadSupport(collection, { baseUrl });
// { supported: true, descriptor: { … } }

collectionDownloadSupport({
  id: 'some-cogs', license: 'CC-BY-4.0',
  assets: { data: { href: './scene.tif', type: 'image/tiff; application=geotiff; profile=cloud-optimized', roles: ['data'] } },
}, { baseUrl: 'https://example.org/c/collection.json' });
// { supported: false, code: 'DATASET_UNSUPPORTED',
//   message: "Downloads aren't supported for raster/zarr data. Found: image/tiff; …" }
```

### Partition enumeration

A browser cannot list an object-storage prefix, so `enumeration` says how to
learn the partition values:

| kind | cost |
|---|---|
| `collection-mirror` | **Preferred** — one small STAC-GeoParquet fetch gives every partition's url, bbox, row count and interval. 1 request. |
| `stac-items` | N requests (concurrency 8, hard cap 200 items), one per `item` link. Hrefs are resolved relative to the collection, and asset hrefs relative to the item. **One item can be several parts**: every asset that is plainly and only data (`roles` is exactly `['data']`) and plainly parquet is a slice of the same table, each with its own `start_datetime`/`end_datetime` when it declares them. Sentinel-2's current year publishes its archive plus a rolling file per month that way, and they hold different scenes. An asset with a further role (`['data', 'aggregate']`) is a different product, not a slice; where nothing qualifies, the first data asset is used, as before. |
| `values` | One JSON array of partition-value tuples. 1 request. |
| `declared` | `PartitionKey.values` inline; the glob is filled by cross product. 0 requests. |
| `bucket-listing` | `?list-type=2&prefix=` against an S3-compatible endpoint. Opt-in; many hosts refuse. |

`enumeratePartitions(source, options?)` and
`partitionPruneCascade(parts, areaBBoxes, time, explicitPartitions)` are
exported for direct use.

Each enumerated part may also carry `indexUrl`: the [published index of its
footer](#a-published-index-of-a-parquet-footer-cng-pqidx10). How a part gets
one, in precedence order — nothing here is ever a speculative request, and
nothing is guessed unless a descriptor opts in:

| where | notes |
|---|---|
| `parts[].indexUrl` | Explicit, and `null` means "there is none, do not look". Enumeration writes it from a STAC item's index asset; you can also write it by hand on a `parquet-set` part. |
| a STAC item asset | `roles` containing `index` (`metadata` beside it keeps other STAC clients off it), bound to its data asset by **`cng:indexes: '<data asset key>'`**, optionally declaring `cng:index_spec: 'cng-pqidx/1.0'`. **Zero extra requests**: the item document is fetched to find the data asset anyway. The binding is required, not inferred from the key — the live 2026 Sentinel-2 item has five assets with `roles: ['data']` and an index beside only one of them. A `collection-mirror` row's `assets` (struct or JSON string) is read the same way. |
| `source.indexes` | `{ '<part url>': '<index url>' }`. The escape hatch for a partitioned source, whose parts you never write yourself, and the way to use the feature against a catalog that declares no indexes yet. |
| `source.indexUrl` | The sibling form, for `kind: 'parquet'` only. Ambiguous for a part set, so ignored there rather than quietly applied to the first part. |
| `source.indexNaming` | An opt-in template filled from the part's URL: `{stem}` (the URL minus its extension), `{name}` (the basename minus its extension), `{parent}` (the last directory segment). **The one mechanism that can 404** — a miss reads the footer and raises `index-unusable` — which is why it is never a default. |

A collection-level `cng:index_spec` is deliberately **not** read as
discovery: a collection cannot say that every part has an index. These
fields live on the source YOU hand in, and `resolveDataset` carries them
onto the source it derives from a `portolan-collection`.

### Formats

| | id | ext | media type | streaming | options |
|---|---|---|---|---|---|
| built in | `geojson` | `.geojson` | `application/geo+json` | **yes** | `precision` (7), `newlineDelimited` (false → RFC 8142 sequences), `featureIdColumn` |
| built in | `geoparquet` | `.parquet` | `application/vnd.apache.parquet` | yes | `compression` (`'snappy'`), `rowGroupSize` (50,000), `rowGroupBytes` (64 MiB), `writeCovering` (true) |
| built in | `parquet-raw` | `.parquet` (or `.zip`, multi-file) | `application/vnd.apache.parquet` (`application/zip` for the multi-file case) | **yes** | none — see "Raw GeoParquet passthrough" below |

#### `estimateBytes(schema, rows, ctx?)` — the output-size model

```ts
estimateBytes(
  schema: readonly ColumnDescriptor[],
  rows: Bounded,
  ctx?: { avgGeometryBytes: number | null; geometryColumn: string },
): Bounded;
```

The third argument is **additive**: a plugin that ignores it, or a caller
invoking `estimateBytes(schema, rows)` with two arguments, keeps working and
falls back to that format's old constant-geometry model. `avgGeometryBytes` is
the average **uncompressed** bytes per row of the geometry column, derived from
footer statistics alone at estimate time, so the estimate stays metadata-only.
Uncompressed on purpose: what an output format expands from is the decoded WKB,
not whatever codec the source file used — zstd-19 WKB and raw WKB produce
identical GeoJSON. Each format then applies its own measured expansion factor
(GeoJSON ~1.55x WKB, CSV's WKT ~2.4x, GeoParquet's recompressed WKB well under
1x).

**Why it exists.** Every model counted attribute columns only and assumed a
small fixed constant for geometry. On boundary data that is wrong by orders of
magnitude, because geometry *is* the row. Modelled ÷ actual, measured against
three real datasets (ratios: 1.00 is perfect, below 1 under-estimates):

| dataset | format | actual written | before | after |
|---|---|---|---|---|
| CGAZ ADM0 display, 218 rows | geojson | 12,379,597 | 0.006 | **1.01** |
| | csv | 19,217,657 | 0.001 | **1.01** |
| | geoparquet | 8,044,920 | 0.003 | **1.01** |
| | esrijson | 19,728,426 | 0.003 | **1.01** |
| | shapefile | 8,115,740 | 0.007 | **1.00** |
| FTW Liechtenstein, 795 rows | geojson | 963,287 | 0.24 | **1.05** |
| | csv | 1,423,923 | 0.06 | **1.03** |
| | geoparquet | 199,790 | 0.36 | 3.08 |
| | esrijson | 1,500,215 | 0.14 | **1.02** |
| | shapefile | 748,985 | 0.22 | **1.08** |
| CGAZ ADM1 display, 400 rows | geojson | 6,860,896 | 0.019 | 0.41 |
| | csv | 10,465,804 | 0.005 | 0.41 |
| | geoparquet | 4,356,586 | 0.009 | 0.41 |
| | esrijson | 10,762,831 | 0.011 | 0.41 |
| | shapefile | 4,465,938 | 0.022 | 0.43 |

**Two honest residuals**, both visible above and neither hidden:

- **CGAZ ADM1 under-estimates by ~2.4x for every format.** The expansion factor
  is not actually constant — it depends on how many decimal digits each
  coordinate needs, and ADM1's display geometries measure 3.8x WKB as GeoJSON
  where ADM0's measure 1.5x. A single per-format multiplier cannot be right for
  both. Under-estimating is the dangerous direction for a ceiling, so this is a
  known gap, not a rounding quibble.
- **GeoParquet over-estimates by ~3x on FTW.** The model expands from
  *uncompressed* source WKB, but GeoParquet output is recompressed; when the
  source happens to be denser than the output's codec achieves, the model is
  high. Over-estimating only costs a spurious ceiling prompt.

Both are a large improvement on "geometry contributes 220 bytes a row". Before,
a 19 MB CSV modelled as 26 kB could never trip an `outputBytes` ceiling at all,
which made the ceiling decorative on exactly the datasets it exists for.

**A floor, for the case where none of that applies.** When
`avgGeometryBytes` is `null` — the footer carries no size for the geometry
column — every format falls back to its flat per-row constant, and that is
the same decorative guess as before (measured on a real CSV download: 134 kB
modelled against 618 kB written). So when geometry is in the output *and*
there is no `avgGeometryBytes`, `outputBytes` is floored by the generic
model, which derives bytes per row from `readBytes` — the exact compressed
size of the chunks this plan will read, geometry included — times 1.6.
Narrow on purpose: a plan whose footer *did* report the figure keeps the
format's own measured expansion factor, and a `dropGeometry` request is
never floored by bytes it will not write. The clamp sets `exact: false`,
since a clamped number is not a measurement of anything.

Two registration shapes:

- **`registerFormat(plugin)`** — eager. You hand over a ready `FormatPlugin`.
  This is what the two built-ins use.
- **`registerLazyFormat(descriptor)`** — deferred. You hand over a small static
  descriptor (`id`, `label`, `extension`, `mediaType`, `streaming`,
  `capabilities`, `approxBytes`, a pure `estimateBytes`) plus
  `load() => Promise<FormatPlugin>`. The heavy part is fetched on first use,
  **but its weight is listed before that happens** — so a format picker can
  render "GeoPackage (+~480 KB)" and only pay for it if the user picks it.

`formats()` lists both kinds and **never triggers a `load()`**. It returns
descriptor-shaped objects, not plugins: `{ id, label, extension, mediaType,
streaming, capabilities, lazy, loadState }`, where a lazy entry also carries
`approxBytes` and a `loadState` of `'idle' | 'loading' | 'loaded' | 'failed'`.

| export | notes |
|---|---|
| `formats()` | List everything registered, for a picker. No side effects. |
| `getFormat(id)` | Synchronous. An eager plugin, or a lazy one already loaded; `undefined` for a lazy format not yet loaded — it deliberately never triggers `load()`. |
| `resolveFormat(id)` | `Promise<FormatPlugin \| undefined>`. The one place `load()` is called, at most once per id per page; concurrent calls share the in-flight promise. `download()` awaits this. |
| `formatLoadState(id)` | `'idle' \| 'loading' \| 'loaded' \| 'failed' \| 'unknown'`. |
| `onFormatState(handler)` | `=> unsubscribe`. **Push, not poll.** Fires `{ id, state }` on every registration and every lazy-load transition, so a picker can re-read `formats()` when something actually changes. |

`formats()` and `formatLoadState()` are pull-only, and a lazy format's state
moves asynchronously underneath a UI that has already rendered — so without
`onFormatState` a format picker has to poll (the portolan-browser
integration was bumping a reactivity counter to force a re-read, which is
what prompted adding this). Handlers run synchronously in registration
order; one that throws is swallowed, so a broken subscriber cannot fail the
registration or `load()` that triggered it:

```js
import { onFormatState, formats } from '@cngeo/extract-core';

const off = onFormatState(({ id, state }) => {
  render(formats());                  // 'idle' | 'loading' | 'loaded' | 'failed'
});
// ... later
off();
```

A `load()` may resolve to the plugin, an ESM module whose `default` is the
plugin or a zero-arg factory, or a factory directly — all are normalized.
A failing `load()` throws `FORMAT_LOAD_FAILED` (carrying `context.approxBytes`
and the original error as `cause`) and leaves the id re-attemptable rather than
caching a permanent rejection.

An id that was never registered at all fails with `FORMAT_UNAVAILABLE` naming
it. **Deferred loading does not relax the zero-build rule:** a plugin's
`load()` is documented to `import()` an *exact pinned absolute CDN URL*, never
a bare specifier — the rule was always "no bare specifiers" (which need a
bundler or a host-maintained import map), not "no dynamic imports".

The GeoParquet writer hand-builds GeoParquet 1.1 `geo` metadata and, by
default, a bbox covering — so the output is itself prunable:

```js
const sink = memorySink();
await download(dataset, area, filter,
  { spec: 'cng-output/1.0', format: 'geoparquet', filename: 'fields.parquet' },
  { sink }).result;

const bytes = Buffer.concat(sink.chunks.map(Buffer.from));
const meta = hyparquet.parquetMetadata(bytes.buffer);
Number(meta.num_rows);                               // 769
meta.schema.slice(1).map((s) => s.name);
// ['id', 'confidence', 'geometry', 'bbox_xmin', 'bbox_ymin', 'bbox_xmax', 'bbox_ymax']
const geo = JSON.parse(meta.key_value_metadata.find((kv) => kv.key === 'geo').value);
geo.version;                                         // '1.1.0'
geo.columns.geometry.covering.bbox.xmin;             // ['bbox_xmin']
```

**zstd is refused, not silently downgraded:**

```js
download(dataset, area, filter,
  { spec: 'cng-output/1.0', format: 'geoparquet', options: { compression: 'zstd' } },
  { sink: memorySink() }).result;
// rejects CngError { code: 'FORMAT_CAPABILITY' }
```

`hyparquet-compressors` is decompress-only; there is no pure-JS zstd
*compressor* among this package's dependencies. Use `'snappy'` (the default) or
`'none'`. The design doc defaults to zstd; that is not achievable today, and
guessing would produce a file that claims a codec it did not use.

### Raw GeoParquet passthrough (`parquet-raw`)

`output.format: 'parquet-raw'` is not a decode-and-re-encode format like the
two above — it streams the **original published parquet bytes** straight
through: one selected file verbatim, never zipped even for a share-alike
license ("just get people the file"), or several files plus a generated
`ATTRIBUTION.txt` streamed into a zip64 archive when more than one survives
pruning. Nothing is read beyond the HTTP response bodies themselves: no
footer, no row group, no row-level filter.

Supported `dataset.source.kind`: `parquet`, `parquet-set`, `hive`,
`stac-geoparquet`. Not `portolan-collection` directly — call `resolveDataset()`
first, same as every other recipe. Only whole-file pruning runs (the
existing partition/time/bbox stages against a file's own declared metadata),
and `area.bboxes` is what gets compared, never the signed, antimeridian-
wrapping `area.bbox`.

```js
import { estimate, download, memorySink } from '@cngeo/extract-core';

const output = { spec: 'cng-output/1.0', format: 'parquet-raw' };
const est = await estimate(dataset, area, filter, { output });
est.rowGroups;   // { total: 0, selected: 0 } -- none is ever examined
est.columns;     // [] -- no projection; every column of every file passes through
est.rows;        // null when any selected file has no declared rowCount (the common
                // case for STAC-sourced parts) -- an honest unknown, not a model

const handle = download(dataset, area, filter, output, { sink: memorySink() });
const result = await handle.result;
result.bytes;    // the ORIGINAL file's byte count, for a single selected file
```

Zero matching files throws `FILTER_NO_MATCH`, not an empty result — there is
no "0 rows, still a valid file" state on this path.

Because nothing is decoded, `outputBytes`/`readBytes` can be **exact**
instead of modeled — the reason this path exists — but only when every
selected file's size is resolvable (its own declared `bytes`, else one
`HEAD` per sizeless file, never allowed to throw). When at least one size is
unknown: the reported `Bounded` keeps `max: Infinity` and `exact: false` (an
honest upper bound, never a guess), but the ceiling's `outputBytes`/
`readBytes` breach checks are judged against the sum of **known** sizes
only, so an unknown size alone can never manufacture a breach — a deliberate
choice (warn, then always proceed) over the alternative (warn, then require
explicit acceptance), because every STAC-sourced file publishes no size at
all and that is the common case this path serves, not an edge case. `files`
(the file count) is the one ceiling dimension that stays a hard backstop
regardless of size knowledge. See the warning codes above
(`raw-size-unknown`, `raw-no-pruning`, `raw-passthrough-unfiltered`).

`estimate()` (the public one, from this package's `index.js`) routes
`output.format === 'parquet-raw'` to `planRaw`/`rawEstimate` (both exported)
instead of the normal decode-path `estimate()`, and reads **no parquet
footers at all** — routing matters because the normal path would otherwise
both throw (`rawFormatDescriptor` deliberately has no `estimateBytes`) and,
even without the throw, do exactly the footer reads this path exists to
avoid. `estimate` imported directly from `src/estimate.js` (as that module's
own unit tests do) does **not** route; only this package's public entry
point does.

`parquet-raw` is registered (so `formats()` lists it) but never resolved
into the normal decode pipeline — `download()` branches to the raw path on
`output.format === RAW_FORMAT_ID` before any `getFormat()`/`resolveFormat()`
call. It is also never a `CeilingExceededError.context.suggestedFormats`
candidate for a *different* format's breach, because it has no
`estimateBytes` to compare; a breach on the raw path's own ceiling reports
`suggestedFormats: []` outright.

**The `blobSink` fallback caps a raw download at 256 MiB, and this cannot
always be predicted up front.** `parquet-raw` has `memoryFactor: 0`
(streaming), so `effectiveCeiling` already derives the right number — see
"Format-aware ceilings" above: unbounded on a disk-backed sink, `blobBytes`
(256 MiB) on a memory-backed one. In a browser without the File System
Access API (Firefox, Safari as of this writing), `autoSink` silently falls
back to `blobSink`, so a raw download there is capped at 256 MiB and
refuses above it with `SINK_QUOTA_EXCEEDED`. The one wrinkle is *when* that
refusal arrives: the ceiling can only be evaluated against **known** part
sizes (see above), and the common STAC-sourced case publishes none at all —
so the run starts, streams, and only then dies at 256 MiB, with no up-front
`CEILING_EXCEEDED` to catch first. This is not a bug to route around; it is
the accepted cost of "warn distinctly, always proceed" on an unknown size.
`SINK_QUOTA_EXCEEDED`'s message already names the lever (a filesystem-backed
sink has no such cap).

### Sinks

| export | notes |
|---|---|
| `autoSink({ suggestedName? })` | **The default.** `fileSystemSink` where available, else `blobSink`. Opens the save picker, so **call it from a user gesture**. A dismissed dialog throws `SINK_PERMISSION_DENIED`. |
| `fileSystemSink({ handle, suggestedName?, keepPartial? })` | Streams to disk. Requires a `FileSystemFileHandle` you obtained from `showSaveFilePicker` yourself — this function never opens the picker. Removes the partial file on abort unless `keepPartial`. |
| `blobSink({ maxBytes? })` | Buffers, exposes `.blob`. Over `maxBytes` (256 MiB) → `SINK_QUOTA_EXCEEDED`. |
| `streamSink(stream)` | Wraps a `WritableStream<Uint8Array>` you own. |
| `memorySink()` | Collects `.chunks`. For tests, and for headless automation (no native dialog). |

**The sink lifecycle, if you write your own:** one writable per run —
`open()` once, then exactly one of `close()` or `abort()`. **`close()` is
what commits.** A format plugin writes to the writer `open()` returned and
never closes it; closing is the sink's job, and for `fileSystemSink` it is
the atomic swap-file replace that makes the bytes appear in the user's
file. A sink whose `close()` does nothing produces a zero-byte file while
`DownloadResult.bytes` reports the full size — the format writer really did
hand the bytes over. `open()` twice on one sink throws `SINK_UNSUPPORTED`;
create a sink per download.
(`test/browser/filesystem-sink.verify.mjs` holds this against a real
`FileSystemWritableFileStream`.)

### Rows you already have (`source.kind: 'memory'`)

Every writer here is reachable only through `download()`, and `download()`
normally reads parquet over HTTP. When the rows are already decoded on the
page — a working copy, the table someone is looking at — `createMemoryDataset()`
wraps them as a `DatasetDescriptor`, and `download()` runs over it unchanged:
same handle, same `state`/`progress`/`done` events, same `pause`/`resume`/
`cancel`, same ceiling gate, same sinks, same lazy format registry.

```js
import { createMemoryDataset, download, memorySink } from '@cngeo/extract-core';

const dataset = createMemoryDataset({
  id: 'selection',
  columns: [{ name: 'id', type: 'string' }, { name: 'pop', type: 'int64' }],
  rows: [{ id: 'a', pop: 10 }],                                  // geometry stripped out
  geometries: [{ type: 'Point', coordinates: [-122.6, 45.5] }],  // lon/lat GeoJSON, parallel to rows
  crs: 'lonlat',                                                 // or 'OGC:CRS84'/'EPSG:4326'
});

const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };
const handle = download(dataset, null, filter, { format: 'geojson' }, { sink: memorySink() });
const { rows, requests } = await handle.result;   // 1 row, 0 requests: nothing was fetched
```

Any registered format writes it — `geojson` and `geoparquet` from core,
`gpkg`/`shapefile`/`flatgeobuf`/`csv`/`esrijson` once their plugin is
registered. Nothing in a writer changes: `batch.geometry[i]` is already
documented as "raw WKB bytes **or** an already-decoded GeoJSON object", and
every writer in this project normalizes both.

That is exactly a working copy's own `rows`/`geometries` shape
([the working copy](#the-working-copy)), so `createMemoryDataset(copy)` is
the intended call. A host whose rows carry geometry inline may omit
`geometries`; the geometry is then read from `row[geometryColumn]`, and raw
WKB bytes are accepted there too.

Worth knowing:

- **The descriptor is not serializable.** `source.rows`/`source.geometries`
  are your arrays, by reference — nothing is copied, so wrapping a
  500,000-row copy is free, and in exchange such a descriptor must never go
  into a `DownloadRequest`. Everything that reads a descriptor sees a small
  stand-in instead (`{ kind: 'memory', rowCount }`), which is what
  `requestDigest` is hashed over.
- **`area` and `filter` are applied exactly as on the parquet path** — the
  same spatial test, the same `where[]`, the same `columns` projection and
  `limit`. A host that has already filtered (the normal case: the copy *is*
  the filter's result) passes `area: null` and no `where`, and every row is
  written. This engine assumes nothing either way.
- `readBytes`, `requests` and the pruning stages are all zero/empty, and
  `metadataSource` is `'memory'`. `Estimate.rowGroups` counts the batches
  `onBatch` will fire (`MEMORY_BATCH_ROWS` rows each), which is also the
  granularity of progress events and of a cancel.
- `output.format: 'parquet-raw'` is refused with `FORMAT_CAPABILITY`: raw
  passthrough copies published files, and there are none.
- **`crs` goes through `normalizeDeclaredCrs`, and anything else is taken at
  its word.** Every lon/lat spelling that function accepts — `'lonlat'`,
  `'lon/lat'`, `'longlat'`, `'wgs84'`, `'CRS84'`, `'EPSG:4326'`, the OGC URI
  and URN forms, a quoted `"'EPSG:4326'"`, in any case, or nothing at all —
  becomes `'OGC:CRS84'` and is written by any format. A `crs`
  this package does not recognize is kept as declared — and is then refused
  like any other projected source: `DATASET_CRS_UNSUPPORTED` from
  `download()`'s format gate, or from the planner if an `area` is supplied.
  Rows a map hands over are already lon/lat, so this never fires for them.
- `queryRows()`/`describeDataset()`/`warmParts()` do **not** take a memory
  dataset — they are the remote-read API, and the rows are already in hand.

### Engines

`createHyparquetEngine()` is the default: `id: 'hyparquet'`,
`capabilities: ['bbox', 'intersects']`, and the only one `engines()` lists.
`createMemoryEngine()` (`id: 'memory'`, the same capabilities) is the one
above: `download()` picks it from `dataset.source.kind`, never from the
registry, so it is exported but not registered. An explicit `options.engine`
wins over both. `registerEngine(engine)` / `engines()` add and list.

A filter needing a capability the engine lacks fails with
`FILTER_REQUIRES_ENGINE` **before a byte is fetched**:

```js
requirementsOf({ spatial: { mode: 'intersects' } });                    // []
requirementsOf({ spatial: { mode: 'clip' } });                          // ['exact-clip']
requirementsOf({ spatial: { mode: 'intersects' }, whereSql: { dialect: 'duckdb', fragment: 'x > 1' } });  // ['sql']

await estimate(dataset, area, { ...filter, spatial: { mode: 'clip' } });
// rejects CngError { code: 'FILTER_REQUIRES_ENGINE' }
```

### Predicates and spatial tests, standalone

```js
import { evaluateWhere, evaluatePredicate, getPath, rowMatchesArea } from '@cngeo/extract-core';

const row = { confidence: 0.95, kind: 'field', names: { primary: 'Westfield' }, tags: ['a', 'b'], retired: null };
evaluateWhere([{ col: 'confidence', op: '>=', value: 0.9 }], row);          // true
evaluateWhere([{ col: 'kind', op: 'in', values: ['field', 'orchard'] }], row); // true
evaluateWhere([{ col: 'names.primary', op: 'ilike', value: 'west%' }], row);   // true
evaluateWhere([{ col: 'retired', op: 'is_null' }], row);                       // true
evaluateWhere([{ col: 'confidence', op: 'between', low: 0.9, high: 1 }], row); // true
evaluatePredicate({ op: 'or', args: [
  { col: 'kind', op: '=', value: 'nope' },
  { col: 'confidence', op: '>', value: 0.5 },
] }, row);                                                                      // true

getPath(row, 'names.primary');   // 'Westfield'
getPath(row, 'tags[1]');         // 'b'
getPath(row, 'nothing.here');    // undefined

// The row-level spatial test: bbox prune first, then the exact geometry test.
const triangle = { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [0, 10], [0, 0]]] };
const areaLike = { bboxes: [[0, 0, 10, 10]], filterGeometry: triangle };
rowMatchesArea({ featureBBox: [9, 9, 9.5, 9.5], featureGeometry: { type: 'Point', coordinates: [9.2, 9.2] } },
  areaLike, { mode: 'intersects' });      // false -- in the bbox, outside the triangle
rowMatchesArea({ featureBBox: [9, 9, 9.5, 9.5] }, areaLike, { mode: 'bbox' });   // true
rowMatchesArea({ featureBBox: [50, 50, 51, 51] }, areaLike, { mode: 'intersects' }); // false
```

Operators: `=`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not_in`, `between`,
`is_null`, `is_not_null`, `like`, `ilike`, `not_like`, plus `and` / `or` /
`not` nodes. `where[]` entries are ANDed. `col` may be a dotted path into a
struct with `[n]` list subscripts; a path through a MAP is unvalidatable and is
passed through unchecked.

### The condition model, re-exported

A reader's query as editable rows, compiled into the `where` / `area` /
`spatial` of a `FilterSpec`. It lives in
[`@cngeo/spec`](../spec/README.md#the-condition-model) — pure functions, no
I/O, and reachable from `@cngeo/maplibre`, which does not depend on this
package — and is re-exported here, the way `CngError` is, so a consumer that
knows only this package imports it from one place.

```js
import { columnsFromParquetSchema, filterableColumns, filterFromConditions, queryRows } from '@cngeo/extract-core';

const columns = filterableColumns(columnsFromParquetSchema(metadata, { geometryColumn: 'geometry' }));
const { filter, area } = filterFromConditions(
  [{ column: 'confidence', kind: 'number', op: 'gte', value: '98' }],
  { bbox: covering, geometryColumn: 'geometry', limit: 200 },
);
const { rows, plan } = await queryRows(dataset, area, filter, { geometry: 'geojson' });
```

Everything the conditions compile to is an ordinary `Predicate`, so
`prune.js` pushes it down to row-group statistics before a row is read —
which a SQL fragment run over already-decoded rows could not do.

`OPERATORS`, `OPERATORS_BY_KIND`, `CONDITION_KINDS`, `CONDITION_ERROR_NUMBER`,
`CONDITION_ERROR_DATE`, `CONDITION_ERROR_BBOX`, `columnKind`,
`sridGeometryColumns`, `filterableColumns`, `columnsFromTableColumns`,
`columnsFromParquetSchema`, `needsValue`, `newCondition`, `addCondition`,
`removeCondition`, `patchCondition`, `retargetCondition`,
`columnsForCondition`, `isCompleteCondition`, `completeConditions`,
`parseBbox`, `validateConditions`, `conditionColumns`, `conditionsKey`,
`conditionToPredicate`, `whereFromConditions`, `compileConditions`,
`filterFromConditions`, `describeCondition`, `describeConditions`.

### Also exported

`registerFormat`, `registerLazyFormat`, `formats`, `getFormat`,
`resolveFormat`, `formatLoadState`, `onFormatState`, `registerEngine`, `engines`,
`createGeoJsonFormat`, `createGeoParquetFormat`, `createHyparquetEngine`,
`HYPARQUET_ENGINE_ID`, `defaultCeiling`, `requirementsOf`,
`decodeWkbGeometry`, `bboxOfAnyGeometry`, `bboxIntersectsAny`,
`pointInGeometry`, `geometriesIntersect`, `geometryIntersectsArea`,
`boundedExact`, `boundedRange`, `addBounded`, `sumBounded`, `scaleBounded`,
`capBounded`, `isEstimateWide`, `enumeratePartitions`,
`partitionPruneCascade`, `pruneRowGroupsByBBox`, `pruneRowGroupsByTime`,
`partListingKey`, `PLAN_CACHE_MAX_ENTRIES`,
`CDN`, `loadHyparquet`, `loadHyparquetWriter`, `setHyparquetModules`,
`clearHyparquetModules`, `CngError`, `CancelledError`,
`CeilingExceededError`, `isCngError`, `VERSION`.

`decodeWkbGeometry` is `@cngeo/spec`'s `wkbToGeoJson` extended with Point and
MultiPoint (which FIRMS needs), and passing an already-decoded GeoJSON object
through unchanged (which GeoParquet 2.0's native `GEOMETRY` logical type
produces). Folding that back into `@cngeo/spec` is a known follow-up.

---

## The working copy

Every recipe above reads, writes a file, and forgets. A **working copy** keeps
what a read paid for: rows held in memory so that filtering, sorting and
narrowing the extent cost nothing afterwards and answer **exactly**, because
the copy is the denominator. The model is
[portolan-browser PR #201](https://github.com/portolan-sdi/portolan-browser/pull/201)'s,
framework-free, with one abstraction that PR does not have — a format provides
a `CopySource`, so Iceberg and GeoParquet are two implementations of one thing
rather than two parallel viewers.

```js
import { openIcebergTable, icebergCopySource } from '@cngeo/stac';
import { fillWorkingCopy, createCopyDefinition, queryCopy, coversBbox, copyRowAt, COPY_BYTES } from '@cngeo/extract-core';

const table = await openIcebergTable(METADATA_URL);
const definition = createCopyDefinition({});           // the whole table
const { copy } = await fillWorkingCopy(icebergCopySource(table), definition, { budget: COPY_BYTES });

copy.provenance.complete;        // true -- 20,000 points fit under the budget
copy.provenance.scope;           // 'entire'
copy.rows.length;                // 20000
copy.provenance.totalRowsExact;  // true

// From here the network is not touched again.
const before = table.stats.requests;
const all = queryCopy(copy, {});
const west = queryCopy(copy, { bbox: [-180, -90, 0, 90] });
const sorted = queryCopy(copy, { sort: { column: 'id', direction: 'desc' } });
table.stats.requests === before;  // true: three more questions, no further requests

all.count;                 // 20000 -- exact, not modelled
west.bounds;               // the bounds of what MATCHED, not of the copy
copyRowAt(copy, sorted.indexes[0]);
coversBbox(copy, [-10, -10, 10, 10]);   // 'inside': it holds everything there is
```

Measured live against the 20,000-point fixture: **1.3 MB and 11 requests** for
the copy, and 100,000 rows filter-and-sort in **~8 ms**, so a keystroke is
free.

### What a copy promises, and what it does not

`provenance` is the whole honesty surface, and `scope` is the part a UI must
render:

| scope | what it means |
|---|---|
| `entire` | the read finished and nothing narrowed it: this is the table |
| `subset` | the read finished under a definition: every row that definition selects |
| `sample` | the read stopped short with nothing to show for the boundary — the first rows, and no promise |

Completeness is the axis, not geometry: a copy holding **every row its filter
selects** is a subset, not a sample. Beside it, `complete`, `rows`,
`totalRows`/`totalRowsExact`, `bytes`, and `byteLimited`/`rowLimited` — which
rail stopped a short read, because "the first 2 of 45 rows" reads as a bug
until you know those two rows were 30 MB.

**`coversBbox` is the guard that keeps the rest honest.** `inside` is a
promise — every row of the table in this box is in the copy, so a count from
the copy is the real count — so **an incomplete copy never says `inside`**,
however the geometry works out. `outside` needs no such care: a box that does
not touch the copy's area holds none of its rows either way, including a box
sitting in the notch of a concave boundary, where sending a reader to the
network would buy nothing.

### Rules worth knowing before you build on it

- **There is no second evaluator.** `queryCopy` compiles conditions with
  `compileConditions` and runs them through `evaluateWhere` — the same
  predicate `prune.js` pushes down. A copy that re-implemented those null
  rules would be a second answer to one question.
- **A filter naming a column the copy does not hold matches nothing**, and
  says so in `missingColumns`. Matching everything would show rows a filter
  should have removed. `unsupported` and `warnings` come back the same way: a
  query that matched nothing has to be able to say why.
- **Sorting compares by the column's declared kind**, never the value's
  runtime type, so a text column of `'10'`, `'9'`, `'007'` orders as text.
  Ties fall back to read order, so re-sorting does not reshuffle.
- `appendToWorkingCopy` returns a new wrapper over the **same** arrays,
  grown geometrically — 286 batches reallocate the box array 6 times.
  Rebuilding per batch is quadratic in rows.
- A row with no geometry carries **NaN** in its box, which fails every
  overlap test rather than matching everything, and never drags `bounds`
  toward 0/0.
- `decodedBytesOf` is a model, not a measurement, and that is the point: two
  formats must charge the same thing or their copies cannot be compared.
- `fillWorkingCopy` is the only function here that awaits anything. The
  **first batch is always kept**, however big, so a table of megabyte rows
  shows a feature rather than nothing; `waitToContinue` is a pause gate, and
  the abort is re-checked after it resolves, so **stop beats resume**.

## Error codes

Thrown as `CngError` with a stable `code`. **The code is the API; messages may
be reworded.**

| code | retryable | what the UI should say / do |
|---|---|---|
| `DATASET_UNRESOLVED` | yes | Collection JSON unreachable or malformed. Also: unreadable parquet metadata or row data — **except** when the read was aborted, which reports `CANCELLED` instead. Two sub-cases carry a `context.reason` and are **not** retryable in the usual sense: `'file-changed'` (retryable, but only after a re-plan — see `createPlanCache`) and `'schema'` (`retryable: false`, `context.column`) for a read of a column the file does not have, which no second attempt can fix and which the engine therefore does not retry. |
| `DATASET_UNSUPPORTED` | no | Design call #8's graceful refusal. "Downloads aren't supported for raster/zarr data." Names what was found. |
| `DATASET_NO_GEOMETRY_COLUMN` | no | "This table has no geometry column." |
| `DATASET_CRS_UNSUPPORTED` | no | Name the CRS found and the `ogr2ogr` command that fixes it. 4326/CRS84 only. Raised in two places: `download()` compares `plan.table.crs` with the chosen format's `capabilities.crs` before a byte is written, and either planner refuses a spatial filter against a table that is not lon/lat (an `Area` is always EPSG:4326 and nothing here reprojects, so the comparison would match no rows and report a cheerful zero). `context`: `{ crs, format, accepted }` or `{ crs, areaCrs }`. |
| `FILTER_UNKNOWN_COLUMN` | no | Name the column and the nearest match. |
| `FILTER_UNSUPPORTED_PREDICATE` | no | The engine cannot express the predicate. |
| `FILTER_REQUIRES_ENGINE` | no | "This filter needs the DuckDB engine plugin." Names the requirement (`sql`, `exact-clip`, `dissolve`). |
| `FILTER_NO_MATCH` | no | Raw passthrough only (`output.format: 'parquet-raw'`): no file in the dataset matches the area/time/partition filter. `context.files` is how many files existed before the filter — there is no "0 rows, still a valid file" state on this path. |
| `AREA_ANTIMERIDIAN_CLIP` | no | "Exact clip is not available across the antimeridian. Use intersects." |
| `CEILING_EXCEEDED` | no | **The refusal path.** Show the estimate, the limit, and a "download anyway" that calls `acceptCeiling()`. |
| `FORMAT_UNAVAILABLE` | no | No plugin registered for that format id. "GeoPackage output needs the @cngeo/format-gpkg plugin." |
| `FORMAT_LOAD_FAILED` | no | A lazy format's `load()` threw -- usually its CDN fetch. Carries `context.approxBytes`; the id stays re-attemptable. |
| `FORMAT_CAPABILITY` | no | e.g. zstd, or nested columns into GeoPackage. Offer GeoParquet. |
| `FORMAT_QUOTA_EXCEEDED` | no | Raised by a format that needs scratch storage of its own: today only `@cngeo/format-gpkg`'s OPFS path, when the browser's storage quota runs out mid-write (the half-written database is deleted first). No `Ceiling` can predict it -- a streaming format's "unbounded" is about this package's memory, not the browser's disk. Offer `geojson` or `parquet-raw`. |
| `FORMAT_WORKER_TIMEOUT` | **yes** | A format plugin's own worker stopped answering -- today only `@cngeo/format-gpkg`'s OPFS path. `context.step` names the protocol stage (`open`/`rows`/`finish`). The usual cause is the browser killing the worker under memory pressure, which fires no `error` event at all in Chromium, so a deadline is the only way to notice; retryable because a retry spawns a fresh worker. |
| `SINK_PERMISSION_DENIED` | yes | The user dismissed the save picker. Not worth a dialog. |
| `SINK_QUOTA_EXCEEDED` | no | "Too large to buffer in memory; use a browser that supports direct-to-disk saving." |
| `SINK_UNSUPPORTED` | no | Internal fallback from FS to Blob; surfaced only if both fail. |
| `NETWORK` | yes | Generic fetch failure. **Also what an abort during planning currently surfaces** — see the gotcha. |
| `CORS` | no | Distinguished from `NETWORK` because the fix is the publisher's. Names the host. |
| `HTTP_STATUS` | depends | `context.status`; retryable for 5xx/429. |
| `CANCELLED` | no | Never surfaced to the user. Reported for an abort at any stage — planning footer read, row-group read, or between batches. |
| `INTERNAL` | no | A bug. Include the package version. |

Plus everything `@cngeo/spec` can throw on an `Area` (`AREA_INVALID_CRS`,
`AREA_UNSUPPORTED_GEOMETRY`, `AREA_EMPTY`, `AREA_VERTEX_CEILING`).

Codes in the table that this build does not yet raise:
`DATASET_NO_GEOMETRY_COLUMN`,
`FILTER_UNKNOWN_COLUMN`, `FILTER_UNSUPPORTED_PREDICATE` (raised only for an
unknown operator), `CORS`, `HTTP_STATUS`, `AREA_ANTIMERIDIAN_CLIP` (reachable
only once `clip` exists). They are reserved so a consumer can match on them
without a later breaking change.

```js
const handle = download(
  { spec: 'cng-dataset/1.0', source: { kind: 'parquet', url: 'https://data.source.coop/does-not-exist-404.parquet' } },
  null, { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } },
  { spec: 'cng-output/1.0', format: 'geojson' }, { sink: memorySink() });

await handle.result;   // rejects; isCngError(err) === true, err.code is NETWORK / HTTP_STATUS / DATASET_UNRESOLVED
handle.state;          // 'failed'
```

---

## Node and bundlers

```js
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import * as writer from 'hyparquet-writer';
import { setHyparquetModules } from '@cngeo/extract-core';

setHyparquetModules({ hyparquet, compressors, writer });   // once, before the first estimate()
```

`writer` is only needed for GeoParquet output. `clearHyparquetModules()`
restores the CDN path. Pinned versions in `src/cdn.js`: `hyparquet@1.34.1`,
`hyparquet-compressors@1.1.3`, `hyparquet-writer@0.18.0`.

Inside a bundler this is not optional hygiene: `import(CDN.hyparquet)` is a
runtime-computed specifier no bundler can rewrite, so without injection a
bundled app that already has hyparquet runs a second copy off the network.

On the CDN path, a **failed** load is not remembered: it rejects with a
retryable `CngError` (`NETWORK`, the import failure as `cause`) and the next
`estimate()`/`download()` tries again. It used to keep the rejection, so one
CDN hiccup made every later call fail until the page was reloaded.

---

## Gotchas

### hyparquet needs `geoparquet: false` **and** `utf8: false` for raw WKB

The single most consequential finding in this codebase, and the cause of three
separate silent-corruption bugs:

```js
// WRONG -- GeoParquet auto-decode replaces the WKB with hyparquet's own GeoJSON.
const meta = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 65_536 });
const [row] = await hyparquet.parquetReadObjects({ file, metadata: meta, columns: ['geometry'], rowStart: 0, rowEnd: 1, compressors });
typeof row.geometry;   // 'object' -- already decoded, not bytes

// STILL WRONG -- geoparquet:false removes the GEOMETRY logical type, and
// hyparquet's fallback for an untyped BYTE_ARRAY column is utf8:true, which
// mangles binary WKB into a JS string (one UTF-16 unit per byte).
const rawMeta = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 65_536, geoparquet: false });
const [m] = await hyparquet.parquetReadObjects({ file, metadata: rawMeta, columns: ['geometry'], rowStart: 0, rowEnd: 1, compressors });
typeof m.geometry;     // 'string'  (!)

// RIGHT -- both flags, every time.
const [ok] = await hyparquet.parquetReadObjects({ file, metadata: rawMeta, columns: ['geometry'], rowStart: 0, rowEnd: 1, utf8: false, compressors });
ok.geometry instanceof Uint8Array;   // true
ok.geometry[0];                      // 1 -- the little-endian WKB byte-order marker
```

`geoparquet: false` goes on the **metadata** call (it lives on the returned
schema); `utf8: false` goes on every **read** call. A real string column
(`converted_type: 'UTF8'`) is unaffected by `utf8: false`, so there is no
downside to always passing it.

And separately: **`parquetMetadataAsync(file, 65536)` silently ignores the
number.** The second argument is always an options *object*
(`{ parsers, initialFetchSize, geoparquet }`); destructuring those off a
`Number` yields `undefined` for all of them and you quietly get hyparquet's own
defaults. This dormant-bug shape existed in both this package and
`@cngeo/geocoder-core`.

### GeoParquet 2.0 is a different mechanism

FIRMS and s2-stac-geoparquet use the **native** Parquet `GEOMETRY` logical
type, not the older "BYTE_ARRAY + `geo` kv-metadata sidecar" convention.
hyparquet auto-decodes a native-logical-type column *unconditionally*,
independent of the `geoparquet` flag — which only ever governed the sidecar
heuristic. So `row[geometryColumn]` is already a GeoJSON object for those
datasets. `decodeWkbGeometry` normalizes either input; without that check,
every row crashed trying to read WKB type bytes out of
`new Uint8Array({type:'Point',…})`, which silently produces a zero-length
buffer rather than throwing something legible.

### Range reads must be `cache: 'no-store'`

Which this package does internally. Chrome serializes concurrent reads of one
URL behind its cache lock: **2.1 s → 0.4 s for the same eight reads**, measured.

### A file's size is not what `HEAD` says

A parquet reader needs the file's length to find the footer, and `HEAD` is
the obvious way to ask. On **GitHub Pages** the answer is the length of the
file's *gzip encoding* (`Content-Encoding: gzip`: 19,030,300 for a file of
20,409,030 bytes, measured on the Portolan registry's index), a header a
script cannot read cross-origin and an encoding it cannot decline. The footer
is then looked for in the wrong place: `parquet file invalid (footer != PAR1)`.

A request that carries a `Range` is served unencoded, so a parquet file is
never **opened** with a `HEAD` here — a data file, or a collection-mirror
being enumerated. `remoteByteLength(url, fetch)` asks for one byte
(`Range: bytes=0-0`) and reads the total from `Content-Range`; where a host
does not expose that header to scripts — GitHub Pages again — it asks for
`bytes=0-` and reads `Content-Length`, which is always readable, then drops
the body. One request where there used to be one; two on such a host.

Give `remoteByteLength` the plain `fetch`. A wrapper that reads a whole body
before returning (this package's own `requestTimeoutMs` does) turns the
second step into a download of the file; `{ timeoutMs }` bounds the wait for
headers instead.

**One `HEAD` is left**, on purpose: the raw passthrough (`parquet-raw`) sizes
a file that declares no size with a `HEAD`. Nothing is opened at that size —
it feeds the estimate and the ceiling — and a failure there is already
"size unknown", not an error. On a host that gzip-encodes, that figure is the
encoded length: about 7% low for the registry's index.

If you write your own reader with hyparquet, pass it `byteLength` found this
way: given a length, `asyncBufferFromUrl` makes no `HEAD` of its own.

### A Portolan `partition:glob` is an `s3://` URI

Both live catalogs publish `glob: 's3://…'`. A browser cannot fetch that, and
glob expansion is useless to it anyway. **Rely on `enumeration`** —
`collection-mirror` or `stac-items` — which yields real HTTPS asset hrefs.
`enumeratePartitions` does this for you; it only falls back to filling the glob
for the `declared` and `values` kinds.

### Cancelling reports `CANCELLED` — including mid-read

Both halves of this used to be wrong, and both are fixed: cancelling during
planning surfaced `NETWORK` with `state: 'failed'` (the abort hit the
in-flight footer fetch and was wrapped as a network error), and cancelling
inside a row-group read surfaced `DATASET_UNRESOLVED` — a lie about a file
the user stopped reading on purpose. `parquet-io.js` now checks
`signal.aborted` whenever a footer or row read throws and reports
`CancelledError` (`code: 'CANCELLED'`, `state: 'cancelled'`), per design doc
§3.5 rule 1.

It tests the **signal**, not the error's name or type, because the abort
rejection's shape is not yours to predict: through the `fetch` option a host
can supply any implementation, and it may reject with something other than
an `AbortError` `DOMException`. If you write your own reader against this
package, do the same.

### `includeBbox: true` adds nothing without a covering

The covering columns are the output's `bbox` columns, derived from
`table.bbox`. On a dataset with `{ kind: 'none' }` (FIRMS, s2) there is nothing
to include, so the option is a silent no-op. It is not a way to *compute* a
bbox column on a dataset that lacks one — except in the `geoparquet` writer,
which always computes its own from the geometry when `writeCovering` is on.

### A single-row-group file cannot be pruned

`estimate()` raises `single-row-group` for exactly this. The tge-labs CGAZ
mirror is the canonical example: 97 MB in one row group, so every download
reads the whole bbox + geometry columns regardless of how small the area is.
This is why the project built an optimized mirror instead.

### `geoparquet` output streams, and keeps nested columns nested

`streaming: true`, `capabilities.memoryFactor: 0`, `nestedColumns: true`.

**Streaming.** Rows are buffered up to one row group. A group is full at
`rowGroupSize` rows (default 50,000) **or** `rowGroupBytes` of buffered
geometry (default 64 MiB), whichever comes first; the byte bound is what
keeps a download of large geometries (full-resolution admin boundaries at
tens of KB each) from holding gigabytes under the row bound alone. Each
full group is encoded by `hyparquet-writer`'s incremental `ParquetWriter`
and its bytes are handed to the sink before the next group is read;
`close()` writes the last group and the footer. Both options must be
positive numbers; anything else is refused with `FORMAT_CAPABILITY` at
`open()`. Peak memory is one row group, so `effectiveCeiling` treats it exactly like
`geojson`: unbounded on a disk-backed sink, the sink's own limit on a blob
sink. Before this (through 0.3.0) the writer used the buffer-only
`parquetWriteBuffer`, held the whole result until `close()`, and was capped
at `memoryBudget / 2`.

**Nested columns.** `download()` passes the source files' own Parquet
schema to the writer as `FormatContext.sourceSchema` (the columns the
selected parts' footers **agree** on), and every struct, list and map
column is written with that schema verbatim. A
STAC-GeoParquet `links` (`list<struct>`), `bbox` and `stac_extensions`
therefore read back as native nested types in hyparquet, DuckDB and
pyarrow. Without a source schema `hyparquet-writer` can only infer, and
what it infers for an object or array is a JSON string — still the
fallback when a format is driven without one. The details:

- The column's own element is relaxed to `OPTIONAL` (this writer nulls
  freely); everything beneath it is left as the source declared it.
- **A column falls back to JSON text, rather than failing the download,**
  in two cases. When the selected files disagree about its shape (one
  part's `assets` has a field another's lacks): one part's schema would
  drop the other's fields or throw mid-stream, and JSON holds them all.
  And when its shape is one `hyparquet-writer` cannot re-encode from the
  values hyparquet reads back: a legacy two-level list (a `REPEATED` leaf,
  the parquet-avro and old Spark default), a top-level `REPEATED` group,
  or a map whose keys are not strings.
- Flat columns go through the declared `table.columns` type, so a column
  that is a *string* at the source stays a string even when its content is
  JSON — the s2 catalog's `assets` is one. A flat column with no declared
  type takes the source footer's physical type when it is a plain one
  (string, boolean, float, double, bare INT32/INT64); only then is it
  inferred from the first row group, and an inferred column is always
  written nullable.

**Covering.** In order: (1) when the dataset's **declared** covering
struct (`table.bbox`, passed as `FormatContext.covering`) is in the output
and written natively, the `geo` metadata's `covering` points at it
(`["bbox", "xmin"]`, …) and no `bbox_*` columns are added. Only the
declared one: a struct that merely has `xmin`/`ymin`/`xmax`/`ymax` fields
is not the geometry's bbox. (2) When the output already has all four
`bbox_xmin` … `bbox_ymax` columns — a file this writer produced, extracted
again — they are reused, not duplicated. (3) Otherwise `writeCovering`
(default `true`) computes the four columns from the written geometry.

The schema is fixed when the first row group is written.

`node packages/extract-core/test/stac-roundtrip.verify.mjs` checks all of
this against the live Sentinel-2 catalog.

### Parallel reads are ordered, and the win depends on the query

Row groups are fetched by `maxConcurrentRequests` workers (default 12) pulling
from one shared cursor, and `onBatch` is still invoked in strict row-group
order by a single delivery loop — so the output is byte-for-byte what the
sequential implementation produced. Read-ahead is bounded (a worker will not
start slot `i` while `i - delivered >= maxConcurrentRequests`), so one slow
group cannot pull the rest of the plan into memory.

On this path request *depth* is the latency, not bytes: measured against the
real `sentinel-2-c1-l2a` STAC-GeoParquet footprints, 8 row-group reads in
series take 10.07 s and the same 8 concurrently take 1.59 s, while the
engine's own per-row filter loop (WKB decode, bbox test, polygon
intersection, `where[]`) costs 14 ms per 6,144-row group.

End to end, on design doc §2.8's worked-example query (Kenya ∩
2025-06-01/2025-09-01 ∩ `eo:cloud_cover <= 20`). That collection publishes no
bbox covering, so nothing prunes and the plan is 825 row-group reads:

| | requests | bytes read | rows | elapsed |
|---|---|---|---|---|
| `maxConcurrentRequests: 1` | 825 | 208,463,067 | 6,822 | **737 s** (1 sample) |
| default `12` | 825 | 208,463,067 | 6,822 | **65 / 67 / 74 s** (3 samples) |

**11x at the median, with identical requests, bytes and rows** — pruning
nothing and changing no answer, just not waiting. A sweep over disjoint cold
96-row-group windows of the same plan: 1 → 106 s, 4 → 23 s, 12 → 9.5 s,
24 → 5.0 s. 24 was still scaling; 12 is the conservative default because peak
memory scales with it. `maxConcurrentRequests: 1` through the new code matches
the old sequential engine on the same window (106.1 s vs 106.5 s mean), so the
pool costs nothing when you turn it off.

Counters (`requests`, `bytesRead`, `rowGroupsDone`, `rowsScanned`) are
incremented by the ordered delivery loop, so they report the row groups that
contributed to the output and end on exactly the sequential totals. One
consequence: when `filter.limit` stops the run, the at-most
`maxConcurrentRequests - 1` reads already in flight finish, are discarded, and
are **not** counted — so a limit-bound download's `requests` under-reports
actual network use by up to that many.

### Timestamps and BigInts in output

GeoJSON output converts `BigInt` to `Number` and `Date` to an ISO string.
GeoParquet output must *widen* unsigned types — `uint32` → INT64, because
hyparquet-writer has no unsigned physical type and inferring INT32 from early
small values throws the moment a later value exceeds the signed range (found
writing s2's `_hilbert` column). A column whose declared type this package does
not recognize gets no explicit type and is inferred, which is the same trap.

## Tests

```
node --test packages/extract-core/test/*.test.js
```

11 files: `Bounded` arithmetic, collection→descriptor derivation, the
`DownloadHandle` state machine (ceiling/accept/cancel/pause, via a fake engine
so the math is tested without a network), GeoParquet decode and write,
partition enumeration and pruning, predicates, row-group pruning, spatial
tests, WKB geometry, the streaming zip64 writer (round-tripped through
Python's `zipfile` and, when present, `unzip -t`), and a real-network
integration test.

End-to-end against live catalogs:
[`examples/download-demo/verify.mjs`](../../examples/download-demo/verify.mjs),
[`examples/firms-explorer/verify.mjs`](../../examples/firms-explorer/verify.mjs),
[`examples/s2-footprints/verify.mjs`](../../examples/s2-footprints/verify.mjs),
and `docs/verify-snippets.mjs`.

Opt-in, not run by `npm test` (writes a >4 GiB file to a temp directory and
is slow): `node packages/extract-core/test/zip-large.verify.mjs` checks
the zip writer's zip64 path past the 32-bit size/offset limits, asserting
both entries' sizes through Python's `zipfile`.
