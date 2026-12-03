# @cngeo/format-shapefile

Shapefile output for `@cngeo/extract-core`. Part of O5's research scope:
"evaluate a credible Shapefile writer, same validation bar as GeoPackage."
It was credible — zero dependencies, no wasm — so it shipped.

## What this costs your page

**Effectively nothing: ~3-5 KB of this package's own code, no wasm, no CDN
fetch.** There is no heavy dependency to lazy-load — `.shp`/`.shx`/`.dbf`
binary layout and a STORED-only ZIP container are both small enough to
hand-write (see `src/shp.js`, `src/dbf.js`, `src/zip.js`). Register it
eagerly:

```js
import { registerFormat } from '@cngeo/extract-core';
import { createShapefileFormat } from '@cngeo/format-shapefile';
registerFormat(createShapefileFormat());
```

A `shapefileFormatDescriptor` is also exported for a page that lists every
format through the lazy-registration API uniformly — its `load()`
resolves immediately, so this costs nothing extra either way.

## Memory: it streams, and what bounds it is Shapefile

This writer used to buffer every row until `close()`, declare no
`memoryFactor`, and so inherit `@cngeo/extract-core`'s generic buffering
default of 3 — which made its `outputBytes` ceiling `1 GiB / 3 ≈ 341 MiB`,
a number about a writer's heap rather than about Shapefile. A user asking
for a ~72 MB Shapefile was refused on an estimate whose *upper bound* was
600 MB; `test/reported-ceiling.test.js` is that report, pinned.

