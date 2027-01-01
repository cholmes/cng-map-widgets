# `cng-pqidx/1.0` — a published index of a parquet footer

**Status: draft for discussion.** Written before any of it was built; §1–§16
are left as drafted, and **§17 records what implementing steps 1–8 found to
be wrong, missing or decided otherwise.** Read it with §17 beside it. Measurements were taken against the
live `tge-labs/s2-stac-geoparquet` and `portolan-mirrors` objects on
**2026-11-27**; every number below is labelled **measured** or **computed**.

The thing being specified is a small JSON file published beside a large
parquet file that carries **the slice of that file's footer a range-reading
client needs to read a few columns of a few row groups** — the column-chunk
byte ranges, and the per-row-group statistics that decide which row groups to
read at all. It exists because the footer of a wide parquet file is
disproportionately large: the 2025 Sentinel-2 part is 6.31 GB with a
**7,915,056-byte footer**, and nothing a client does can overlap reading it.

It evolves a format that already exists and is already published:
`year=YYYY/items.idx.json`, built by
`sentinel-2-catalog/tools/make_search_sidecar.mjs` and read by that repo's
`apps/explorer/search.js` (`sidecarMeta`, lines 75–107). That file is an
app-private shape — one app's eight columns, one app's tile-range filter, a
bare `v: 1`. This draft keeps its mechanism exactly (absolute byte offsets, a
pruned schema, metadata rebuilt client-side and handed to hyparquet unchanged)
and changes three things: a **versioned, self-describing envelope**, a
**layout that survives being served uncompressed**, and a **binding to the
file it describes** so a stale index cannot silently produce wrong reads.

Prose context: [AGENTS.md](../AGENTS.md) recipes 3c and 7, pitfalls 1, 8, 9,
10. Normative API design:
[`docs/design/widgets-architecture.md`](../docs/design/widgets-architecture.md).

---

## Contents