It no longer buffers. Each row's `.shp` record, `.shx` entry and `.dbf`
record are encoded and appended to a **spool** as the row arrives; the
three headers that only the end of a run knows — a file length, an overall
bounding box, a record count — are built at `close()` and streamed into
the ZIP ahead of each spooled body. See `src/spool.js` for the three
backends and `src/crc32.js` for the one trick that makes it a single pass
(a STORED ZIP's local header carries its entry's CRC *before* the bytes,
and zlib's `crc32_combine` builds that CRC from the header's and the
body's running one without re-reading a byte).

| where the bodies go | when | declares |
|---|---|---|
| **OPFS** (`navigator.storage.getDirectory()`) | every current Chromium, Firefox and Safari | `streaming: true`, `memoryFactor: 0`, `maxOutputBytes: 2 GiB` |
| **a temp file** (`os.tmpdir()`) | Node | the same |
| **the heap** | a browser where OPFS is unusable (a locked-down private window, an old engine) | `streaming: false`, `memoryFactor: 1.2` |

Unlike `@cngeo/format-gpkg`'s OPFS path, this needs no dedicated worker
and no `FileSystemSyncAccessHandle` — SQLite's VFS has to read
synchronously, where this writer only ever appends, so a plain
`createWritable()` on the main thread does.

So the thing that bounds a Shapefile download is now **Shapefile**:
`capabilities.maxOutputBytes` is 2 GiB, because `.shx` stores byte offsets
as signed int32 counts of 16-bit words and `.shp`/`.dbf` stop being
reliably readable around there. A breach is an up-front
`CEILING_EXCEEDED` whose `context.suggestedFormats` names the formats with
no such limit, instead of a late refusal about memory. Past 4 GiB the
writer refuses outright (`FORMAT_CAPABILITY`) rather than emit an
unaddressable file.

Measured, 60-vertex polygons, one child process per backend
(`node packages/format-shapefile/test/memory.verify.mjs --mb N`):

| output | temp file (= the OPFS path's shape) | heap |
|---|---|---|
| 100 MiB | 68.1 MiB — 0.68× | — |
| 200 MiB | 61.0 MiB — 0.30× | — |
| 401 MiB | 66.2 and 135.8 MiB on two runs — 0.17×, 0.34× | 450.3 MiB — 1.12× |
| 702 MiB | 130.9 MiB — 0.19× | 778.2 MiB — 1.11× |
| 903 MiB | 80.9 MiB — 0.09× | — |

Read the **ratio**, not the absolute figure: the spool path's peak sits in
a 61–140 MiB band that does not track the output at all — it is how much
garbage V8 lets accumulate between collections, which follows allocation
throughput — so the ratio falls as the output grows, which is what
`memoryFactor: 0` claims. The heap fallback's stays at ~1.1× by
construction, which is why it declares 1.2. (An earlier version of this
table quoted a single 401 MiB run as "68.7 MiB, flat"; the spread above is
what repeating it actually gives, and the harness's own gate was tightened
to match — a 128 MiB fixed allowance failed at two of these sizes on a
writer behaving exactly as claimed.)

In headless Chromium over the real OPFS spool, a 65 MiB download peaked
at 9.5 MiB of `usedJSHeapSize` (0.15×) —
`node packages/format-shapefile/test/browser/opfs-spool.verify.mjs`.

**Probe, if you show an estimate before the first download.** Which of the
two profiles is in play depends on a capability probe, and
`@cngeo/extract-core` reads a format's `capabilities` *before* any
`load()` — from the lazy descriptor, which deliberately reports the
conservative heap numbers until told otherwise. So:

```js
import { probeShapefilePath } from '@cngeo/format-shapefile';
probeShapefilePath();   // once, at startup. Costs a 4-byte OPFS write and
                        // delete; never rejects; updates the descriptor
                        // in place. `load()` awaits the same cached probe,
                        // so this is an optimization, never a requirement.
```

A blob sink (a browser with no File System Access API — Firefox and
Safari today) still caps any download at 256 MiB and refuses above it with
`SINK_QUOTA_EXCEEDED`, whatever the format streams: that is the sink's
limit, not this package's, and `effectiveCeiling` reports it as such.

**OPFS quota is invisible to any `Ceiling`** — the same gap
`@cngeo/format-gpkg` documents for its own OPFS path, and smaller here
(the spool is about the size of the output, not a database plus a copy).
Running out of room raises **`FORMAT_QUOTA_EXCEEDED`**, the code PR #14
added to `@cngeo/spec`'s taxonomy for exactly this condition, with
`context.backend` and `retryable: false`; the half-written spool is
deleted. A UI should offer `geojson`, `geoparquet` or `parquet-raw`, which
need no scratch space, rather than report an internal error. Node's
`ENOSPC`/`EDQUOT` maps to the same code.

**Leftover spools are collected.** `dispose()` runs on success, on
`abort()` and on a failure — but not when a page is closed or reloaded
mid-download, which would otherwise leave spool files in OPFS that nothing
ever removes. `sweepOpfsSpools()` runs once per session (the capability
probe starts it, without awaiting it) and removes only files this module
named, only when they are older than `SPOOL_SWEEP_MIN_AGE_MS` (24 h), and
only when OPFS lets it — `createWritable()` holds a write lock for the
life of a spool and OPFS refuses to remove a file that has one. Those two
interlocks are why this needs nothing like `@cngeo/format-gpkg`'s claim
file: a spool's name carries the `Date.now()` that created it, and no
download runs for a day.

Chromium's `.crswap` siblings are collected with them. `createWritable()`
there writes into `<file>.crswap` and renames it over the target at
`close()`, so an interrupted page leaves both an empty spool file *and* a
`.crswap` holding every byte it had written — the larger of the two
leaks, and one only a real browser reveals (the unit tests' fake OPFS has
no such file; `test/browser/opfs-spool.verify.mjs` is what found it).

## Why a `.shp.zip`, not four separate files

A Shapefile is really five sibling files (`.shp`/`.shx`/`.dbf`/`.prj`/
`.cpg`), but `extract-core`'s `Sink` writes exactly one file per
download. This package bundles them into one `.shp.zip` — the container
GDAL/`ogr2ogr`, QGIS, and ArcGIS all open directly, no manual unzip step
(`ogrinfo -al -so out.shp.zip` just works; confirmed in
`test/shapefile-write.test.js`). `terrio-js`'s own Shapefile writer
independently makes the same choice (see
`experiments/e10-heavy-formats/RESULTS.md`).

Pulling in `jszip` (measured: 37 KB gzip) to zip five uncompressed
buffers would be the one dependency this package otherwise has zero
reason to carry, so `src/zip.js` hand-writes a STORED-only ZIP instead —
in two forms over one set of record builders: `writeZipStored`, which
returns the archive, and `zipStoredStream`, which yields it in chunks and
is what the format plugin uses. STORED rather than deflated in both,
because `.shp` is float64 coordinates that deflate barely touches, and
because a compressed size cannot be declared up front the way the
streaming writer needs.

## Shapefile's real limits, surfaced as warnings — not silent mangling

This was the task's explicit bar, and it's a real format, not a
strawman: Shapefile predates Unicode-safe schemas and 64-bit file
offsets, and most JS shapefile writers just quietly truncate or drop
what doesn't fit. This package doesn't:

| limit | what happens | warning code |
|---|---|---|
| dBase field names are 10 bytes max | truncated and, on a collision, deduped with a numeric suffix | `shapefile-field-name-truncated` |
| 2D only | a WKB Z/M variant, or a `GeometryCollection`, is **refused** rather than flattened — it reaches you as a code, not a quietly dropped coordinate. The exception is a geometry that arrives already decoded (a GeoParquet 2.0 column, which hyparquet decodes itself — AGENTS.md pitfall 1): a third ordinate there is dropped with no warning. No catalog this repo reads publishes 3D geometry today | `FORMAT_CAPABILITY` |
| One shape type per file | a result that mixes incompatible geometry families (e.g. `Point` rows with `Polygon` rows — `Polygon`/`MultiPolygon` *do* coexist fine, as do `LineString`/`MultiLineString`, both via Shapefile's own multi-part encoding) is **refused**, not silently coerced | `FORMAT_CAPABILITY` (a hard error, not a warning — there is no non-corrupting way to write it) |
| ~2 GiB practical size ceiling | warned once the written file exceeds it (many real-world readers, including older ArcGIS, misbehave well before the theoretical signed-word-offset limit) | `shapefile-size-ceiling` |
| dBase `DATE` has no time-of-day | a `timestamp` value's time component is dropped | `shapefile-date-truncated` |
| dBase `N`/`F` fields are fixed-width | a value too wide for its declared field is clamped to `*` (the classic dBase overflow marker GDAL itself recognizes), not corrupted. So is a number dBase cannot express at all — `NaN`, `±Infinity`, or anything at or above `1e21`, where JS's own decimal form is exponential. GDAL reads an all-`*` numeric field back as null (verified, GDAL 3.10.3) | `shapefile-numeric-overflow` |
| dBase field widths are **bytes**, not characters | a `C` value that does not fit its 80 bytes is cut on a character boundary — never mid-UTF-8-sequence, and never through half of a surrogate pair — and the warning says how many characters were kept. A 4 MB value costs no more than an 80-byte one | `shapefile-value-truncated` |
| `INT64` arrives from hyparquet as a `BigInt` (AGENTS.md pitfall 5) | written through `BigInt` arithmetic, so a value past 2^53 is exact rather than rounded to the nearest double. The warning's `context.value` is a string for the same reason: a `BigInt` anywhere in a `DownloadResult` makes `JSON.stringify` throw | — |

**A warning is per field, not per row.** A column that needs one on every
row — a `timestamp` carrying a time-of-day, a numeric column wider than
its field, a non-ASCII name column — would otherwise produce one warning
object and one `'warning'` event per row (measured: 5,000 warnings and
875 KB of JSON for 5,000 rows, growing with the download that the spool
exists to keep bounded). They are folded by code and field, and
`context.occurrences` counts how many values each one stood for; the
message says so too, once there is more than one.

These come back on `FormatWriter.close()`'s result as `{ rows, bytes,
warnings }`; `extract-core`'s `download()` re-emits each one through its
existing `'warning'` event and attaches them to the `DownloadResult` as
`formatWarnings` (an additive change to `download.js`, documented in the
design doc's lazy-loading amendment).

## Correctness detail: ring winding

Shapefile's polygon ring-winding convention is the *mirror image* of
GeoJSON's (RFC 7946: exterior counter-clockwise, holes clockwise;
Shapefile: exterior clockwise, holes counter-clockwise). `src/shp.js`
corrects this by computing each ring's actual signed area and flipping it
if needed — not by assuming the input already follows either convention.
`test/shapefile-write.test.js` proves this isn't cosmetic: a polygon with
a real hole round-trips through DuckDB's `ST_Area` at exactly the
hole-subtracted area (64.0 for a 10×10 square with a 6×6 hole punched
out); a winding bug would report 100 (hole ignored) or a self-intersecting
mess.

## Output-size estimates: the geometry term

`estimateBytes(schema, rows, ctx)` takes an additive, optional third
argument (`ctx.avgGeometryBytes`: the dataset's own average geometry
bytes per row, derived from parquet footer statistics by `extract-core`).
`estimateShapefileBytes` is exported and shared by the plugin and
`shapefileFormatDescriptor`, so the two can never drift; called with two
arguments it falls back to the old flat per-row constant.

A shapefile shape record stores the same float64 coordinate pairs WKB
does, and the `.zip` this plugin writes is **stored, not deflated**, so
nothing is compressed away. The geometry term is therefore
`1.0 × avgGeometryBytes + 60` — the 60 being the 8-byte `.shp` record
header, the polygon record's own header (type, bbox, part counts) and the
8-byte `.shx` index entry — on top of the existing
`schema.length × 40 + 90` dBase/zip term.

Measured against the written archive: 942 B/row for 795 FTW Liechtenstein
field boundaries whose WKB is 745 B/row, 11,165 against 10,895 for 400
geoBoundaries CGAZ ADM1 units, 37,228 against 37,052 for 218 CGAZ ADM0
boundaries — 1.00–1.02× all-in once the dBase record is accounted for.

Modelled estimate ÷ bytes actually written:

| dataset | before | after |
|---|---|---|
| 795 FTW Liechtenstein field boundaries | 166,950 / 748,985 = **0.22×** | 807,101 / 748,985 = **1.08×** |
| 218 geoBoundaries CGAZ ADM0 boundaries | 54,500 / 8,115,740 = **0.007×** | 8,154,102 / 8,115,740 = **1.00×** |

## What you give up versus GeoPackage/GeoParquet

- No nested/struct columns — dBase III has no such concept (the design
  doc's `capabilities.nestedColumns: false`).
- Field names cost accuracy at 10 characters; a wide schema with similar
  prefixes will produce `FIELD_1`-style collisions.
- No native CRS — this plugin always writes a fixed WGS84 `.prj`
  (refusing non-4326 input with `FORMAT_CAPABILITY`, same as the other
  plugins in this project).

## Running this package's tests

```
node --test packages/format-shapefile/test/*.test.js
```

Validates with the local `ogrinfo`/`duckdb` CLIs (an environment-check
test fails loudly, rather than silently skipping, if either is missing).