1. [What the current sidecar is, exactly](#1-what-the-current-sidecar-is-exactly)
2. [What hyparquet 1.33.0 actually needs](#2-what-hyparquet-1330-actually-needs)
3. [What our own code reads from a footer](#3-what-our-own-code-reads-from-a-footer)
4. [Can the published sidecar serve our search? No](#4-can-the-published-sidecar-serve-our-search-no)
5. [Size arithmetic, and whether JSON is viable](#5-size-arithmetic-and-whether-json-is-viable)
6. [The format](#6-the-format)
7. [Worked example — a real excerpt](#7-worked-example--a-real-excerpt)
8. [Discovery](#8-discovery)
9. [Client behaviour in `@cngeo/extract-core`](#9-client-behaviour-in-cngeoextract-core)
10. [Effect on the measured query](#10-effect-on-the-measured-query)
11. [The generator](#11-the-generator)
12. [Migration](#12-migration)
13. [Alternatives considered](#13-alternatives-considered)
14. [A real bug found on the way](#14-a-real-bug-found-on-the-way-first-data-asset-only)
15. [Open decisions](#15-open-decisions)
16. [Implementation plan](#16-implementation-plan)
17. [Implementation notes](#17-implementation-notes)
18. [Adaptive coalescing: what it does, and why it is off by default](#18-adaptive-coalescing-what-it-does-and-why-it-is-off-by-default)

---

## 1. What the current sidecar is, exactly

Read from the live file (**measured**): `GET .../year=2025/items.idx.json` is
**1,465,864 bytes**. Its shape, in full:

```
{ v: 1,                      // the only version check the reader makes
  size: 6306673222,          // the parquet file's byte length
  tile_column: "_tile",
  num_rows: 5065361,
  schema: [ …11 thrift SchemaElements… ],   // root (num_children rewritten) + 8 kept subtrees
  groups: [                  // 825 of them, in file order
    { num_rows: 6144,
      tile_min: "01CCV", tile_max: "01KCT",
      columns: [             // 8 leaf chunks, each a full object
        { type, encodings, path_in_schema, codec, num_values,
          total_compressed_size, total_uncompressed_size,
          data_page_offset, dictionary_page_offset? } … ] } … ] }
```

I rebuilt that shape from the real footer with the eight columns
`make_search_sidecar.mjs` keeps (`_tile`, `id`, `datetime`, `eo:cloud_cover`,
`s2:nodata_pixel_percentage`, `thumbnail_url`, `bbox`,
`s2:processing_baseline`) and got **1,465,864 bytes** — byte-for-byte the same
length as the published file. The reading above is therefore exact, not
inferred.

Three properties are worth keeping:

- **Offsets are absolute** into the parquet file, so a read lands exactly where
  the footer would have sent it. A sidecar can live anywhere, including on
  another host.
- **The schema is pruned**, so hyparquet reads the file *as if* it were an
  eight-column file. This is load-bearing and it is also the format's sharpest
  edge: see §9's coverage rule.
- **Statistics are not carried at all.** The only per-row-group statistic is
  `tile_min`/`tile_max`, lifted out of the tile column's statistics into two
  named fields. Everything else a client might prune by is absent.

And two that are not:

- `v: 1` says nothing about what the file covers, what parquet file it belongs
  to beyond a byte length, or who may read it.
- Every chunk is a full JSON object, repeating `type`, `codec`, `encodings` and
  the `path_in_schema` array 825 times per column. That is where the 1.47 MB
  goes (§5).

---

## 2. What hyparquet 1.33.0 actually needs

Confirmed by reading `node_modules/hyparquet/src` at the version this repo
pins (1.33.0). The call that matters is `parquetReadObjects({ file, metadata,
rowStart, rowEnd, columns, compressors, utf8: false })`.

**On the metadata object itself** (`scan.js` `prepareParquetOptions`,
`plan.js` `parquetPlanGroups`/`parquetPlanGroup`, `rowgroup.js`
`readRowGroup`, `metadata.js` `parquetSchema`):

| field | needed | why |
|---|---|---|
| `schema` | **yes** | `parquetSchema()` walks it as a flat depth-first list using `num_children`. `getPhysicalColumns()` of its children is what validates `options.columns`: a name not in it throws `parquet column not found: <name>`. The leaf element also supplies `converted_type` / `logical_type` to the decoder. |
| `row_groups[].num_rows` | **yes** | row-range selection, and the last data page's extent. |
| `row_groups[].columns[].meta_data.path_in_schema` | **yes** | matched against `columns` (first element) and used to find the schema path. |
| `.meta_data.type`, `.codec`, `.encodings` | **yes** | the page decoder reads them off `columnMetadata`. |
| `.meta_data.data_page_offset`, `.dictionary_page_offset` | **yes** | `columnOffset = dictionary_page_offset \|\| data_page_offset` is the range start. |
| `.meta_data.total_compressed_size` | **yes** | the range end. |
| `.meta_data.num_values` | in practice | carried on the decoder; cheap, keep it. |
| `.meta_data.total_uncompressed_size` | no (hyparquet) | **yes for us** — §3. |
| `.meta_data.statistics` | no (hyparquet, unless `filter`) | **yes for us** — §3. |
| `.meta_data.geospatial_statistics` | no (hyparquet) | **yes for us** — §3. |
| `.columns[].file_path` | must be absent/falsy | `parquetPlanGroup` throws `parquet file_path not supported`. |
| `.columns[].offset_index_offset` / `column_index_offset` | no | only read when `usePageIndex` **and** `filter` are set. We set neither. Also **measured: 0 of 61 chunks in the 2025 file carry page-index pointers at all.** |
| `key_value_metadata` | no | only `markGeoColumns` reads it, and only via `parquetMetadataAsync`. A rebuilt metadata object never passes through that. |
| `version`, `created_by`, `metadata_length`, `num_rows`, `total_byte_size` | no | unread on this path. Set them anyway so the object is a plausible `FileMetaData`. |

**i64 fields must be `BigInt`.** hyparquet's own thrift parse returns
`num_rows`, `num_values`, the offsets and the sizes as `BigInt`, and
`parquetPlanGroup` computes `columnOffset + meta.total_compressed_size`
without coercion — mixing a `Number` and a `BigInt` there is a `TypeError`.
The existing explorer reader already does this (`search.js`'s `big()`), and
any new reader must too. This is the same hazard as AGENTS.md pitfall 5, from
the other direction.

**Statistics must be stored in hyparquet's *converted* form.** hyparquet
converts `statistics.min_value`/`max_value` at parse time using the leaf's
logical type: **measured**, the 2025 `datetime` column is physically
`INT64`/`TIMESTAMP_MICROS` and its statistics come back as the strings
`"2025-01-01T12:20:26.832Z"` / `"2025-12-31T21:49:46.511Z"`. Nothing
re-converts a statistic that was handed in on a metadata object, so an index
must carry what a footer parse *would have produced*, not the raw thrift
bytes.

**One behaviour is not suppressible and must be preserved deliberately.** A
GeoParquet 2.0 native `GEOMETRY` logical type on the schema element makes
hyparquet decode WKB to GeoJSON in `convert.js`, independent of the
`geoparquet` flag (AGENTS.md pitfall 1, third paragraph). **Measured:** the
prototype in §10 read `geometry` back as a GeoJSON `Polygon` object from
index-built metadata, exactly as the footer path does. So an index must copy
the leaf's `logical_type` verbatim; dropping it would silently change the
decode for every consumer.

---

## 3. What our own code reads from a footer

Grepped across `packages/extract-core/src` and `packages/stac/src`. Cited by
function because another agent is editing this branch concurrently.

- `parquet-io.js` `decodeRowGroups()` is the only reader of raw hyparquet
  metadata, and it reduces each row group to `{ index, rowStart, rowEnd,
  numRows, columns: Map<leafPath, { statistics, geoStats, totalCompressedSize,
  totalUncompressedSize }> }`. The Map is keyed by the **full leaf path**
  (`bbox.list.element`, `proj:centroid.lat`), not by top-level name.
  `geoStats` is `meta_data.geospatial_statistics.bbox`, kept only when all
  four numbers are finite.
- `prune.js` `rowGroupBBoxFromStats()` reads either `geoStats` of the geometry
  column (`covering.kind === 'native'`, or the fallback in
  `pruneRowGroupsByBBox` when no covering is declared or the declared one is
  unusable) or `statistics.min_value`/`max_value` of four covering leaves.
- `prune.js` `pruneRowGroupsByTime()` / `timeStatsOf()` read
  `statistics.min_value`, `max_value`, `null_count` of the time column(s).
- `prune.js` `pruneRowGroupsByWhere()` → `predicateExcludesRowGroup()` read
  `statistics` of the `where[]` columns; **a column with no statistics keeps
  every row group and raises `no-statistics`** — a missing statistic degrades
  pruning, never correctness.
- `prune.js` `readBytesForRowGroups()` / `avgColumnBytesPerRow()` and
  `parquet-io.js` `rowGroupBytesForColumns()` read `totalCompressedSize` and
  `totalUncompressedSize`. These are what make `est.readBytes` `exact: true`
  and what the row-count model divides by.
- `estimate.js` `topLevelSchemaColumns()` / `schemaColumns()` /
  `inferTableFromSchema()` walk `metadata.schema` for top-level names,
  struct-vs-LIST/MAP, child field names, and `isTimeLike()` (`logical_type`,
  `converted_type`, `type`).
- `engine-hyparquet.js` passes `columns: readColumns` into
  `parquet-io.js` `readRows()`, so hyparquet's selected-column plan (and its
  8 KiB-gap coalescing) is the read path.
- **Nothing reads `key_value_metadata` or the `geo` key.** GeoParquet
  metadata reaches us from the STAC collection instead
  (`dataset-resolve.js`, `collection['geoparquet:metadata']`,
  `table:primary_geometry`, `table:columns`). This is good news for an index:
  it need not carry `key_value_metadata` at all.

So an index that covers a set of columns must carry, per row group and per
covered **leaf**: the chunk's byte range, `num_values`,
`total_uncompressed_size`, the leaf's schema element, and — for the columns a
publisher wants prunable — `statistics` and/or `geospatial_statistics`.

---

## 4. Can the published sidecar serve our search? No

The expectation in the brief is right. Three independent reasons, in order of
severity.

1. **It would fail hard, not degrade.** For Sentinel-2,
   `imagery-profile.js` `searchColumnsOf()` plus `imagery-search.js`
   `settleProfile()` ask for `id`, `datetime`, `bbox`, `geometry`,
   `eo:cloud_cover`, `thumbnail_url`, `links`, `platform`, `constellation`
   (**measured** against the live collection's `table:columns`;
   `assets` is excluded on purpose because it is a JSON string of ~18 KB a
   row). The published sidecar's pruned schema has eight top-level columns and
   `geometry`, `links`, `platform` and `constellation` are not among them. One
   of them is enough: hyparquet's `prepareParquetOptions` throws `parquet
   column not found: geometry` before a byte is read. There is no partial
   answer.
2. **It carries no geometry bbox.** Our only spatial pruning on this dataset
   is the geometry column's native `GeospatialStatistics`
   (**measured: 825 → 21 row groups** for the Nairobi box). The sidecar has
   `tile_min`/`tile_max` instead — an MGRS string range, useful only to a
   client that has already turned an area into a tile id, which is exactly
   what `ImagerySearch` must not require ("a generic search by arbitrary area").
3. **It carries no `datetime` statistics** (so no time pruning), **no
   `total_uncompressed_size`-based byte accounting beyond the eight columns**,
   and **nothing `layerSpecFor()` needs** — that path wants `links` (for
   `scene.self`) or an `assets` struct, and the sidecar has neither, so every
   "Add to map" would fall back to fetching the scene's own STAC item.

Worth noting the converse: *as a format*, the mechanism is exactly right. The
prototype in §10 is the same mechanism with the columns and statistics our
search needs, and it reproduces the footer path's answer identically.

---

## 5. Size arithmetic, and whether JSON is viable

### The footer

**Measured**, `year=2025/items.parquet`: 6,306,673,222 bytes, **825 row
groups** (824 of 6,144 rows, one of 2,705), 5,065,361 rows, **72 schema
elements / 57 top-level columns / 61 leaf columns**, footer
**7,915,056 bytes**. That is 9,594 bytes per row group, or **157 bytes per
(row group, leaf chunk)** — the figure to reason with. Every leaf in every
group carries statistics (61/61 **measured**); only `geometry` carries
`geospatial_statistics`.

### Transport compression: data.source.coop does not compress JSON

This is the single most consequential measurement in the document, because the
existing design rests on it.
`sentinel-2-catalog/docs/c1-layout-experiments.md` (lines 82–83) records the
sidecar as "385 KB of JSON, **26 KB** compressed" and `search.js`'s own
comment says "~100 KB gzip-encoded on the wire". **Measured today, that is not
what the bucket serves:**

```
GET …/year=2025/items.idx.json   (Accept-Encoding: gzip, deflate, br, zstd)
  content-length: 1465864        content-type: binary/octet-stream
  cache-control: no-cache, no-transform
  (no content-encoding header, on two separate requests)
```

1,465,864 bytes requested, **1,465,864 bytes transferred**. The same is true
of `collection.json`, which *is* served as `application/json`. The
`no-transform` directive explicitly forbids Cloudflare from compressing it, so
this is not a cache-warming artefact. `gzip -9` of the same bytes locally is
94,121 — the file *is* 15× compressible; the host simply does not compress it.

**Therefore:** a format whose viability depends on transport compression is
not viable on the host this data actually lives on. Other hosts differ (GitHub
Pages gzips `application/json`; plain S3 and GCS do not transform at all; a
CDN in front of either may). The format must be **small raw**, and compression
must be a bonus. Everything below is quoted raw-first.

### What a sidecar costs, by layout and column set

All **computed** from the real 2025 footer, 825 row groups, by building the
candidate JSON and measuring it. "verbose" is today's per-chunk-object layout;
"columnar" is the one §6 specifies (parallel arrays per leaf).

| column set | layout | raw | gzip -9 | brotli |
|---|---|---|---|---|
| (a) explorer's 8 | verbose, no stats *(= the published file)* | **1.40 MB** (1,465,864) | 92 KB | 64 KB |
| (a) explorer's 8 | columnar, stats for `_tile` + `datetime` | **0.166 MB** (173,654) | 64 KB | 47 KB |
| (a) explorer's 8 | columnar, stats for all 8 | 0.486 MB | 114 KB | 74 KB |
| (b) our s2 search's 9 | verbose, no stats | 2.19 MB | 136 KB | 94 KB |
| (b) our s2 search's 9 | columnar, stats for `datetime` + `eo:cloud_cover` + geometry bbox | **0.248 MB** (260,003) | 90 KB | 59 KB |
| (b) our s2 search's 9 | columnar, stats for all 9 | 0.818 MB | 149 KB | 92 KB |
| (c) all 57 | verbose, no stats | 11.01 MB | 657 KB | 456 KB |
| (c) all 57 | columnar, stats for 2 + geometry bbox | **0.912 MB** (955,995) | 346 KB | 201 KB |
| (c) all 57 | columnar, stats for all | 3.23 MB | 680 KB | 408 KB |
| — | the footer itself | 7.55 MB (7,915,056) | 1.29 MB | — |

Two readings:

- **The layout is what makes JSON viable, not the compression.** Today's
  verbose layout at 1.40 MB raw is 19% of the footer for 8 of 57 columns — a
  poor trade when the footer costs 3 requests. The columnar layout is
  **0.166 MB, 2.1% of the footer**, and it is small *uncompressed*. Our own
  nine columns cost **0.248 MB, 3.1% of the footer**, raw, on the host that
  will actually serve it.
- **String statistics dominate, so they must be opt-in.** Per-column cost with
  statistics (**computed**, columnar, one column at a time): `links` 297 KB,
  `thumbnail_url` 251 KB, `id` 71 KB, `datetime` 62 KB, `geometry` 55 KB,
  `bbox` 35 KB, `eo:cloud_cover` 23 KB. Carrying min/max for every covered
  column triples the file and buys pruning on columns nobody filters by. §6
  makes statistics a declared per-column choice.

**Recommendation: JSON, columnar layout.** Not because JSON is elegant here —
it is not, and §13 weighs a trimmed thrift footer honestly — but because at
0.17–0.25 MB raw the remaining win from a binary container is ~100 KB on a
file that replaces 7.55 MB, and JSON keeps the format inspectable with `curl`,
diffable in review, and writable by any publisher in any language. A `.json`
file also passes `sentinel-2-catalog/tools/upload_data.py`'s publish gate
today (`SIDECAR_SUFFIX = ".idx.json"`, line 74) with a one-line change rather
than a new content-type story.

---

## 6. The format

A `cng-pqidx/1.0` document is one JSON object describing **one** parquet file.
Keys not listed here are reserved; a client MUST ignore unknown keys.

### 6.1 Envelope

```jsonc
{
  "spec": "cng-pqidx/1.0",        // REQUIRED. Any `cng-pqidx/1.<minor>` is accepted
                                  // (§6.8 rule 1: a minor bump is additive, and a
                                  // reader ignores what it does not know). A
                                  // different MAJOR => refuse (see §9). A document
                                  // carrying a §6.9 feature declares `1.1`.
  "generated": "2026-11-27T12:00:00Z",   // RECOMMENDED. Informational only.
  "generator": "cng-make-parquet-index/0.5.0",  // OPTIONAL.
  "file": { … },                  // REQUIRED. §6.2
  "num_rows": 5065361,            // REQUIRED. The whole file's row count.
  "coverage": { … },              // REQUIRED. §6.3
  "schema": [ … ],                // REQUIRED. §6.4
  "row_groups": { … },            // REQUIRED. §6.5
  "columns": [ … ],               // REQUIRED. §6.6
  "geometry": { … }               // OPTIONAL. §6.7
}
```

### 6.2 `file` — the binding to the parquet file it describes

This is the part the current format is weakest on, and the part that matters
most: **the current-year parts are rewritten daily.** Measured proof that this
is not theoretical: `year=2026/items.parquet` is `last-modified: Sat, 03 Oct
2026`, while `year=2026/live-11.parquet` is `last-modified: Fri, 27 Nov 2026
04:56` — and `year=2026/items.idx.json` is `15:38:03` on 3 Oct, in lockstep
with its parquet, which is only true because `tools/rails/fold_live.sbatch`
regenerates it in the same step (lines 221–223).

```jsonc
"file": {
  "href": "items.parquet",        // REQUIRED. Relative to this document's URL, or absolute.
  "byte_length": 6306673222,      // REQUIRED. The parquet file's exact size.
  "footer_length": 7915056,       // RECOMMENDED. Footer metadata + the 8-byte trailer.
  "last_modified": "Sat, 03 Oct 2026 15:39:04 GMT",  // RECOMMENDED. Verbatim HTTP date.
  "etag": "\"3506fd50…\""         // OPTIONAL. Verbatim, quotes included.
}
```

**What a client checks, and what it costs: nothing extra.** A client does not
probe the parquet file to validate the index. It takes `byte_length` as the
file's size (which is what lets it skip `remoteByteLength`'s probe entirely)
and then **every subsequent range read validates the binding for free**, from
headers it is already receiving:

- a `206`'s `Content-Range: bytes a-b/TOTAL` where `TOTAL !== byte_length`;
- a `416`, i.e. the range is past the end of the file now;
- a `Last-Modified` that differs from `file.last_modified`.

`parquet-io.js`'s `sizeCheckedFetch()` already implements exactly these three
checks against a *kept footer* and already raises `DATASET_UNRESOLVED` with
`retryable: true` and `context.reason: 'file-changed'` before a byte is
decoded. The index path reuses it unchanged, with `context.reason:
'index-stale'` (§9). The explorer's `rangeGet(url, …, expectSize)` does the
`Content-Range` half of this today.

Three caveats stated rather than hidden:

- `Content-Range` is readable cross-origin only where the host exposes it.
  data.source.coop sends `access-control-expose-headers: *` (**measured**);
  GitHub Pages does not. `Last-Modified` is always readable, which is why both
  checks exist.
- An ETag is **not** a reliable cross-host check (S3 multipart ETags are not
  content hashes) and is therefore optional and advisory.
- A rewrite that leaves the byte length and `Last-Modified` identical is
  undetectable this way. That is already true of the kept-footer path, and the
  mitigation is the same: the plan cache's `maxAgeMs` (10 minutes) and the fact
  that a decode failure drops the entry.

**A checksum is deliberately not required.** Hashing 6.3 GB to validate a
0.25 MB index is not something a publisher will do on every daily rewrite, and
a client cannot verify it without reading the file.

### 6.3 `coverage` — how a column subset is declared

```jsonc
"coverage": {
  "columns": ["id", "datetime", "bbox", "geometry", "eo:cloud_cover",
              "thumbnail_url", "links", "platform", "constellation"],
  "complete": false,              // REQUIRED. true only when `columns` is every column.
  "file_columns": ["thumbnail_url", "type", "stac_version", …],  // REQUIRED when !complete
  "statistics": ["datetime", "eo:cloud_cover"],   // REQUIRED (may be []). §6.6
  "geometry_statistics": ["geometry"]             // OPTIONAL. §6.7
}
```

`columns` names **top-level** columns, the unit `options.columns` and our
`FilterSpec.columns.include` both use. Every leaf under a named column MUST be
present in `columns[]` (§6.6) and in `schema` (§6.4); a half-covered struct is
invalid.

`file_columns` is REQUIRED when `complete` is `false` (a document without it
is invalid, and a client falls back to the footer) and exists to close a
hazard the pruned schema creates. `estimate.js`'s `schemaColumns()` reports "the file's real top-level
columns, from its footer", and `imagery-search.js`'s `settleProfile()` uses
that to *delete* profile fields whose columns the file does not have. Handed a
pruned schema, it would conclude the file has no `start_datetime`, no `assets`,
no `title` — and silently narrow the search. `file_columns` (57 names, **~1 KB
computed**) lets a client answer "what does this file hold?" honestly without
the footer. A client that does not get it MUST NOT treat the index's schema as
the file's column list (§9).

### 6.4 `schema`

A pruned thrift schema element list, exactly as `make_search_sidecar.mjs`
`pruneSchema()` builds it: element 0 is the file's root with `num_children`
rewritten to the number of kept top-level columns, followed by each kept
column's **whole depth-first subtree**, in file order. Each element is the
thrift `SchemaElement` as hyparquet parses it, JSON-encodable: `name`,
`type`, `repetition_type`, `num_children`, `converted_type`, `logical_type`,
`type_length`, `scale`, `precision`, `field_id`.

`logical_type` MUST be copied verbatim, including a `GEOMETRY`/`GEOGRAPHY`
type — see §2's last paragraph.

Depth-first order and `num_children` are the whole contract: hyparquet's
`schemaTree()` reads nothing else.

### 6.5 `row_groups`

```jsonc
"row_groups": {
  "num_rows": [6144, 6144, …, 2705]     // REQUIRED. One per row group, in file order.
}
```

The array's length is the number of row groups and defines the ordinals every
array in `columns[]` and `geometry` is indexed by. Row offsets are the running
sum; nothing stores them.

An object rather than a bare array so that `total_byte_size`, a
`sorting_columns` echo, or a page-level block can be added in a 1.1 without a
breaking change.

### 6.6 `columns` — one entry per covered **leaf**

**`columns[]` MUST be in schema-leaf order** — the same depth-first,
file-order sequence `§6.4`'s pruned `schema` walks (equivalently,
`hyparquet`'s own `path_in_schema` join order). A client MAY rely on this to
avoid re-sorting; `parseParquetIndex` REJECTS (`reason: 'invalid'`) a
document whose `columns[].path` sequence does not match the schema's leaf
sequence exactly — including a missing or an extra entry, which such a
mismatch also catches.

```jsonc
"columns": [
  { "path": "datetime",                 // REQUIRED. Dotted leaf path, hyparquet's `path_in_schema.join('.')`.
    "type": "INT64",                    // REQUIRED. Physical type.
    "codec": "ZSTD",                    // REQUIRED.
    "encodings": ["PLAIN"],             // REQUIRED.
    "offset": [173693, 7802616, …],      // REQUIRED. dictionary_page_offset ?? data_page_offset, absolute.
    "length": [28941, 25935, …],         // REQUIRED. total_compressed_size.
    "dict": [0, 0, …],                   // OPTIONAL. 1 where a dictionary page exists. Omit when none does.
    "num_values": 6144,                  // REQUIRED. A number = the same for every group; or an array.
    "uncompressed": [49181, 47650, …],    // RECOMMENDED. total_uncompressed_size.
    "min": ["2025-01-01T12:20:26.832Z", …],  // OPTIONAL. §6.6.1
    "max": ["2025-12-31T21:49:46.511Z", …],
    "null_count": 0 }                    // OPTIONAL. A number = the same for every group; or an array.
]
```

**Every `offset`, `length`, `num_values` and `uncompressed` value MUST be a
non-negative safe integer** (never negative, fractional, `NaN`, or past
`Number.MAX_SAFE_INTEGER`) — `parseParquetIndex` REJECTS (`reason:
'invalid'`) any that is not, because `metadataFromIndex` hands every one of
them straight to `BigInt(...)`, which accepts a value this document never
should have carried without complaint (finding 12, 2026-11-30).

Array fields are **parallel to `row_groups.num_rows`** and MUST have the same
length. A scalar in place of an array means "this value, for every row group" —
**measured**, `num_values` is 6,144 for 824 of 825 groups and `null_count` is 0
for most columns, so the collapse is not a micro-optimisation.

`offset` is the chunk's **read start**, already resolving
`dictionary_page_offset ?? data_page_offset`. A client that rebuilds hyparquet
metadata sets `data_page_offset` to it, and also `dictionary_page_offset` when
`dict[i]` is 1 — which is what hyparquet's `columnOffset =
dictionary_page_offset || data_page_offset` then reads back. Storing one
number instead of two is worth it: **computed**, `dict` as a 0/1 array costs
~1.6 KB per column against ~6 KB for a second offset array.

`uncompressed` is RECOMMENDED rather than required because only *our* byte
accounting wants it: without it `avgColumnBytesPerRow` (the per-row
uncompressed-geometry figure `est.outputBytes`'s model is built from) has
nothing to divide and reports `null` — "unknown" — for that column, and a
format's `estimateBytes` falls back to its generic per-row constant.
`est.readBytes` is unaffected either way: it is the summed
`total_compressed_size`, which `length` above always carries. A client MUST
degrade the OUTPUT-SIZE model (fall back to the generic estimate) rather
than refuse, and must never read a missing `uncompressed` as `0` — that is a
different, wrong answer ("this column is zero bytes"), not the same as
"unknown" (2026-11-30: found doing exactly that).

#### 6.6.1 Statistics

`min` / `max` / `null_count` are present only for the columns named in
`coverage.statistics`, and MUST hold **the value hyparquet's own footer parse
would produce** (§2): a number, a string (an ISO 8601 instant for a timestamp
column), a boolean, or `null` for "no statistic for this group". Raw bytes
that have no converted form are written as `{"b64": "…"}` and a client passes
them back as a `Uint8Array`. `null` in a `min`/`max` array means *unknown*,
and a client MUST treat it as "cannot prune this group", never as a bound.

**A column with no statistics is a correct index, not a broken one.** Our
`pruneRowGroupsByWhere()` already keeps every row group when the statistics it
needs are absent and raises `no-statistics`. The index inherits that: omitting
statistics costs bytes read, never rows.

### 6.7 `geometry` — per-row-group spatial extent

```jsonc
"geometry": {
  "column": "geometry",                   // REQUIRED. Top-level column name.
  "bbox": [[-180, -82.848736, 180, -16.247772], [-180, -22.9081, 180, 1.25424], …],
  "bbox_split": [ null, null, …, [[174.2, -18.1, 180, -16.2], [-180, -18.0, -174.1, -16.3]] ]
}
```

`bbox` is one `[xmin, ymin, xmax, ymax]` per row group in CRS84 degrees, or
`null` where none is known. It is the direct carrier of what a GeoParquet 2.0
file publishes as `GeospatialStatistics` and what a GeoParquet 1.1 file
publishes as a covering column — **one field for both**, which is the point:
`prune.js` already unifies them behind `rowGroupBBoxFromStats()`, and a client
reading an index has no reason to care which the file used. A client MUST
present it to the pruning cascade as `covering.kind === 'native'` so the
existing `basis: 'native geometry statistics'` narration is unchanged.

`bbox_split` is OPTIONAL and is the one place this format can be **better than
the footer**, not merely cheaper. **Measured: 15 of the 825 row groups in the
2025 file have an `xmin`/`xmax` of exactly −180/180** — UTM zone 01 footprints
that cross the antimeridian, whose single thrift bbox degenerates to the whole
world and prunes nothing. Parquet has no way to say "two boxes"; a published
index does. When present, an entry is an array of boxes (the antimeridian
split, same convention as `Area.bboxes`) and a client intersects against all
of them. A publisher that computes it must read rows, so it is optional and
off by default.

**Every box of a `bbox_split` entry MUST be CONTAINED in that row group's own
`bbox`** (`split.xmin >= bbox.xmin`, and so on for the other three bounds).
A box reaching outside the enclosing one is not a narrower answer, it is a
WRONG one -- pruning against it alone could discard a row the enclosing box
would correctly have kept. A client that finds a box not contained MUST
drop the WHOLE split entry for that row group (which box is wrong is not
decidable from the document alone) and fall back to the single enclosing
`bbox`, exactly as it already does for a malformed box (finding 10,
2026-11-30).

### 6.8 Hard rules

1. **`spec` is the only version check.** `cng-pqidx/1.0` is the one value a
   1.0 client accepts. A minor bump (`1.1`) MUST be additive and a 1.0 client
   MUST be able to read it by ignoring unknown keys; a major bump means a 1.0
   client refuses and falls back to the footer.
2. **Offsets are absolute** into the file named by `file.href`. An index may
   be served from a different host than the parquet file. This is what makes
   §12's local-validation path work.
3. **Every array parallel to row groups has `row_groups.num_rows.length`
   entries.** A length mismatch invalidates the document.
4. **With an index, the ROWS returned are always identical to the footer
   path's.** Anything an index does not carry degrades to "read more" or
   "fall back to the footer" — never to a narrower, wrong answer. A client
   that cannot satisfy a query from the index MUST read the footer instead.
   **`prune`, `rows`, `rowGroups` and `readBytes` are identical to the
   footer path's only when the index carries the same statistics as the
   footer for the columns a filter actually uses.** A publisher MAY narrow
   `--stats` to fewer columns than the footer effectively offers; pruning is
   then correspondingly WEAKER through the index (more row groups read,
   `no-statistics` may be raised where the footer path would not raise it),
   and — because `readBytes`/`rows` feed the ceiling check — a request that
   the footer path would pass could trip a ceiling through the index path
   that a narrower `--stats` made it unable to prune. (2026-11-30: this rule
   previously said "only its cost", full stop; corrected after review.)
5. **An index is derived data.** It MUST be reproducible from the parquet
   file's footer alone (`geometry.bbox_split` excepted, and — §6.9, pqidx
   1.1 — `computed_statistics` and a `geometry` block marked
   `derived: "data"`, both of which are reproducible from the column DATA
   instead, which is the audit `--check` performs for them).

### 6.9 `computed_statistics` — statistics derived from the data, not the footer (pqidx 1.1, additive)

Every statistic specified so far — `columns[].min`/`.max`/`.null_count`
(§6.6.1), `geometry.bbox` as built by `indexFromMetadata` (§6.7) — is a
re-encoding of what the parquet footer already says, which is what makes hard
rule 5 ("an index is derived data… reproducible from the footer alone") true
without qualification through 1.0. `computed_statistics` is the one thing in
this format that is NOT that: it is a per-row-group bound the generator
produces by **reading the column's own rows**, for a column whose footer
statistics are absent, too coarse to be worth carrying, or simply not the
question being asked (there is no "maximum across a whole column, restricted
to rows matching some other criterion" statistic a parquet footer can ever
hold).

```jsonc
"computed_statistics": {
  "population": { "min": [0, 1200, 45000], "max": [50000, 9000000, 120000] },
  "level":      { "min": [0, 2, 1] }
}
```

One object, keyed by top-level column name (need not be one of `coverage`'s
covered columns — `computed_statistics` has no dependency on the pruned
schema at all); each value a `{ min?, max? }` object of arrays **parallel to
`row_groups.num_rows`**, same convention as §6.6's parallel arrays. **Both
sides are optional** — the `"level"` entry above carries a `min` and no
`max` — and an absent side means *no claim on that side*, read as all-`null`.
A `null`
entry means *unknown for this group, never prune by it* — the same rule
`null` follows in a footer-derived `min`/`max` (§6.6.1), but **not** the same
value domain: §6.6.1 permits a number, a string, a boolean or a `{b64}` raw
byte box, where a reference implementation's reader accepts only a **finite
number, or `null`**, for `computed_statistics`. The restriction is the
reader's, not this format's: nothing here rules out a future non-numeric
computed statistic. A reference reader that meets a
`computed_statistics` block it cannot use — a string/boolean/`{b64}` entry, an
array of the wrong length, an entry that is not an object — **drops the
block and parses the rest of the document normally**. It does not refuse the
document: hard rule 1 promises a 1.0 client can read any 1.1 document by
ignoring what it adds, and refusing over this key would instead send the
client back to the full footer — a worse answer than the one a 1.0 client
gets for free. (Correspondingly, a generator MUST NOT route a non-numeric
data-computed value through `jsonableStat` and publish it as
`computed_statistics`: the reference reader would silently drop the whole
block, leaving a published claim nothing reads. `--check` refuses such a
document for exactly that reason.)
A 1.0
client ignores this key outright (hard rule 1); a 1.1-aware reader that
accepts it gets it back as `index.computedStatistics` (camelCase — the one
field this module does not round-trip verbatim, because every value is
validated on the way in, not merely passed through).

**A bound is coerced OUTWARD, never merely cast.** An INT64 column decodes
as a `BigInt`, and `Number(9007199254740993n)` is `9007199254740992` — which,
published as a `min`, claims a bound ABOVE the true minimum, and a pruner
then drops the very row group holding the match. A generator MUST compare
past the safe-integer range in `BigInt` space and publish a value guaranteed
not to exclude the truth: for a `min`, the largest double ≤ the true
minimum; for a `max`, the smallest double ≥ the true maximum (one ULP out,
where the cast rounded the wrong way). A value past the double range
entirely, and a `±Infinity` (which JSON cannot carry at all, and whose
omission would *tighten* the group's bound), are `null` — no claim — not a
rounded or skipped one.

**A block with nothing in it is a mistake, not a publication.** A named
column whose every row group yields `null` on both sides is not a numeric
column (or holds nothing but nulls): the generator refuses it rather than
writing an empty claim, because `--check` re-derives the same all-nulls and
would bless it. The same rule holds for a computed `geometry.bbox`: no row
group with a box means no `geometry` block, no
`coverage.geometry_statistics`, and the "no geometry bbox available — full
scan" warning fires exactly as it does for a file with no bbox at all.
A computed bbox also MUST NOT silently replace a footer-native one for a
different column; a generator refuses that combination and makes the
publisher choose.

**Bbox-as-computed reuses `geometry.bbox` (§6.7) rather than inventing a
second bbox field.** A plain numeric struct column (`bbox: {xmin, ymin,
xmax, ymax}`, the shape a gazetteer's own per-row bbox column takes) carries
no native `GeospatialStatistics` at all — that only ever exists for a
declared geometry/geography logical type — so there is nothing for
`indexFromMetadata`'s ordinary auto-detection to find. The generator's
`--computed-bbox <structCol>` flag fills `geometry.bbox` anyway, by reading
every row's four fields and taking the per-row-group envelope, and marks the
provenance on the block itself:

```jsonc
"geometry": {
  "column": "bbox",
  "bbox": [[-10, -5, 0, 5], [0, -5, 10, 5], null],
  "derived": "data"
}
```

`derived` is absent on a footer-native bbox (today's 1.0 behaviour,
unchanged) and `"data"` on one computed this way. A client reads `bbox`
identically either way — `rankByBounds`-style ranking and the row-group-bbox
pruning cascade both just need a correct per-group covering, and do not care
how it was produced — `derived` is provenance for an auditor, not a
different contract for a consumer. `geometry.column` MUST still be a
**covered** column (§6.7's existing rule, unchanged): a computed bbox over a
column the index does not otherwise cover is refused the same way a
footer-native one naming an uncovered column is.

**The audit property this changes, stated plainly.** Hard rule 5 used to be
unconditional: every byte of a pqidx document could be regenerated from
nothing but the parquet file's own footer, which is what let `--check`
re-derive and compare without ever reading a row of data. `computed_statistics`
and a `derived: "data"` `geometry.bbox` cannot be checked that way — there is
no footer value to compare against — so `--check` (and the generator's own
round-trip check before it writes anything) instead **re-reads the real
column data and recomputes the same min/max/bbox a fresh run would produce**,
and fails if a published value disagrees. A hand-edited `max` (or a bug in a
future generator change) is caught the same way a corrupted footer-derived
statistic already is (§11, validation #4) — just against the data instead of
the footer, because for this one block the data is the only ground truth
there is.

One consequence worth stating: **`computed_statistics`/a computed
`geometry.bbox` cost the generator a full projected read of the named
column(s)**, group by group — not free the way every other statistic in this
format is (lifted from a footer the generator already had to open). For a
column with no usable footer statistic at all (the common case this exists
for), that is still far cheaper than a client doing the same read on every
query it ever makes; for a column the footer already statisticizes well,
`--stats` remains the cheaper choice.

---

## 7. Worked example — a real excerpt

Generated from the live `year=2025/items.parquet` footer, nine columns,
statistics for `datetime` and `eo:cloud_cover`. **Every value below is real.**
Arrays are shown truncated with `…`; the real document has 825 entries in each.
Full document: **260,003 bytes**.

```jsonc
{
  "spec": "cng-pqidx/1.0",
  "generated": "2026-11-27T12:00:00Z",
  "generator": "cng-make-parquet-index/0.1.0",
  "file": {
    "href": "items.parquet",
    "byte_length": 6306673222,
    "footer_length": 7915056,
    "last_modified": "Sat, 03 Oct 2026 15:39:04 GMT"
  },
  "num_rows": 5065361,
  "coverage": {
    "columns": ["id", "datetime", "bbox", "geometry", "eo:cloud_cover",
                "thumbnail_url", "links", "platform", "constellation"],
    "complete": false,
    "file_columns": ["thumbnail_url", "type", "stac_version", "stac_extensions",
                     "id", "bbox", "links", "collection", "datetime", "created",
                     "updated", "platform", "constellation", "instruments",
                     "grid:code", "mgrs:utm_zone", "…49 more…", "assets",
                     "_month", "_hilbert", "_tile", "geometry"],
    "statistics": ["datetime", "eo:cloud_cover"],
    "geometry_statistics": ["geometry"]
  },
  "schema": [
    { "repetition_type": "REQUIRED", "name": "duckdb_schema", "num_children": 9 },
    { "type": "BYTE_ARRAY", "repetition_type": "OPTIONAL", "name": "thumbnail_url",
      "converted_type": "UTF8" },
    { "type": "BYTE_ARRAY", "repetition_type": "OPTIONAL", "name": "id",
      "converted_type": "UTF8" },
    { "repetition_type": "OPTIONAL", "name": "bbox", "num_children": 1,
      "converted_type": "LIST" },
    { "repetition_type": "REPEATED", "name": "list", "num_children": 1 },
    { "type": "DOUBLE", "repetition_type": "OPTIONAL", "name": "element" },
    { "repetition_type": "OPTIONAL", "name": "links", "num_children": 1,
      "converted_type": "LIST" },
    "… the links subtree, then datetime, platform, constellation, eo:cloud_cover, geometry …"
  ],
  "row_groups": {
    "num_rows": [6144, 6144, 6144, "…820 more…", 6144, 2705]
  },
  "columns": [
    { "path": "thumbnail_url", "type": "BYTE_ARRAY", "codec": "ZSTD",
      "encodings": ["PLAIN"],
      "offset": [4, 7661468, 15226843, "…"],
      "length": [20689, 20309, 20355, "…"],
      "num_values": 6144,
      "uncompressed": [888930, 871284, 873163, "…"] },

    { "path": "bbox.list.element", "type": "DOUBLE", "codec": "ZSTD",
      "encodings": ["PLAIN"],
      "offset": [30093, 7688602, "…"],
      "length": [70995, 53224, "…"],
      "num_values": 24576,
      "uncompressed": [199811, 196608, "…"] },

    { "path": "datetime", "type": "INT64", "codec": "ZSTD",
      "encodings": ["PLAIN"],
      "offset": [173693, 7802616, 15370019, "…"],
      "length": [28941, 25935, 27669, "…"],
      "num_values": 6144,
      "uncompressed": [49181, 49181, 49181, "…"],
      "min": ["2025-01-01T12:20:26.832Z", "2025-01-05T22:28:49.980Z", "…"],
      "max": ["2025-12-31T21:49:46.511Z", "2025-12-31T22:29:52.263Z", "…"],
      "null_count": 0 },

    { "path": "eo:cloud_cover", "type": "DOUBLE", "codec": "ZSTD",
      "encodings": ["PLAIN"],
      "offset": [316270, 7930235, "…"],
      "length": [37751, 40332, "…"],
      "num_values": 6144,
      "min": [0.0, 0.0, "…"], "max": [100.0, 100.0, "…"], "null_count": 0 },

    { "path": "constellation", "type": "BYTE_ARRAY", "codec": "ZSTD",
      "encodings": ["PLAIN_DICTIONARY"],
      "offset": [611215, 7885893, "…"],
      "length": [69, 74, "…"],
      "dict": [1, 1, "…"],
      "num_values": 6144 },

    { "path": "geometry", "type": "BYTE_ARRAY", "codec": "ZSTD",
      "encodings": ["PLAIN"],
      "offset": [7362609, 15060345, 22598765, "…"],
      "length": [298859, 151989, 167374, "…"],
      "num_values": 6144,
      "uncompressed": [888235, 451088, 497211, "…"] }
  ],
  "geometry": {
    "column": "geometry",
    "bbox": [
      [-180, -82.848736, 180, -16.247772],
      [-180, -22.908100, 180, 1.254240],
      [-180, -0.088460, 180, 64.015430],
      "…822 more…"
    ]
  }
}
```

Two things to notice in the real numbers. First, `constellation` has
`dict: [1, …]` and 69-byte chunks — a dictionary-only column where the
`dictionary_page_offset` is what must be read, which is why §6.6 stores the
resolved start. Second, the first three `geometry.bbox` entries are the
degenerate `−180 … 180` spans of §6.7: the file is sorted by `(_tile,
datetime)` and UTM zone 01 sorts first.

---

## 8. Discovery

The requirement is that a client learns a part has an index **without a
speculative request that 404s on every dataset that has none**. That cost is
real and already paid today: `c1-layout-experiments.md` lines 18–19 records
the explorer's footer path as "three sequential requests (a 404 probe for
`<stem>.idx.json`, the 8-byte tail, the footer)", and `app.js`'s `sidecars`
flag exists only to suppress it.

It also has to survive an item with **several** data assets, which is not
hypothetical: **measured**, `year=2026/2026.json` has five assets with
`roles: ["data"]` — `data`, `live`, `live-09`, `live-10`, `live-11` — and only
`items.parquet` has an index published beside it (`items.idx.json` is 1,111,849
bytes; `live.idx.json` and `live-11.idx.json` both 404). So presence is a
**per-part** fact, not a per-dataset one, and the binding from index to data
asset must be explicit.

### Recommended primary: a STAC asset on the item, bound by key

```jsonc
"assets": {
  "data":       { "href": "./items.parquet",  "type": "application/vnd.apache.parquet",
                  "roles": ["data"] },
  "data-index": { "href": "./items.pqidx.json", "type": "application/json",
                  "roles": ["index", "metadata"],
                  "cng:indexes": "data",
                  "cng:index_spec": "cng-pqidx/1.0" },
  "live-11":       { "href": "./live-11.parquet", "roles": ["data"] },
  "live-11-index": { "href": "./live-11.pqidx.json", "type": "application/json",
                     "roles": ["index", "metadata"], "cng:indexes": "live-11",
                     "cng:index_spec": "cng-pqidx/1.0" }
}
```

- **`roles: ["index", "metadata"]`** is what makes it findable without knowing
  the key convention, and `metadata` keeps any existing STAC client from
  mistaking it for data. `index` is not a registered STAC role; this draft
  proposes it, which is the same posture as `spec-draft/README.md`'s two
  gazetteer extensions.
- **`cng:indexes: "<data asset key>"`** is the binding, and it is required
  rather than inferred because the 2026 item above is exactly the case a
  naming convention gets wrong. The `<key>-index` key naming is a readable
  convention, not the contract.
- **`cng:index_spec`** lets a client skip an index whose major version it does
  not speak without fetching it.
- It costs **zero extra requests**: `partitions.js`'s `enumerateStacItems()`
  already fetches every item document to find the data asset's href
  (**measured: 13 requests, 28 KB** for this collection). The index href is
  sitting in the same JSON.

### Also specified, in order of precedence

1. **`parts[].indexUrl` on the `DatasetDescriptor`** — the escape hatch, and
   the thing that makes the whole feature testable (§12). It extends recipe
   3d's part shape:

   ```js
   source: {
     kind: 'parquet-set',
     parts: [{ url: 'https://…/items.parquet',
               indexUrl: 'https://…/items.pqidx.json',
               bbox: [...], rowCount: 5065361, interval: [...] }],
   }
   ```

   and for `kind: 'parquet'`, a sibling `source.indexUrl`. Explicit beats
   everything; a `null` means "there is none, do not look".
2. **`source.indexNaming` on the descriptor** — an opt-in template for a
   catalog that cannot change its item documents:
   `indexNaming: '{stem}.pqidx.json'` (`{stem}` = the part URL minus
   `.parquet`). **Opt-in only.** This is the one mechanism that can 404, and
   it exists because the published Sentinel-2 items cannot be edited from here.
3. **A collection-level field is specified but not a discovery mechanism.**
   `collection['cng:index_spec']` MAY advertise that the collection publishes
   indexes, which a UI can show; it MUST NOT be read as "every part has one",
   because the 2026 item proves parts differ.

### Rejected

- **A bare naming convention as the default.** One 404 per part per dataset
  that has no index, on every dataset — the cost the brief rules out.
- **A `link` with `rel: "index"` on the item.** Links point at documents, not
  at a sibling of a specific asset, and there is no place to put the binding
  to the data asset key.

---

## 9. Client behaviour in `@cngeo/extract-core`

### 9.1 Where it plugs in

One seam: `parquet-io.js`'s `openParquetFile(url, fetchImpl, opts)` gains
`opts.index` — a resolved index URL, or `null`/absent for "no index". It
returns the same handle it returns today, `{ url, file, metadata, rowGroups,
byteLength, signal, fromCache?, fromIndex?, coverage? }`, and **everything
downstream is unchanged**: `decodeRowGroups()` reduces index-built metadata
exactly as it reduces footer-built metadata, so `prune.js`, `estimate.js` and
`engine-hyparquet.js` need no new code paths. That is the whole reason to
rebuild a thrift-shaped metadata object rather than invent a new internal
shape.

A new module, `packages/extract-core/src/parquet-index.js`, holds the format:

```js
parseParquetIndex(json, { url })   // → ParquetIndex, or throws (see 9.4)
metadataFromIndex(index)           // → a hyparquet FileMetaData (BigInts and all)
indexCovers(index, columns)        // → { ok: true } | { ok: false, missing: [...] }
```

The read path itself does not change at all: `readRows()` passes `columns` to
`parquetReadObjects`, hyparquet validates them against the pruned schema's
children, plans the chunk ranges from the rebuilt `row_groups`, and reads.

### 9.2 Coverage: what happens when a query needs more than the index has

**Detected synchronously, before any request, from `coverage.columns`.** The
projection is already computed during planning (`columns.js` /
`estimate.js`'s `allColumns`), and the pruning cascade's needs are known from
the descriptor's `table` and the `FilterSpec`. Three cases:

| the query needs | index says | what happens |
|---|---|---|
| columns ⊆ `coverage.columns` | — | index used. One request, no footer. |
| a column outside `coverage.columns` | — | **footer read instead**, before the index is even fetched when the index was already parsed/cached; otherwise the index fetch is wasted (0.25 MB) and the footer follows. `estimate()` raises `index-partial` naming the missing columns. |
| statistics for a `where`/time column the index does not carry | `coverage.statistics` | index used, pruning degrades, existing `no-statistics` warning fires. **No footer read** — reading 7.55 MB to prune better than 21 of 825 groups is a bad trade, and the publisher chose this. |
| a geometry bbox the index does not carry | no `geometry` block | index used; `row-group-bbox` reports `basis: 'no covering — full scan'`. A publisher who omits it has made every area query a full scan, which the generator warns about (§11). |

The ordering matters and is the one place the design costs something: a
*mixed* workload against the same part — our imagery search (9 columns) and
then a `download()` of all 57 — pays the index once and then the footer once.
That is 0.25 MB of waste, and it is the right trade against the alternative
(never using the index unless `complete: true`).

### 9.3 Composition with the plan cache and `warm()`

`plan-cache.js` keys footers by the parquet URL and stores `{ metadata,
rowGroups, byteLength, lastModified }`. Three changes, all additive:

1. The cached value gains **`coverage`** (`null` = a real footer, i.e.
   satisfies everything). `openCachedParquetFile()` checks the cached entry's
   coverage against this call's projection; on a miss it calls
   `cache.evict(url)` and reloads with `index: null`, so the next caller gets
   the footer from cache. The key stays the parquet URL, which keeps
   `partListingKey`, `evict` and `maxAgeMs` exactly as they are.
2. The loader fetches **the index when `opts.index` is set and the projection
   fits, otherwise the footer**. Loads are still shared, still run without any
   caller's signal, and a failure is still not kept — so an index fetch that
   fails leaves the next caller to try the footer.
3. The staleness checks in `sizeCheckedFetch()` are already per-read and
   already evict; they gain only the `'index-stale'` reason and the index's
   declared `byte_length` as the planned size.

`ImagerySearch.warm()` (`imagery-search.js`) improves without changing:
`describeDataset()` reads a footer only for a single-file item table, so for
partitioned Sentinel-2 it currently settles the profile against the
collection's declared columns alone. With indexes it can afford to open the
newest part during `warm()` — **0.25 MB instead of 7.55 MB** — and settle the
profile against something real. This is only safe because of
`coverage.file_columns` (§6.3): without it, settling against a pruned schema
would silently delete `timeColumn`, `assets` and `title` from the profile.
`schemaColumns()` MUST return `coverage.file_columns` when it has it, and
`null` (meaning "not known") when it does not — never the pruned list.

### 9.4 Error codes and warnings

Per this repo's rule that the `code` is the API, the design adds **no new
error code** and **two new warning codes**.

- **No new error code.** An index that cannot be used is not an error: it is a
  fallback. `parseParquetIndex()` rejecting a document (wrong `spec`, a
  parallel array of the wrong length, a half-covered struct, unparseable JSON,
  a non-200) is caught at the seam, logged as a warning, and the footer is read.
  A genuinely unreadable *file* still raises the existing
  `DATASET_UNRESOLVED`.
- **Staleness reuses `DATASET_UNRESOLVED`** with `retryable: true` and
  `context: { url, reason: 'index-stale', plannedBytes, actualBytes,
  plannedLastModified, lastModified, indexUrl }` — the same shape
  `sizeCheckedFetch()` raises today with `reason: 'file-changed'`, so
  `isFileChanged()` keeps working and a caller that retries gets the footer
  path (the index is evicted with the entry).
- **New `EstimateWarning` codes**, flat per AGENTS.md ("all twelve codes above
  are FLAT on the warning object"):
  - `index-unusable` — `{ indexUrl, reason }` where `reason` is one of
    `'spec'`, `'invalid'`, `'fetch-failed'`, `'stale'`. "A published index was
    found and not used; the footer was read instead."
  - `index-partial` — `{ indexUrl, missing: string[] }`. "The index does not
    cover these columns, so the footer was read."

Both are informational — a UI should not surface them to an end user — but
they are the only way to tell a 0.25 MB plan from a 7.55 MB one after the
fact, which is exactly what a verification script needs.

### 9.5 What `estimate()` reports

- `est.requests` **is unchanged in count**: one metadata request per part
  either way (**measured: 35** for the query in §10, as 13 listing + 1
  metadata + 21 row groups). The index's win is bytes and latency, not
  request depth, and the estimate must not pretend otherwise.
- `est.readBytes` stays `exact: true` **either way** — it sums
  `total_compressed_size`, which every index carries regardless of
  `uncompressed`. It has never included the footer/index read itself, and
  should not start. What `uncompressed`'s absence degrades is
  `est.outputBytes`'s *model*: with no per-row uncompressed-geometry figure,
  a format's `estimateBytes` falls back to its generic per-row constant,
  the same fallback a geometry column with no chunks at all gets — not,
  as an earlier implementation of this format did, a figure of zero.
  (Implementation note, 2026-11-30: this was found reading `0` for a
  missing `total_uncompressed_size` instead of omitting the field;
  `avgColumnBytesPerRow` now returns `null` — "unknown" — when no chunk of
  a column declared one, which is what makes the fallback apply instead of
  a silently zeroed geometry term.)
- `est.prune` stages are **identical**, by construction: the same
  `rowGroupBBoxFromStats()` runs over the same numbers.
  `row-group-bbox`'s `basis` stays `'native geometry statistics'` when the
  index carries `geometry` (§6.7). A new, optional field on the estimate —
  `est.metadataSource: 'footer' | 'index' | 'mixed'` — says which path was
  taken per plan; this is additive and a consumer that ignores it is correct.

### 9.6 The Node/bundler injection seam

**None is needed.** The index path is `fetch` + `JSON.parse` + object
construction; it loads no library. The one module it touches,
`parquet-index.js`, is pure. The existing `setHyparquetModules()` seam still
covers the read, and `loadHyparquet()` is not even reached when a plan is
answered from an index and no rows are read — a small, real improvement for
`estimate()`-only callers.

---

## 10. Effect on the measured query

**Query:** Nairobi `[36.6, -1.5, 37.1, -1.1]`, `2025-06-01T00:00:00Z` …
`2025-07-01T00:00:00Z` `[)`, nine columns, `limit: 200`, against
`sentinel-2-c1-l2a`.

### Today — measured, live, 2026-11-27, from a laptop in Europe

`estimate()` via `core.estimate(dataset, area, filter)`:

| | requests | bytes | time |
|---|---|---|---|
| `resolveDataset` (collection.json) | 1 | 28,211 | 792 ms |
| part enumeration (12 item docs) | 12 | ~28,000 | — |
| **the footer of `year=2025/items.parquet`** | **3** | **7,915,057** | — |
| *estimate() total* | *17* | *7.63 MB* | *2,974 ms* |

The three footer requests are `remoteByteLength`'s `bytes=0-0` probe (1 byte),
hyparquet's 64 KiB tail (65,536 bytes), and the rest of the footer
(7,849,520 bytes) — strictly sequential, and nothing can overlap them.

Pruning: `part-time` 12 → 1, `part-bbox` 1 → 1, **`row-group-bbox` 825 → 21**
(`basis: 'native geometry statistics'`), `row-group-stats` 21 → 21,
`row-group-where` 21 → 21. `est.requests` 35, `est.readBytes` 8,284,794
(`exact: true`), `est.rows` `{min: 0, max: 200, estimate: 200, exact: false}`.

`queryRows()` on a cold cache: **100 requests, 15.51 MB, 9,265 ms, 18 rows**,
of which `items.parquet` accounts for 87 requests / 15.46 MB = the 3 footer
requests again plus **84 range reads of 7.91 MB** for 21 row groups.

### With an index — measured for the read, computed for the delta

I built the §7 index from the real footer and ran the same query from it:
rebuild the metadata, prune, and read with hyparquet against the live object.

```
sidecar raw 260,003 B · 21 of 825 row groups selected
read 21 groups in 2,623 ms: 84 range requests, 7.91 MB
rows matching Nairobi bbox + June 2025: 18
geometry decoded as: Polygon
```

**Identical selection (21), identical requests (84), identical bytes (7.91
MB), identical answer (18 rows).** The only thing that changes is the metadata
step:

| | today (measured) | with an index (measured where marked) |
|---|---|---|
| metadata requests per part | **3**, sequential | **1** |
| metadata bytes per part | **7,915,057** | **260,003** raw *(measured file size)*; 90 KB if a host gzips |
| cold `estimate()` requests | 17 | 15 *(computed: 3 → 1)* |
| cold `estimate()` bytes | 7.63 MB | **0.31 MB** *(computed)* |
| row groups selected | 21 | **21** *(measured)* |
| row-group range requests | 84 | **84** *(measured)* |
| row-group bytes | 7.91 MB | **7.91 MB** *(measured)* |
| rows returned | 18 | **18** *(measured)* |

So: **−2 requests and −7.65 MB on the cold metadata step, 30× less metadata,
and no change to anything else.** I am not quoting a wall-clock saving: the
2,974 ms `estimate()` and the 2,623 ms index read were measured on different
runs against a CDN whose `server-timing` varied between 0.9 s and 2.3 s for
the same object, and AGENTS.md's own figure for this footer is 1.3–3 s. The
honest claim is the byte and request count.

### Can an index cut row groups, or requests per group?

**Row groups: no, not with the same statistics** — by construction it carries
what the footer carries, so it selects the same 21. The one exception is real
but narrow: `geometry.bbox_split` (§6.7) would prune the **15 of 825** groups
whose footer bbox degenerates to −180…180. For a Nairobi query those 15 are
already excluded by latitude; for a Fiji or Chukotka query they are the whole
answer, and today they cannot be pruned at all.

**Requests per group: yes, and the index is what makes it safe to try.**
hyparquet's `parquetPlanGroup` already coalesces selected chunk ranges across
gaps of up to `columnGapLimit = 8 KiB`, which is where 12 leaf chunks become 4
requests per group. **Measured** gap distribution in one selected group: eight
of the twelve chunks are contiguous (`thumbnail_url` → `datetime`, offsets
7,661,468 → 7,828,551), then a 55 KiB gap to `platform`, a 43 KiB gap to
`eo:cloud_cover`, and a **6,924 KiB** gap to `geometry`. Over all 21 groups
(**computed** from the real offsets):

| merge gap | requests | bytes read |
|---|---|---|
| 0 (no coalescing) | 126 | 7.90 MB |
| **8 KiB (hyparquet's default, i.e. today)** | **84** | **7.91 MB** |
| 64 KiB | **42** | 10.03 MB |
| 256 KiB … 4 MiB | 42 | 10.03 MB |
| whole group | 21 | 152.58 MB |

*(Implemented and measured live in §18. The computed table is right to
within two requests — 44, not 42, because the waste bounds the
implementation adds decline one merge per row group — and the predicted
+2.1 MB is exact. What the table cannot say, and §18 measures, is that
those 40 saved requests buy no time at 12 concurrent reads.)*

**64 KiB halves the request count for +2.1 MB.** That is a good trade on a
high-latency link and a bad one on a fast one, which is exactly why it should
be a knob and not a default. hyparquet's own `prefetchAsyncBuffer` is not
reachable (confirmed: `node_modules/hyparquet/src/index.js` re-exports from
`indexes.js`, `metadata.js`, `read.js`, `scan.js`, `query.js`, `snappy.js`
and `utils.js` — `plan.js`, where it lives, is not among them), so the client
would supply its own coalescing `AsyncBuffer` — about
25 lines, and the explorer's `regionBuffer()` (`search.js` line 207) is the
working precedent. **This is independent of the index format** and listed as a
separate implementation step; the index merely makes the byte ranges available
early enough to plan a budget against. Carrying page-level information would
go further, but the 2025 file publishes **no page index at all** (0 of 61
chunks), so a generator would have to scan page headers through 6.3 GB to
produce it. Out of scope for 1.0.

---

## 11. The generator

`tools/make-parquet-index.mjs` in this repo. Node, hyparquet only (already a
dependency), no build step — the same shape as the existing
`docs/verify-snippets.mjs`.

```
node tools/make-parquet-index.mjs <parquet file or https URL>... [options]

  --columns a,b,c        Top-level columns to cover. Default: every column.
  --columns-from <file>  One column name per line (so a long list lives in the catalog repo).
  --stats a,b            Columns to carry min/max/null_count for.
                         Default: every numeric, temporal and boolean covered column.
                         (Long-string columns are excluded by default: measured, `links`
                         and `thumbnail_url` cost 297 KB and 251 KB of a 260 KB file.)
  --geometry <col>       The column whose per-row-group bbox to carry.
                         Default: the one column that has GeospatialStatistics, else the
                         declared GeoParquet covering, else none (and a warning).
  --computed-stats a,b   §6.9 (pqidx 1.1, additive): columns to carry a DATA-DERIVED
                         min/max for, read from the rows themselves rather than the
                         footer's own statistics -- for a column the footer does not
                         statisticize at all, or not usefully. A column that yields
                         no bound in ANY row group is refused, not published.
  --computed-bbox <col>  §6.9: a struct column ({xmin,ymin,xmax,ymax}) to compute a
                         per-row-group enclosing bbox for from the data, when the column
                         has no native GeospatialStatistics to fall back to. Fills
                         geometry.bbox, marked derived:"data"; the column must also be
                         named in --columns. Refused when no row group yields a box,
                         and when it would overwrite a footer-native bbox of another
                         column.
  --no-uncompressed      Omit total_uncompressed_size (smaller; est.readBytes stays exact
                         either way -- est.outputBytes's MODEL degrades to a format's
                         generic per-row constant instead of the real geometry figure).
  --out <path>           Default: <stem>.pqidx.json beside the input, or in $PWD for a URL.
  --indent               Pretty-print (for a worked example; never for publication).
  --check <path>         Validate an existing index instead of writing one. Exit 1 on failure.
                         Re-reads the real data to verify computed_statistics/a
                         data-derived geometry.bbox too (§6.9), not just the footer --
                         EVERY row group of every computed column unless --check-sample
                         bounds it, i.e. a full projected download of those columns.
  --check-sample N       Bound that re-read to N evenly spaced row groups: a spot check
                         of computed_statistics, not a proof. No effect on the footer
                         half of --check, which is two range requests either way.
```

Against a URL it reads only the tail and the footer (two range requests), the
same way `make_search_sidecar.mjs` `footerOf()` does — so an index can be
built for a published file without downloading it. **Measured: 0.9 s for the
7.9 MB 2025 footer.** The two §6.9 flags are the exception, by construction:
they read the named columns' real rows, which is a projected download and is
the whole point of them.

What it validates before writing, exiting non-zero on any failure:

1. Every requested column exists in the footer's schema; a missing one is
   named, not skipped (the existing tool's `KEEP` set silently skips, which is
   how one list serves two collections — convenient, and the reason an
   index can quietly cover less than intended).
2. Every covered column's **whole subtree** is kept, and the pruned schema's
   `num_children` counts are consistent — i.e. `parquetSchema()` on the output
   does not throw.
3. Every parallel array has exactly `row_groups.num_rows.length` entries, and
   the sum of `num_rows` equals the footer's `num_rows`.
4. **Round-trip:** rebuild the metadata from the document it just wrote and
   assert that, for every row group and every covered leaf, the read range
   `[offset, offset+length)` equals the one the real footer gives. This is the
   check that makes a wrong offset impossible to publish.
5. No chunk carries `file_path` (hyparquet refuses those outright).
6. `file.byte_length` matches what the source says, and — for a URL — that
   the `Last-Modified` seen on the footer read is the one recorded.

And what it warns about without failing: no geometry bbox available (every
area query becomes a full scan); a covered column with no statistics while
`--stats` named it; a document larger than 5% of the footer (which means the
column list is wide enough that the footer is the better deal).

`--check` is also the conformance checker a publisher runs in CI, and it is
the part `spec-draft/README.md`'s closing argument applies to: a JSON Schema
cannot check that an offset points at a real column chunk.

---

## 12. Migration

### For `sentinel-2-catalog`'s published `items.idx.json`

**Recommendation: a new filename, not a superset.** `<stem>.pqidx.json`
alongside the existing `<stem>.idx.json`, both emitted by the new tool, with
the old one dropped once the explorer has migrated.

Why not a superset: the new layout's whole value is that it is 0.17 MB instead
of 1.40 MB (§5). A document that also carries `v: 1` and the verbose
`groups[]` array the old reader walks is 1.40 MB **plus** the new blocks —
strictly worse than today for the explorer and worse than the footer-relative
win for us. The two layouts cannot share bytes.

Why not reuse the filename with a new body: `search.js`'s `sidecarMeta()`
returns `null` unless `sc.v === 1 && Array.isArray(sc.groups)`, so an old
reader handed a new document falls back to the footer **correctly but
silently** — the explorer would quietly lose its 1.1–1.6 s search until
someone noticed. Safe, but a regression nobody sees. Two filenames make the
transition explicit and reversible.

The explorer's own migration is small and is worth doing for its own sake:
`sidecarMeta()` becomes a reader of `cng-pqidx/1.0` (the same `big()`
revival, the same absolute offsets, the same pruned schema), and
`admittedGroups()` reads `_tile`'s `min`/`max` arrays from
`columns[]`/`coverage.statistics` instead of the bespoke `tile_min`/`tile_max`
fields. **Computed: its sidecar goes from 1,465,864 to 173,654 bytes on the
wire — 8.4× less, on a host that compresses neither.** That is a bigger
relative win than ours, and it is the argument to make to that repo.

### What the publishing side would have to change

We do not control `tge-labs`. Concretely, in `sentinel-2-catalog`:

1. `tools/make_search_sidecar.mjs` → replaced by, or made a thin wrapper over,
   this repo's `tools/make-parquet-index.mjs` with
   `--columns _tile,id,datetime,eo:cloud_cover,s2:nodata_pixel_percentage,thumbnail_url,bbox,s2:processing_baseline`
   and `--stats _tile,datetime`.
2. `tools/upload_data.py` line 74: `SIDECAR_SUFFIX = ".idx.json"` becomes a
   tuple including `".pqidx.json"`. (The gate deliberately admits a double
   suffix, not `.json`, so this is a one-line change in the intended spirit.)
3. `tools/rails/fold_live.sbatch` lines 221–223: emit and upload the new file
   beside the old. **The ordering is right and the lag is the problem.** The
   job uploads `items.parquet` first and the index is regenerated afterwards —
   but by a *printed instruction a human runs on a laptop*, which
   `tools/rails/README.md` (line 172) states plainly: "the fold makes the
   published sidecar stale; the explorer falls back to the footer until the new
   one is uploaded." So a reader never sees a new index over an old file, but
   it routinely sees an old index over a new file, for minutes to days. That is
   exactly the window §6.2's binding has to close, and it is why the binding is
   not optional: today the only thing standing in it is the explorer's
   `expectSize` check on `Content-Range`.
4. `tools/make_items.py`: add the index asset to each year's item (§8), keyed
   `<data key>-index` with `cng:indexes`. This is the only change that touches
   STAC metadata, and it is the one that makes discovery work for us without a
   404 probe.
5. **The live parts should get indexes too.** Today only `items.parquet` has
   one, and §14's bug means we do not even read the live parts yet. Once we do,
   `live-11.parquet` is 500 MB and rewritten daily — a daily index regeneration
   is two range reads and a small file.

### Validating the client end to end before anything is republished

This works today and needs nothing from `tge-labs`, because **index offsets
are absolute and the index may be served from another host** (§6.8 rule 2):

```bash
# 1. Build an index for the LIVE part, locally, from its footer alone (2 range reads).
node tools/make-parquet-index.mjs \
  https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2025/items.parquet \
  --columns id,datetime,bbox,geometry,eo:cloud_cover,thumbnail_url,links,platform,constellation \
  --stats datetime,eo:cloud_cover --out examples/imagery-search/items.2025.pqidx.json

# 2. Serve it beside the test page, with real Range support.
python3 serve.py 8000 &

# 3. Point a descriptor's part at the local index and the remote parquet.
#    source: { kind: 'parquet', url: 'https://data.source.coop/…/items.parquet',
#              indexUrl: 'http://localhost:8000/examples/imagery-search/items.2025.pqidx.json' }
node examples/imagery-search/verify.mjs 8000
```

That is exactly what the §10 prototype did (local index, live 6.3 GB object,
identical answer), so the path is proven, not proposed. The three things a
verify script should assert, in the shape
`examples/*/verify.mjs` already uses: that no request was made for a range
inside the footer, that `est.prune`'s `row-group-bbox` stage still reports
`825 → 21`, and that the scene list is identical to the footer path's.

A second, fully offline fixture belongs in `packages/extract-core/test/`: a
small parquet written by `hyparquet-writer` (already a dependency), its index
generated by the tool, and the assertion that reading through the index and
reading through the footer produce byte-identical rows.

---

## 13. Alternatives considered

**Parquet's own page index / column index.** The right answer in principle: it
is standard, it is per-page rather than per-row-group, and hyparquet reads it
(`indexes.js`, `plan.js`'s `prefetchPageIndexes`). Two reasons it is not the
answer here. It lives at the **tail of the file**, so finding it still means
reading the footer — it makes a read narrower, not a plan cheaper. And
**measured: 0 of 61 chunks in the 2025 file carry page-index pointers at all**,
so there is nothing to read; DuckDB did not write them. It also only engages
when a `filter` is passed to hyparquet, which our engine does not do. Worth
revisiting as a *separate* optimisation of the row-group read (it could cut
the 7.91 MB), not as a replacement for this.

**A metadata-only `_metadata` parquet file (the Hive/Dask convention).** One
file holding every part's row-group metadata, which is genuinely attractive
for a partitioned dataset: one request instead of one per part. Rejected for
1.0 on three counts. It is a *whole-dataset* artefact, so a daily rewrite of
one live part invalidates it and the staleness binding becomes N bindings
instead of one. Its own footer grows with the dataset, so a client reads a
footer to read a footer. And the convention has no column-subsetting notion at
all — it carries everything, which is the 11.01 MB / 3.23 MB row of §5's
table. The per-part shape also composes with `enumerateStacItems`, which
already visits each part's document. A `cng-pqidx` **set** (one document
covering several parts) is a plausible 1.1 and is why §6.1's envelope
describes exactly one file rather than implying it.

**A trimmed thrift footer the client parses with `parquetMetadata()`
directly.** The strongest alternative, and the one with the best story: zero
new reader code, zero new format, and `parquetMetadata()` already exists. Two
problems. **Size: computed at 157 bytes per (row group, leaf chunk) from the
real footer, a 12-leaf trimmed footer is ~1.55 MB** — 6× the 0.25 MB JSON,
because thrift repeats the path, type, codec, encodings and statistics per
chunk exactly as today's verbose JSON does, and `no-transform` means nobody
gzips it. **And it has nowhere to put the binding**: `file.byte_length`,
`last_modified`, `coverage`, `file_columns` and the antimeridian `bbox_split`
are all things a parquet footer has no field for, so a trimmed footer needs a
JSON file beside it anyway. The honest accounting of what JSON costs us is
about 40 lines of `metadataFromIndex()` — and the explorer has been running
that code in production since the first sidecar shipped.

**Just prefetch the real footer.** The baseline, and it is not nothing:
`ImagerySearch.warm()` already exists to move the footer off the first
search's critical path, and `createPlanCache` already keeps it for 10 minutes.
It fails on three counts that matter. It is **7.55 MB on a metered or slow
connection** whether or not it is prefetched, and **measured, the twelve parts
of this collection carry 47,736,867 bytes — 45.5 MiB — of footer between them**
(12.6 KB for 2015, 7.92 MB for 2025). It cannot be prefetched usefully for a *partitioned*
dataset, because `warm()` does not know which part a search will land on until
the area is known. And it is **three sequential requests**, so even warm it
costs three round trips. Prefetching and indexing compose: `warm()` fetching a
0.25 MB index is strictly better than `warm()` fetching a 7.55 MB footer.

**Range-read the footer's relevant slice.** Not possible: thrift compact
protocol is not seekable, and the per-row-group records are interleaved with
everything else. Reading "just the datetime column's chunks" means parsing
from the start.

---

## 14. A real bug found on the way: first `data` asset only

Reported, not fixed, per the brief.

`partitions.js`'s `enumerateStacItems()` keeps exactly one part per STAC item.
(Cite the function, not the line: it was at line 322 when this was written and
has since moved, because a concurrent change on this branch added a
`collectionDocument` parameter to the same function. The asset line below is
unchanged by that work.)

```js
const dataAsset = Object.values(item.assets ?? {}).find((a) => a.roles?.includes('data'))
  ?? Object.values(item.assets ?? {})[0];
```

**This is a real bug for current-year searches of Sentinel-2 C1, and the
measurement is unambiguous:**

| asset key | href | size | last modified |
|---|---|---|---|
| `data` | `./items.parquet` | 4,760,938,834 | **Sat, 03 Oct 2026 15:39** |
| `live` | `./live.parquet` | 1,857 | Sat, 03 Oct 2026 15:38 |
| `live-09` | `./live-09.parquet` | 210,914,244 | Sat, 03 Oct 2026 15:38 |
| `live-10` | `./live-10.parquet` | 639,786,813 | Mon, 02 Nov 2026 04:51 |
| `live-11` | `./live-11.parquet` | 500,279,140 | **Fri, 27 Nov 2026 04:56** |

All five carry `roles: ["data"]`. We keep the first, `items.parquet`, whose
bytes have not changed since **3 October**. `sentinel-2-catalog`'s own
`docs/monthly-live-report.md` describes the mechanism: the daily refresh builds
`live-MM.parquet` with `--exclude-ids-from` the year's archive file, so the
live parts hold rows that are **not** in `items.parquet` and the two are
disjoint. A periodic `fold_live` merges them in.

So `ImagerySearch` over `sentinel-2-c1-l2a` currently cannot return any scene
acquired after the last fold — **nearly two months of imagery, today** — and
it reports no warning, because `part-time` prunes against the item's declared
interval (2026-01-01 … 2026-11-27, which *includes* the missing days) while
the one file it reads stops on 3 October. A user searching "last week" gets an
empty list and a plan that says one part was selected and read. The 2015–2025
items have a single `data` asset each, so only the current year is affected —
which is the year every "what's new" query hits.

Two further notes for whoever fixes it. The fallback `?? Object.values(...)[0]`
is also order-dependent for an item with no `data` role at all. And the
explorer is *not* affected: `app.js` builds its own part list from
`s2_build.live_part_names()` rather than from the item's assets, which is why
this has not been noticed from that side.

---

## 15. Open decisions

Only the ones that genuinely need a decision; each with a recommendation.

**D1. New filename, or evolve `<stem>.idx.json` in place?**
*Recommend:* new filename `<stem>.pqidx.json`, published beside the old one
until the explorer migrates (§12). The two layouts cannot share bytes, and a
silent fallback is worse than an explicit transition.

**D2. Is `coverage.statistics` publisher-chosen, or must an index carry
statistics for every covered column?**
*Recommend:* publisher-chosen, with the generator defaulting to numeric,
temporal and boolean columns and excluding long strings. **Measured:**
statistics for all 9 of our columns is 0.818 MB against 0.248 MB for the two
that matter, and `links`/`thumbnail_url` alone account for 548 KB of the
difference. The cost of omitting one is bounded and already-handled: more row
groups read, plus the existing `no-statistics` warning.

**D3. Does a `where` filter on an un-statisticked column trigger a footer
read?**
*Recommend:* no — use the index and prune less (§9.2). Reading 7.55 MB to
possibly narrow 21 row groups is the wrong trade, and the publisher expressed
a preference by not carrying the statistic. Revisit if a real workload shows
otherwise; the knob would be `options.indexFallback: 'statistics'`.

**D4. Is `coverage.file_columns` required or recommended?**
*Recommend:* **required when `complete` is false.** I have it as RECOMMENDED
above and I am not comfortable with that. It costs ~1 KB and it closes a real
hazard: `settleProfile()` handed a pruned schema silently narrows the search
(§9.3). The alternative — `schemaColumns()` returning `null` for an index
without it — is correct but loses the `warm()` improvement for exactly the
datasets that most need it. If the answer is "required", §6.3 changes one word
and the generator always emits it.

**D5. `roles: ["index", "metadata"]` and `cng:indexes` — propose as a STAC
extension, or keep as repo-local fields?**
*Recommend:* keep repo-local for 1.0, under `cng:`, and write it up alongside
`spec-draft/README.md`'s two gazetteer extensions if it survives contact with
a second publisher. `index` is not a registered STAC role, and proposing three
things at once to the STAC community is how none of them land.

**D6. Who owns the generator?**
*Recommend:* this repo, at `tools/make-parquet-index.mjs`, with
`sentinel-2-catalog` calling it. It is the repo that defines the format, it
already depends on hyparquet, and `--check` wants to live next to the reader
it validates. The counter-argument is that a publisher should not need a
cng-specific tool to publish a format that claims to be general; the answer is
that the format is implementable from any parquet library in ~100 lines and
the tool is a reference implementation, not a dependency.

**D7. Adaptive request coalescing (§10's 42-vs-84 table) — in or out of this
work?**
*Recommend:* out, as a separate piece of work with its own measurement. It is
independent of the format, it halves request count for +27% bytes, and whether
that is a win depends entirely on the connection. Bundling it would make the
index's own effect unmeasurable.
*Decided, and the instinct was right twice over:* done separately
(2026-11-30), and the measurement that separation made possible is what shows
the halved request count buys no time at the engine's default concurrency.
§18.

**D8. `geometry.bbox_split` — specify now, or wait?**
*Recommend:* specify now as OPTIONAL, implement the client side (it is three
lines in `rowGroupBBoxFromStats()`), and do not implement the generator side
yet. It is the only thing in this format that a parquet footer cannot express,
**measured as affecting 15 of 825 row groups**, and leaving the field
unspecified means a later publisher invents their own.

**D9. An explicit "this asset is a slice of that one" binding, instead of
inferring it from `roles`?** (Code-review finding 2, 2026-11-30.)
*Not yet decided; not implemented.* `partsFromStacItem`'s rule — `roles`
exactly `['data']` and plainly parquet — is a heuristic over a STAC
convention nobody wrote down for this purpose, and it is already known to
guess wrong in one direction: an asset with a role *beyond* `data`
(`['data', 'aggregate']`) is excluded as "a different product" even when it
really is another slice of the same table, with no way for a publisher to
say otherwise. The `data-asset-skipped` warning (finding 2a; AGENTS.md's
warning table) makes the guess visible instead of silent, which is the
fix that shipped. The larger fix an explicit binding would buy — e.g.
`cng:slice_of: "<key>"` on an asset, naming the data asset it is a slice
of, the same way `cng:indexes` already names the data asset an index
asset belongs to (§8) — is not specified or implemented here.
*Recommend, for whoever picks this up:* follow `cng:indexes`'s shape
exactly (a flat string naming a sibling asset key), make it override the
`roles` heuristic rather than replace it (a collection with no such
binding keeps working exactly as today), and require it, like
`cng:indexes`, to be unambiguous without fetching anything beyond the one
item/row already in hand.

---

## 16. Implementation plan

Each step is independently testable and lands on its own. Steps 1–3 are the
format; 4–6 wire it in; 7–9 are the generator and validation; 10–11 are
documentation. Nothing before step 10 changes an API a caller sees.

**1. The format reader.** New `packages/extract-core/src/parquet-index.js`:
`parseParquetIndex()`, `metadataFromIndex()`, `indexCovers()`,
`INDEX_SPEC = 'cng-pqidx/1.0'`. Pure, no I/O, no lazy loading.
*Tests* (`packages/extract-core/test/parquet-index.test.js`): BigInt revival;
the `dict` → `dictionary_page_offset` rule; scalar-vs-array fields; `logical_type`
preserved verbatim; every rejection in §9.4 rejecting; a parallel array of the
wrong length rejected. No network.

**2. Round-trip equivalence, offline.** A fixture parquet written with
`hyparquet-writer` into `packages/extract-core/test/fixtures/`, plus a test
asserting that `metadataFromIndex(indexOf(footer))` and
`parquetMetadata(footer)` plan the **same byte ranges** for the same
`columns` and row groups, and that `parquetReadObjects` through each returns
identical rows. This is the step that makes every later one safe.
*Files:* `test/parquet-index-roundtrip.test.js`, the fixture, and whatever
small helper the generator and the test share.

**3. The generator.** `tools/make-parquet-index.mjs` with the CLI and the six
validations of §11, including `--check`. It depends on step 1's module for the
round-trip check, which is why it comes after.
*Test:* a shell-level test that builds an index for the step-2 fixture and
`--check`s it; plus one live, opt-in run against the 2025 part behind the same
"re-run before believing it" caveat `npm test`'s two integration tests carry.

**4. The `openParquetFile` seam.** `packages/extract-core/src/parquet-io.js`:
`opts.index`, a new `openIndexedParquetFile()` beside
`openCachedParquetFile()`, `fromIndex` and `coverage` on the handle, and
`sizeCheckedFetch()` extended with `reason: 'index-stale'` and the index's
declared `byte_length` as the planned size. `decodeRowGroups()` is untouched —
asserting that is part of the test.
*Tests:* `test/parquet-io.test.js` additions with a stub `fetch`: an index
used; an index that 404s falling back to the footer; a `Content-Range` total
that disagrees with `file.byte_length` raising `DATASET_UNRESOLVED` /
`'index-stale'` before any decode; `Last-Modified` drift doing the same.

**5. The plan cache.** `packages/extract-core/src/plan-cache.js` (the cached
value's `coverage`) and `parquet-io.js`'s cached path (the evict-and-reload
upgrade of §9.3).
*Tests:* `test/plan-cache.test.js`: two callers sharing one index load; a
second caller whose projection exceeds coverage getting a footer and leaving
the footer cached; `evict`/`maxAgeMs` unchanged.

**6. Planning, warnings, and the estimate.** `estimate.js` `planRequest()`
passes `index: part.indexUrl` and does the synchronous coverage check;
`index-unusable` / `index-partial` join the warning list;
`est.metadataSource`; `schemaColumns()` returns `coverage.file_columns` or
`null`, never the pruned list.
*Tests:* `test/estimate.test.js` additions asserting `est.prune` is
byte-identical between the two paths for one fixture, and that each new
warning fires exactly when §9.2's table says.

**7. Discovery.** `partitions.js` `enumerateStacItems()` and
`collectionMirrorRow()` read the index asset (`roles` contains `index`, bound
by `cng:indexes`) onto `part.indexUrl`; `dataset-resolve.js` carries
`source.indexUrl` and `source.indexNaming`. **The first-data-asset bug (§14)
is a separate commit in this same file** — same function, different fix, and
conflating them would hide one in the other's test.
*Tests:* `test/partitions.test.js` with the real `2026.json` as a fixture:
five data assets, one index asset, the index bound to the right part, and no
speculative request when no index asset is present.

**8. End-to-end against live data, local index.** The §12 recipe as a script:
generate the 2025 index locally, serve it with `python3 serve.py`, run the
imagery search with `indexUrl` pointing at localhost and `url` at the live
object, and assert no footer-range request, `825 → 21`, and a scene list
identical to the footer path's.
*Files:* `examples/imagery-search/verify.mjs` (a new opt-in mode, following
its existing `naip` argument pattern), and the generated index under
`examples/imagery-search/` — generated, not committed.

**9. Adaptive coalescing — separate, optional.** A coalescing `AsyncBuffer` in
`parquet-io.js` behind `options.mergeGapBytes` (default 0 = today's
behaviour), measured against §10's table before it gets a default.
*Deliberately last, and droppable.*
**Done, 2026-11-30, as `options.coalesce` — and it keeps the default-0
behaviour, because the measurement did not support a default. §18.**

**10. The documentation that is the API.** `AGENTS.md` (recipe 3c and 7 gain
`indexUrl`; a new pitfall on coverage-vs-`file_columns`; the two warning
codes join the twelve), `packages/extract-core/README.md` (the warning table,
the `openParquetFile` option), and an amendment to
`docs/design/widgets-architecture.md` §2.1 / §3.4 in the style of the
2026-11-12 and -13 amendments already there.

**11. The proposal, outward.** Promote this file from `spec-draft/` once the
format has a second publisher, with a JSON Schema beside it and the §11
`--check` named as the half a schema cannot cover — the argument
`spec-draft/README.md` closes on.

---

## 17. Implementation notes

Written while implementing steps 4–8 (2026-11-27). Everything above is left
as it was drafted; this section records where the design was wrong, where it
was silent, and what was decided instead. Measurements here were taken live
on 2026-11-27 unless marked otherwise.

### Corrections to numbers above

- **§5/§7/§10's 0.248 MB for "our s2 search's 9 columns" is wrong. The real
  index is 403,399 bytes** (109,816 gzipped), built by
  `tools/make-parquet-index.mjs` from the live 2025 footer and `--check`ed
  against it. The draft's figure was computed treating `links` as one leaf;
  it is a `LIST<STRUCT>` with four leaves (`rel`, `href`, `type`, `title`),
  so the columnar block carries eight parallel arrays for it, not two.
- **That makes the index 5.10% of the footer, so §11's "warn above 5% of the
  footer" fires on the design's own primary example** — the one index this
  work exists to make. The threshold is the wrong shape: at 5.1% the index is
  still **19.6× smaller** than the footer and, more importantly, **one
  request instead of three sequential ones**, which is what the latency
  actually turns on. *Proposal:* warn above **25%**, and word it as "the
  column list is wide enough that the footer may be the better deal" rather
  than as a size rule. **The generator is left at 5% for now**, deliberately:
  the threshold is a proposal here, not a decision taken, and changing it is
  a one-line follow-up. It means `--check` on the live 2025 index prints one
  warning every time, which is noise worth seeing until the number is agreed.
- **§11's "against a URL it reads only the tail and the footer (two range
  requests)" is three.** `remoteByteLength` probes `bytes=0-0` first,
  because a `HEAD` is unreliable on the hosts this targets (GitHub Pages
  answers with the gzip length). Then hyparquet reads the 64 KiB tail and the
  rest of the footer. Measured: 2.7 s for the 2025 part, including `--check`.
- **§2's "statistics must be stored in hyparquet's converted form" needs one
  more sentence: JSON has no `Date`.** A real footer parse hands back
  `statistics.min_value` for a `TIMESTAMP` column as a `Date`; a document
  carries the ISO string, and `metadataFromIndex` passes that string
  through unconverted. Harmless here because `prune.js`'s `toEpochMs()`
  already accepts both, and asserted by a test rather than assumed.
- **§14's fix cannot be "every `data`-role asset is a part", which is what
  it reads as.** The FIRMS detections item publishes three parquet assets
  with a `data` role — `data` (the detections) and `aggregate-r5` /
  `aggregate-r8` (H3 aggregations) — and they are different TABLES with
  different schemas. Taken literally the fix turned a 27-file dataset into a
  78-file one, caught by `docs/verify-snippets.mjs`'s recipe 3b against the
  live catalog, not by any unit test. The rule implemented instead: an asset
  is a slice of the same table when it is **plainly and only data**
  (`roles` is exactly `['data']`) and **plainly parquet** (media type or
  extension); an extra, more specific role (`['data', 'aggregate']`)
  declares a different product, and another format is not a part at all.
  Sentinel-2's five live assets each carry exactly `['data']`. When nothing
  qualifies, the old first-data-asset behaviour is kept exactly, so this can
  only ever ADD parts where several files declare themselves plainly as
  slices of one table. Both real items are committed as fixtures.
- **§14's part count: 17, not 16.** `year=2024` also publishes a `live-12`
  asset, which the fix picks up. Four of the 2026 item's five data assets
  declare their own `start_datetime`/`end_datetime`, which the draft did not
  say and which is what lets a November window be narrowed to the file that
  holds November. `year=2026/live.parquet` declares none (it is empty), so it
  falls back to the item's span and is read for any 2026 window — 1,857
  bytes, 2 requests.

### Where the design was silent, and what was decided

- **An index is used only when the descriptor declares `table.columns`.**
  §9.2 says the projection "is already computed during planning", which is
  true only when the table is declared. Otherwise `planRequest` infers the
  table from the file's own schema — and inferring it from an index's
  *pruned* schema could change the answer (a different geometry column, a
  `bbox` covering that is not there), which hard rule 4 forbids outright. An
  index makes a known plan cheaper; it never decides what the plan is. In
  practice this costs nothing where it matters: every partitioned STAC
  collection declares `table:columns`.
- **A caller that passes no `index` is never handed a cached index plan.**
  §9.3's coverage check is written as "this call's projection"; a call with
  no projection at all (`describeDataset`, or any direct `openParquetFile`
  user) would read it as "nothing is missing" and get a plan over a pruned
  schema, which hyparquet then refuses rather than degrading. Such a caller
  evicts and reloads the footer, exactly as a coverage miss does.
- **Staleness needs a memo, not just an eviction.** §9.4 says a retry after
  `index-stale` "gets the footer path (the index is evicted with the
  entry)", but nothing in the design makes that true: the retry would fetch
  the same index document, rebuild the same wrong offsets and fail the same
  way for as long as the publisher took to regenerate it — which §12 itself
  measures as "minutes to days". `createPlanCache` therefore gains
  `distrustIndex(url)`/`indexTrusted(url)`: a file whose index proved stale
  takes the footer path for `maxAgeMs`, the document is not re-fetched, and
  the next caller is told (`index-unusable`, `reason: 'stale'`). `evict()`
  deliberately does not clear it. **Without a cache there is no shared state
  to remember it in**, and each call rediscovers the staleness; that is
  stated in the code rather than fixed, because a caller with no cache has
  no plan to re-use either.
- **An `estimate()` never reaches the binding check.** §6.2's "every
  subsequent range read validates the binding for free" is exactly right —
  and an estimate makes no range read. So an index-built estimate is as
  trustworthy as its index, and nothing can tell it otherwise without
  spending a request. `est.metadataSource` is the disclosure; a third
  warning code was considered and rejected, because "the plan came from an
  index" is not a warning (the estimate is the same estimate) and the two
  codes §9.4 specifies are both about an index that was NOT used.
- **`coverage.file_columns` names columns but says nothing about them.**
  §9.3's "`schemaColumns()` MUST return `coverage.file_columns`" changes
  that function's result shape: a footer gives `{ name, struct, fields }`,
  an index can only give `{ name }`. A consumer must read a missing `struct`
  as "not known", never as `false` — `settleProfile()` reading it as `false`
  would decide a struct `assets` column is a JSON string and stop a search
  reading assets it could have had. Both halves are now tested at the
  `@cngeo/stac` level.
- **`geometry.bbox_split` is read by a new function, not three lines in
  `rowGroupBBoxFromStats()`** (D8's estimate). The prune has two different
  needs: the *selection* test wants every published box, while the
  row-count selectivity heuristic wants one enclosing box per row group. So
  `rowGroupBBoxesFromStats()` returns the boxes and `rowGroupBBoxFromStats()`
  keeps returning the one box, unchanged. A row group is selected if ANY of
  its boxes meets the area, so a split can only narrow a read.
- **§9.6's "no injection seam is needed" is true; its "`loadHyparquet()` is
  not even reached" is not implemented, deliberately.** The index path uses
  hyparquet's own `asyncBufferFromUrl`, so that every byte range this path
  asks for is requested by the same code, in the same shape, as the footer
  path's — which is what makes "an index never changes an answer" testable
  rather than merely intended. Avoiding the load would mean a second reader
  implementation on the one path with no footer to check it against.
- **A STRING ISO-8601 time column gets no statistics by default**, because
  §11's default `--stats` set is "numeric, temporal and boolean" *by type*
  and such a column is a UTF8 `BYTE_ARRAY`. The index is then valid and the
  time filter prunes nothing at all (D3: prune less, never read the footer
  for it). §12's recipe passes `--stats datetime,eo:cloud_cover`
  explicitly, which is right, but §11's default deserves the caveat: for a
  scene index, name the time column.
- **Discovery gained one mechanism the design did not have: `source.indexes`,
  a map from part URL to index URL.** §8's `parts[].indexUrl` is unusable for
  a partitioned source, whose parts a caller never writes — enumeration
  produces them — and `source.indexNaming` cannot name an index that lives
  on a different host than the part unless the template can see the part's
  path. So `indexNaming`'s placeholders are `{stem}`, `{name}` and
  `{parent}` (the last directory segment, `year=2025`), and `source.indexes`
  is the exact form. Both are carried by `resolveDataset` onto the source it
  derives, and `imageryProfile(collection, { indexes, indexNaming })` is the
  caller's seam.

### What was measured, end to end

The §12 recipe, as `node examples/imagery-search/verify.mjs <port> pqidx`:
the real index served from this repo over `serve.py`, the 6.31 GB parquet
read live from source.coop, the demo's own default query (Nairobi, June
2025, limit 200). §10's claims hold exactly: **825 → 21 row groups by
`native geometry statistics`, `est.prune` identical stage for stage, the
same scene list, 84 range reads either way, `metadataSource: 'index'`, and
no footer-range request against `items.parquet` at all.**

Cost, as ranges over repeated cold runs (every request to this host varies
by seconds run to run, so single numbers would be dishonest):

| | parquet bytes | parquet requests | documents | cold search |
|---|---|---|---|---|
| footer path | 16.21 MB | 87 | 14 / 57 KB | — |
| index path | **8.30 MB** | **84** | 15 / **460 KB** | — |

| runtime | path | time to first scene | search | warm() |
|---|---|---|---|---|
| Node (2 runs each) | footer, no warm | 7.3–8.5 s | 8.6–9.2 s | — |
| | index, no warm | **2.0–2.4 s** | **3.7–4.0 s** | — |
| | footer, warmed | 1.1–1.6 s | 2.8–3.3 s | 3.3–6.1 s |
| | index, warmed | 1.1–1.5 s | 2.4–3.5 s | **1.2–2.0 s** |
| Chromium (4 runs each) | footer | 1.1–1.6 s | 2.4–3.8 s | page+warm 2.9–10.7 s |
| | index | 0.9–1.8 s | 2.7–3.4 s | page+warm 2.5–3.3 s |

So: **−7.91 MB and −3 requests on every cold search, and in Node a cold
unwarmed search roughly halves** (its time to first scene falls by about
three quarters, because the footer is the whole of what stood before the
first row read). In Chromium, where the footer read overlaps page setup and
every request is slower and noisier, the search times overlap and only the
bytes and the warm are clearly better. §10's refusal to quote a wall-clock
saving was the right instinct.

### Review fixes (2026-11-30)

An independent code review of this feature found 14 reproducible findings,
all fixed test-first, one commit per finding, on `imagery-first-load`.
What changed, briefly (see each commit for the full account):

1. **Partition enumeration.** `partsFromStacItem` now dedupes two asset keys
   that resolve to the identical part URL, so that file is never read
   twice.
2. **Skipped data assets are disclosed.** A `data`-role, plainly-parquet
   asset passed over because another asset already qualified as the slice
   (FIRMS' `aggregate-r5`/`aggregate-r8` beside `data`) now raises a new,
   informational `data-asset-skipped` estimate warning instead of vanishing
   silently; `partFromMirrorRow` shares the same selection logic instead of
   hardcoding the key `'data'`. An explicit asset binding (§15 D9) is
   recorded as a still-open decision, not implemented.
3. **A missing `uncompressed` is "unknown", not zero.** `metadataFromIndex`
   omits `total_uncompressed_size` rather than defaulting it to `0n`, and
   `avgColumnBytesPerRow` returns `null` when no chunk declared one —
   `est.outputBytes`'s model now degrades to the same generic fallback a
   dataset with no geometry statistics at all gets, instead of silently
   modelling an empty geometry column. `est.readBytes` was never affected.
4. **A stale index retries without a plan cache.** `queryRows`'s one
   re-plan now explicitly skips the index (an internal `noIndex` plan
   option) when the first failure was `isIndexStale`, so a cache-less
   caller recovers instead of rebuilding the identical wrong plan.
5. **`file.href` is checked against the part being read.** An index whose
   declared (absolute) `file.href` names a different file than the part it
   was fetched for is refused (`index-unusable`, `reason: 'invalid'`)
   before any row is read, instead of being trusted. A relative `href` is
   left unchecked, per §6.2.
6. **`make-parquet-index.mjs --check` now verifies statistics**, not just
   byte ranges: every leaf's `min`/`max`/`null_count` (Date-vs-ISO-string
   compared by epoch ms) and `geometry.bbox` against the real footer's
   `GeospatialStatistics`, per row group.
7. **`columns[]` order is enforced.** §6.4/§6.6 always required
   schema-leaf order; `parseParquetIndex` now rejects a document that
   violates it (which also catches a stray entry outside any covered
   subtree).
8. **The "index never changes an answer" claim is narrowed.** Rows are
   always identical; `prune`/`rows`/`rowGroups`/`readBytes` are identical
   only when the index carries the same statistics as the footer for the
   columns a filter uses — reworded everywhere this was stated as
   unconditional (spec hard rule 4, AGENTS.md, both package READMEs), and
   `ImagerySearch.search()`'s JSDoc corrected from "file order" to the
   `deliveryOrder: 'completion'` it has actually used.
9. **Any `cng-pqidx/1.x` minor is accepted**, not just `1.0`, per §6.8 rule
   1; only a major bump refuses.
10. **A `bbox_split` box outside its row group's enclosing `bbox` is
    dropped** (the whole split entry, falling back to the enclosing box) —
    documented as a hard requirement in §6.7.
11. **Comment-only:** `describeDataset({ columns })`'s index path needs a
    declared `table.columns`, which no single-file `@cngeo/stac` imagery
    profile dataset has; the comments implying otherwise are corrected.
12. **Every offset/length/count is validated** as a non-negative safe
    integer, documented in §6.6 — `metadataFromIndex` hands each straight
    to `BigInt(...)`, which would otherwise accept a negative or
    out-of-range value silently.
13. **`est.metadataSource` is documented as absent**, not implemented, on a
    raw-passthrough estimate: that path opens neither a footer nor an
    index.
14. **Comment-only:** the `indexNotes` dedupe key (`code` + the index's own
    URL) already reported one warning per index, not one per plan; the
    comment implying a plan-wide collapse is corrected, with a regression
    test locking the per-index behaviour in.

`download()` was checked for the same no-cache stale-index hole finding 4
describes and does not have it: it has no analogous retry at all for a
file-changed/index-stale read failure (documented, unchanged behaviour),
so there was nothing to fix the same way.

---

## 18. Adaptive coalescing: what it does, and why it is off by default

Step 9, implemented 2026-11-30 as `@cngeo/extract-core`'s `options.coalesce`
(`packages/extract-core/src/coalesce.js`). Four bounds, every one of them
necessary to make the knob safe on a file this was not tuned against:

| bound | default | what it stops |
|---|---|---|
| `gapBytes` | 64 KiB | bridging the 6.9 MB gap to `geometry` |
| `maxWasteBytes` | 1 MiB | one run accumulating many legal gaps |
| `wasteRatio` | 0.5 | merging at all on a sparse projection — the *adaptive* bound, and the one that leaves FIRMS alone with no per-file tuning |
| `maxSpanBytes` | 8 MiB | peak memory drifting past "one row group per concurrent read" |

The seam is a wrapper around the `AsyncBuffer`, applied **per `readRows`
call**: hyparquet issues a plan's whole fetch list in one tick, so one batch
is one row group's plan. Per call deliberately — merging across concurrent
reads would land two row groups in one response, which is exactly what
`deliveryOrder: 'completion'` exists to avoid, and would untie the estimate's
predicted request count from what a read really does. Every response still
passes through `sizeCheckedFetch` (so the `Content-Range` total, the 416 and
the `Last-Modified` checks, and `index-stale`, all still see it), `cache:
'no-store'`, and the same abort signal: those live below the wrapper.

### Measured, live, 2026-11-30

Nairobi box, June 2025, `limit: 200`, Node, no `warm()`, a fresh cache per
run, every pair interleaved off-then-on inside one round so a slow hour at
data.source.coop cannot bias one side. 18 scenes, 21 of 825 row groups, every
run, both ways.

| path | | parquet requests | parquet bytes | time to first scene | cold search |
|---|---|---|---|---|---|
| footer | off | 87 | 16.21 MB | 6.0–6.4 s | 7.9–8.5 s |
| footer | **on** | **47** | 18.35 MB | 4.8–5.2 s | 6.5–6.8 s |
| index | off | 84 | 8.30 MB | 2.6–4.5 s | 5.7–6.6 s |
| index | **on** | **44** | 10.43 MB | 2.6–3.9 s | 6.2–7.4 s |

(The footer rows are one fast window of 2 paired rounds; a second, slower
window of 3 rounds ran 10.9–17.6 s off against 13.6–18.9 s on, ranges that
overlap and settle nothing. The index rows are 5 paired rounds in one window
— the cleanest comparison available, since no 7.9 MB footer read is in the
way.)

So the request count halves, reliably and exactly as §10 computed, for the
+2.1 MB §10 computed. **And it is not faster.** On the index path, where the
requests are the only cost left, the run with coalescing was slower in 5
paired rounds of 5 (median ≈ 6.8 s against 6.4 s): at
`maxConcurrentRequests: 12` the +26% bytes cost more than the 40 requests
saved. At 4 concurrent reads the same query, through `queryRows`, is
marginally faster with it (7.7–8.5 s against 7.7–9.8 s), which is the
expected shape — request count binds when little is in flight, throughput
binds when much is.

FIRMS detections (`portolan-mirrors/firms-catalog`, a one-week window, 2 of
582 row groups) confirms the bounds do no harm on a file laid out
differently: **10 parquet requests → 7, for +0.05 MB**, same 3 rows, times
overlapping. And on a NARROW projection of the same s2 table — AGENTS.md
recipe 3c's four columns, verified live by `docs/verify-snippets.mjs` — the
policy declines every candidate merge and the plan is byte-identical (86
requests either way, `wasteBytes: 0`). The ratio bound is what makes that
automatic: nine columns a few tens of KB apart merge, four columns megabytes
apart do not, with no per-dataset tuning.

### What that means for the default

Off. `coalesce: undefined` is `coalesce: false`. The mechanism ships, with
its measurement, for the cases where request count is what binds and this
measurement does not reach: a browser limited to 6 connections per host, a
metered or high-RTT link, a host charged per request, a deliberately low
`maxConcurrentRequests`. Those want measuring on their own before anyone
turns it on and calls it an improvement.

### The honest-estimate half, which was NOT optional

`est.requests` reported one request per selected row group. The reader issues
one per run of nearby column chunks — **87, not 22**, on this very query. The
same two-step plan (hyparquet's `columnGapLimit`/`runLimit`, then this
policy) now computes it from the chunk offsets a footer or an index already
carries, and a unit test over a counting fake host holds the prediction to
what a real read issues, for both policies and both layouts. `readBytes` was
left alone — it is the column-chunk bytes, exact, and `effectiveCeiling`
gates on it; the bytes coalescing adds are disclosed beside it as
`est.coalesce.wasteBytes`, with `requestsWithout` for a UI that wants to show
the trade.
