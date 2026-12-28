# @cngeo/format-gpkg

GeoPackage output for `@cngeo/extract-core`: the O5 design-doc decision
(`docs/design/widgets-architecture.md` §4.5/O5), implemented and measured.

**Two writers, one format id.** Where a page can use OPFS — every current
Chromium and Firefox, no COOP/COEP headers needed — SQLite runs on the
`opfs-sahpool` VFS in a dedicated worker and writes its pages to real
storage as it goes, so peak memory does not grow with the output and the
only limit is the sink (and OPFS's own quota). Where it cannot — a private
window, an older browser, Node — the original in-memory sql.js writer
runs, with its measured `memoryFactor: 3.0` and its ≈341 MiB ceiling. The
choice is made by a capability probe, and the format reports the
capabilities of the path it actually took. See
[Two paths](#two-paths-opfs-backed-streaming-and-the-in-memory-fallback).

## What this costs your page

**~340 KB or ~586 KB (min+gz), loaded once, only when a user actually
picks GeoPackage** — whichever writer the probe chose.

| piece | raw | min+gz | measured |
|---|---|---|---|
| sql.js wasm (`sql-wasm.wasm@1.13.0`) | 659,806 B | **321,893 B** | `curl` the CDN file, `gzip -9` |
| sql.js glue JS (`sql-wasm.js@1.13.0`) | 48,788 B | **17,352 B** | same |
| this package's own code (`src/*.js`) | ~9 KB | ~3 KB | concatenated, `gzip -9` |
| **total (fallback path)** | — | **~339 KB** | |

The OPFS path is a different, larger payload — the price of flat memory
(measured 2026-11-30, same method):

| piece | raw | min+gz | measured |
|---|---|---|---|
| `@sqlite.org/sqlite-wasm@3.54.1-build1` wasm (`dist/sqlite3.wasm`) | 879,084 B | **406,595 B** | `gzip -9` of the published file |
| its ES module glue (`dist/index.mjs`) | 656,872 B | **178,587 B** | same |
| this package's own code | ~24 KB | ~7 KB | concatenated, `gzip -9` |
| **total (OPFS path)** | — | **~586 KB** | |

That is *lighter* than the design doc's original ~480 KB estimate for this
path (sql.js itself got smaller between the versions compared), and about
**27x lighter** than the `gdal3.js` alternative measured in
`experiments/e10-heavy-formats/RESULTS.md` (9.07 MB gzip for the full
driver set).

This weight is **not** paid by every page that imports
`@cngeo/extract-core`, or even every page that imports this package. It is
paid exactly once, the first time a `download()` for `format: 'gpkg'`
actually runs:

```js
import { registerLazyFormat, download } from '@cngeo/extract-core';
import { gpkgFormatDescriptor } from '@cngeo/format-gpkg';

registerLazyFormat(gpkgFormatDescriptor); // ~0 bytes: just registers the id, label, and this weight table
// ... later, only when the user picks "GeoPackage" in a format picker:
const handle = download(dataset, area, filter, { format: 'gpkg', filename: 'out.gpkg' });
// -> sql.js's wasm fetches now, cached by the registry for the rest of the page's life.
```

A format picker can read `gpkgFormatDescriptor.approxBytes` to show
"GeoPackage (+~590KB)" *before* the user commits to the fetch — the notice
Chris's original requirement asked for. Before the probe has run it spans
both payloads (`{ min: 330_000, max: 600_000, estimate: 586_000 }`);
after, it is the chosen one's (`APPROX_BYTES` or `APPROX_BYTES_OPFS`, both
exported).

If you already have sql.js loaded for your own reasons, skip the lazy path
and register eagerly instead:

```js
import { registerFormat } from '@cngeo/extract-core';
import { createGpkgFormat } from '@cngeo/format-gpkg';
import initSqlJs from 'sql.js';

registerFormat(createGpkgFormat(await initSqlJs()));
```

## Why sql.js, not gdal3.js (O5)

The design doc's O5 open item asked: hand-write the GeoPackage tables over
a minimal SQLite build (sql.js, ~480 KB estimated), or drive a real GDAL
wasm build (gdal3.js, 2–8 MB estimated)? `experiments/e10-heavy-formats/`
measured both:

- **sql.js path (this package): ~340 KB measured, and it works.** GeoPackage
  is a documented SQLite schema (the "vector features" profile needs only
  `gpkg_contents`, `gpkg_spatial_ref_sys`, `gpkg_geometry_columns`, and the
  feature table itself, with a small binary header in front of standard
  WKB for the geometry blob). Validated against real tooling, not just
  "it opens": `ogrinfo -al -so` reads every table this plugin writes
  cleanly (correct feature count, geometry type, CRS, attribute types),
  and DuckDB's `ST_Read` agrees on geometry and attribute values. A real,
  live download — FTW field boundaries for Liechtenstein, 100 rows,
  bbox-filtered — round-trips end to end and validates both ways (see
  `test/gpkg-integration.test.js`).
- **gdal3.js: 9.07 MB gzip, measured, not implemented.** Per O5's own
  framing ("gdal3.js becomes a second plugin for anyone who wants its
  other drivers and will pay for them"), this package exists because the
  light path worked; gdal3.js stays future work (`@cngeo/format-gdal`) for
  whoever needs a driver this package doesn't have (File Geodatabase
  write, for instance — see the research doc).

## What you give up versus a real GDAL build

- **No R-tree spatial index.** Measured: sql.js@1.13.0's published wasm
  build throws `no such module: rtree` on `CREATE VIRTUAL TABLE ... USING
  rtree(...)` — it isn't compiled with `SQLITE_ENABLE_RTREE`. The
  GeoPackage spec's R-tree extension is RECOMMENDED, not REQUIRED, for the
  base feature profile, so every file this package writes is still fully
  spec-valid without it (confirmed by `ogrinfo`/DuckDB above). The
  practical cost: QGIS/GDAL fall back to a full table scan for a spatial
  `WHERE` on the file, which doesn't matter at the row counts a
  bbox-pruned browser download produces.
- **No raster support.** Vector only — this plugin's whole job is the
  `gpkg` entry in extract-core's format registry, which only ever writes
  feature tables.
- **2D geometry only** (no Z/M). Every source this project reads (CGAZ,
  FTW, FIRMS) is 2D; the WKB encoder (`src/wkb.js`) throws a clear error
  rather than silently dropping a Z coordinate if that ever changes.
- **No `gpkg_extensions` metadata table.** Not needed for the base
  profile; added if a future feature needs it (e.g. an actual tiles
  extension, out of scope here).

## Two paths: OPFS-backed streaming, and the in-memory fallback

GitHub issue #3's step 2. Where the page can use OPFS, `load()` resolves
the writer in `src/opfs-writer.js` instead of the sql.js one:

- **SQLite runs in a dedicated worker, on the `opfs-sahpool` VFS.** A
  worker because `FileSystemSyncAccessHandle` exists nowhere else;
  `opfs-sahpool` rather than the default `opfs` VFS because that one needs
  `SharedArrayBuffer` and therefore COOP/COEP response headers, which a
  library whose whole premise is static files on arbitrary hosting cannot
  ask for. `opfs-sahpool` needs no headers at all.
- **The worker is a blob shim** that `import()`s the pinned
  `@sqlite.org/sqlite-wasm` URL from `src/cdn.js` — design doc §4.4 rule
  6, exactly as written ("a cross-origin script cannot be a `new
  Worker(url)` target. The wasm plugins create their worker from a Blob
  shim that `import()`s the absolute CDN URL"). Its source is assembled
  from real, unit-tested functions by `Function.prototype.toString()`
  (`src/opfs-worker-source.js`), so this package publishes no worker file
  and nothing resolves against `import.meta.url` (rule 4 is untouched).
  The `.wasm` is fetched by sqlite-wasm itself, from the same pinned
  version's `dist/`, so the JS and the wasm can never be mismatched.
- **The page keeps the schema and the encoding.** `gpkg-schema.js` derives
  the SQL and turns each engine batch into GeoPackage geometry blobs and
  SQLite-bindable values; the worker only runs statements. Both writers
  share that module, which is why they agree on content. The browser
  verifier asserts that over a fixture built for it: nulls in both
  geometry and attributes, a `Date`, a bigint past 2^53, a boolean, a
  nested value, a 40 KB row that spills onto an overflow page -- read back
  through DuckDB and compared VALUE BY VALUE, plus `ogrinfo`'s schema
  summary. What is NOT claimed is byte-identical files: SQLite's page
  allocation differs between the two, so the same fixture is 196,608 bytes
  one way and 155,648 the other.
- **Geometry blobs are transferred, not cloned**, so a batch crosses the
  worker boundary without a copy. One batch is in flight at a time, and so
  is one output chunk: `close()` reads the finished database out of OPFS in
  8 MiB slices and does not read the next one until the sink has taken the
  last. Without that second valve a slow sink would let the whole file
  queue up in `postMessage` buffers — the copy this path exists to remove,
  one layer down.
- **Reading the database back out needs two things sqlite-wasm does not
  make public**: a pool file's 4096-byte header, and the client file name
  stored in its first 512 bytes. The alternative is `exportFile()`, which
  returns the whole database as one `Uint8Array` — precisely the copy this
  work removes. So `src/sah-file.js` reads the layout, *verifies* it
  (name match plus SQLite's own magic at offset 4096, with the length
  taken from the database header's page size × page count), and falls back
  to `exportFile()` if anything does not match. That fallback is never
  silent: `close()` returns a `gpkg-opfs-whole-file-export` warning, since
  on that path peak memory is one more copy of the output and the ceiling
  the plugin declared no longer describes what happened.
- **Nothing is left in OPFS.** Each download gets its own VFS directory
  (`.cng-gpkg-<random>`), removed on success, on `abort()`, and on every
  failure path including a `close()` that throws (extract-core calls
  `abort()` when the *engine* fails, but not when `close()` does). A
  session that crashed cannot run that cleanup at all, so each worker also
  sweeps leftover `.cng-gpkg-*` directories when it opens; one belonging
  to a writer running right now holds a sync access handle on a
  `.cng-claim` file inside its directory, and the sweep removes a
  directory only if it can take that claim. The claim is staked BEFORE
  the pool is installed, because `installOpfsSAHPoolVfs()` creates its
  directory and only then acquires its handles -- so relying on the
  pool's own locks left a window in which a live writer's directory was
  deletable. A directory with no claim file is skipped too (it may be a
  writer mid-startup) and reported, so a leak is visible rather than
  silent.

### The capability probe, and why the descriptor under-promises

`probeGpkgPath()` spawns the shim worker and asks it to create, open and
delete one `FileSystemSyncAccessHandle` — no wasm is loaded, because the
answer decides *which* wasm to load. It caches, never rejects (every
refusal is a `reason`: `no-worker`, `no-opfs`, `no-sync-access-handle`,
`async-sah-close`, …), and `load()` awaits the same cached result.

extract-core reads `capabilities.memoryFactor` off whichever object it has
— the resolved plugin once `download()` has loaded one, the lazy
descriptor before that. The registry has no way to say "capabilities known
only after an async probe", and the smallest correct answer turned out not
to be adding one:

- the **plugins** each declare what they are (`streaming: true` /
  `memoryFactor: 0` for OPFS, `false` / `3.0` for sql.js), and a plugin is
  what every `download()` uses;
- the **descriptor** declares the *fallback's* numbers until the probe
  settles, so it can only ever under-promise;
- `probeGpkgPath()` then updates the descriptor in place — `capabilities`,
  `streaming`, `approxBytes`, plus `path` and `pathReason` for a UI — so a
  page that shows an estimate *before* any download gets the real numbers
  by calling it once at startup. Correctness never depends on that call.

```js
import { registerLazyFormat, formats } from '@cngeo/extract-core';
import { gpkgFormatDescriptor, probeGpkgPath } from '@cngeo/format-gpkg';

registerLazyFormat(gpkgFormatDescriptor);
const { path, reason } = await probeGpkgPath();   // 'opfs' | 'sqljs'
// -> now formats() and estimate() report the ceiling that will really apply
```

### Measured

Headless Chromium on an Apple-silicon laptop, 2026-12-02, by
`test/browser/opfs-writer.verify.mjs --measure --large`: synthetic WKB
polygons (50 rows × 20,000 vertices per batch), written through the real
`download()` into an OPFS `fileSystemSink`.

Method, because an earlier version of this table got two things wrong and
both were method problems rather than reading problems:

- **Every run is in its own throwaway *persistent* browser profile.** Same
  code, same 305.7 MB of output, the browser context the only difference:
  **6.0 s in a Playwright ephemeral context against 1.8 s in a persistent
  profile.** The ephemeral context's OPFS charges roughly 3.3× per write,
  so a throughput measured there is a measurement of Playwright. (It also
  refuses OPFS writes past ~1.05 GB while reporting a 10 GiB quota, which
  is how the difference was first noticed.) The last row keeps that
  artifact on the record.
- **The wasm is warmed before the idle baseline is sampled.** The SQLite
  runtime is a fixed cost, it differs between the two paths, and sampling
  the baseline before it loaded put that constant inside a number meant to
  be per-output-byte.
- **Medians of three runs**, each in a fresh page and renderer. The idle
  baseline alone varies by a hundred MB or so between runs, so one sample
  cannot carry a claim.

| path | profile | output | peak renderer RSS over idle | per output byte | wall | MB/s |
|---|---|---|---|---|---|---|
| OPFS | persistent | 152.9 MB | 189.6 MB | 1.24× | 0.9 s | 163 |
| sql.js | persistent | 152.9 MB | 494.7 MB | 3.24× | 0.7 s | 229 |
| OPFS | persistent | 305.7 MB | 235.2 MB | 0.77× | 1.8 s | 169 |
| sql.js | persistent | 305.7 MB | 951.4 MB | 3.11× | 1.2 s | 251 |
| OPFS | persistent | **1,222.7 MB** | 336.9 MB | 0.28× | 5.4 s | 228 |
| sql.js | — | 1,222.7 MB | *refused* — 3.6× over its own ≈341 MiB ceiling | | | |
| OPFS | *ephemeral* | 305.7 MB | 289.9 MB | 0.95× | *5.9 s* | *52* |

Read the **slope**, not any single row: between 152.9 MB and 305.7 MB of
output the OPFS path's peak grew by **0.30** bytes per output byte and the
sql.js path's by **2.99** — which is the whole claim. A single measurement
cannot show it, because peak RSS also carries fixed costs (the page, one
batch in flight, and for the OPFS path its per-download worker, which
cannot be warmed because each download gets its own) and whatever V8 has
not yet returned to the OS; on this harness the synthetic WKB each batch
allocates is itself ~16 MB a batch.

Remaining caveats: RSS is sampled, so a peak between two samples is missed
(the same limitation the issue's own Node measurements carry); renderer
RSS deliberately excludes the browser process, where OPFS file data is
cached — that is not memory the tab has to hold, and counting it measured
nothing but file traffic; and macOS memory compression makes large
readings read low.

**On speed: the OPFS path is modestly slower, not dramatically.** 163–228
MB/s against the sql.js path's 229–251 MB/s — about 1.3×, because every
page goes through a real file. A previous version of this README put the
figure at "~47 MB/s against ~210 MB/s, a fifth of the speed"; that 47
MB/s was the Playwright ephemeral context, not this writer, and the
table's own 1.2 GB row (which already ran in a persistent profile)
contradicted it at 163 MB/s without anyone noticing. **There is therefore
no speed argument for preferring the in-memory writer when OPFS is
available**, and the path is chosen by capability alone. The remaining
argument for the fallback is its smaller payload, not its throughput.

### Bringing your own sqlite-wasm

`setSqliteWasmModules` is this path's equivalent of `setSqlJsModule` and
of extract-core's `setHyparquetModules` (design doc §4.2) — for a host
that self-hosts the wasm, or a page whose CSP allows only same-origin
scripts:

```js
import { setSqliteWasmModules, probeGpkgPath } from '@cngeo/format-gpkg';

setSqliteWasmModules({ sqliteUrl: '/vendor/sqlite-wasm/index.mjs' });
// ...or replace the blob shim outright, e.g. with a bundler-built worker:
setSqliteWasmModules({ spawnWorker: () => new Worker(myWorkerUrl, { type: 'module' }) });
```

Call it before the first `probeGpkgPath()` or `load()`; both honour it, as
does `createGpkgOpfsFormat()`'s own default. It takes a **URL**, not a
module, because sqlite-wasm has to be instantiated inside the worker that
owns the sync access handles and a module object cannot cross
`postMessage`. An injected `spawnWorker` also skips the environment
pre-checks, on the same reasoning as passing one to `probeOpfsSahPool`
directly: a host that builds its own worker knows better than they do.

### INT64 precision

Both writers coerce a `bigint` attribute with `Number()`, so a value above
2^53 is not exact (9007199254740993 is written as 9007199254740992). That
is deliberate and it costs something real: `sqlite-wasm` can bind an int64
natively, where sql.js cannot, so the OPFS path gives up precision it
could have kept. The reason is the stronger guarantee — one shared encoder
means the two paths cannot write different files for the same input — and
AGENTS.md pitfall 5 is about exactly this coercion elsewhere in the
system. If you need exact int64s, write GeoParquet.

### Known limits

- **OPFS quota is the real ceiling now, and no format ceiling can see
  it.** `effectiveCeiling` reports unbounded for a streaming format on a
  disk-backed sink, which is true of this package's own memory and false
  of the storage underneath. When OPFS runs out, SQLite reports a bare
  `SQLITE_IOERR`; the worker asks `navigator.storage.estimate()` before
  cleaning up and, if the gap is under 64 MiB, raises
  **`FORMAT_QUOTA_EXCEEDED`** (a code this package adds) so a UI can offer
  GeoJSON or raw passthrough instead of showing an internal error. The
  half-written database is deleted either way. Checking the estimate *up
  front* is not possible from `FormatPlugin.open()`, which never sees the
  estimate.
- **A worker that stops answering raises `FORMAT_WORKER_TIMEOUT`** (the
  other code this package adds; retryable, since a retry spawns a fresh
  worker). Every request to the worker has a deadline, and `finish`'s
  resets on each chunk so a legitimately long stream is not cut off. It
  exists because a dedicated worker killed by the browser under memory
  pressure fires NO `error` event in Chromium: without a deadline the
  download simply hung, and `handle.cancel()` could not reach it either.
- **The whole-file fallback is capped.** If the chunked read cannot
  recognize the SAHPool layout, the database is copied out in one piece
  (`gpkg-opfs-whole-file-export`) -- but only up to the in-memory path's
  own ceiling (~341 MiB), since that is exactly the memory profile it
  has. Above it the answer is `FORMAT_CAPABILITY` rather than gigabytes
  allocated on a download the streaming ceiling waved through.
- **Browsers other than headless Chromium are not verified.** Firefox and
  Safari both have OPFS and sync access handles, and the probe is written
  to refuse Safari's older async `close()` the way sqlite-wasm itself
  does, but no test here has run in either. A refused probe is a
  fallback, not a failure, so the floor is today's behavior.
- **Quota exhaustion is verified only as a unit test**, against a faked
  storage estimate — not by filling a real disk.
- **A Playwright *ephemeral* context is not a browser, for OPFS.** It
  caps OPFS at ~1.05 GB with `QuotaExceededError` while reporting a
  10 GiB quota (measured 2026-11-30; a persistent profile took 6.4 GB
  without complaint), and it is ~3.3x slower per write (measured
  2026-12-02, same code and size). Every measurement the verifier makes
  therefore runs in a throwaway persistent profile; run it in the default
  context and you measure Playwright, which is how this README's previous
  throughput figure came to be wrong by a factor of four.

## The fallback path's memory ceiling (honest, not streaming)

Everything in this section is about the **sql.js writer**, which is what
runs where OPFS is unavailable. On the OPFS path `streaming` is `true`,
`memoryFactor` is `0`, and the ceiling is the sink's.

`FormatPlugin.streaming` is `false` there, same category extract-core's own
`geoparquet` plugin used to be in, for the same structural reason: `gpkg_contents`'
bbox and `gpkg_geometry_columns`' `geometry_type_name` are only knowable
once every row has been seen, and sql.js's `Database.export()` serializes
the *entire* in-memory database every time — there's no "append to a file
on disk" mode to stream into.

Rows ARE inserted into the open sql.js database as each `writeBatch`
arrives (bigger-downloads task 9 — GitHub issue #3's step 1), inside a
transaction, with no row data retained afterwards. Only the two values
not knowable until the last row — `gpkg_geometry_columns`'
`geometry_type_name` and `gpkg_contents`' bbox — are buffered (as a small
`Set` and four numbers, not per-row), and corrected at `close()` with two
single-row `UPDATE`s.

Peak memory while writing is still two copies of the data alive at once,
not one:

1. sql.js's in-memory SQLite database (built incrementally across
   `writeBatch` calls, comparable in size to the final `.gpkg` file, held
   in the wasm heap), and
2. the exported `Uint8Array` copy `close()` hands to the sink.

(Before task 9 there was a third copy — every row buffered in JS arrays
from `writeBatch` until `close()` — which is what `memoryFactor` dropped
from 3.5 to **3.0** for (measured again after the per-row encoding was
restored; see below). sql.js has no incremental-export mode, so this
is not a flat-memory writer; the OPFS path above is what gets there, and
this one is what a browser without OPFS still gets.)

**A chunked/incremental `export()` was investigated as a follow-up
(bigger-downloads task 10) and is not possible on this sql.js build.**
`sql.js@1.13.0` exposes no `FS`/`MEMFS`/`NODEFS` surface at all: `SQL.FS`
is `undefined`, and `Database.prototype` has exactly `close`,
`constructor`, `create_aggregate`, `create_function`, `each`, `exec`,
`export`, `getRowsModified`, `handleError`, `iterateStatements`,
`prepare`, `run`, `updateHook` — `export` and nothing chunked to depend
on. So **an OPFS-backed SQLite was the only path to a GeoPackage writer whose
peak memory doesn't scale with the output, not one option among
several** — which is what the section above now implements.

**`memoryFactor: 3.0` is measured, not estimated**, by
`test/memory-factor.verify.mjs`: synthetic WKB polygons at 2,000 rows ×
{100, 5,000, 20,000} vertices/row, one row-count/vertex-count case per
Node **process** (so one case's sql.js wasm heap can never carry into the
next), `process.memoryUsage().rss` sampled on a ~20 ms interval and kept
at its peak. The declared `3.0` comes from the 20,000-vertices/row case
**alone**, not the maximum across all three cases: at the 100-vertex case
the output is only ~4 MB while the fixed Node + sql.js-wasm baseline RSS
is ~110–150 MB, so that case's ratio (28–38×, before and after this
change alike — confirmed by re-running against the pre-task-9 writer)
is baseline overhead swamping a tiny output, not a per-byte buffering
cost, which is what `memoryFactor` is meant to measure. Rounded up from a
measured max of **2.99×** over 10 runs at the 20,000-vertex case
(2026-12-02; the ten were 1.92, 2.25, 2.25, 2.41, 2.44, 2.49, 2.56, 2.94,
2.97, 2.99). Rounding up is not a nicety: the factor DIVIDES the memory
budget, so a declaration below the measurement raises the ceiling above
what the writer costs. The 2.9 declared before this sat inside that
spread rather than above it. Measured the same way, the predecessor of
the current per-row encoding gave 2.27-2.63 over four runs, so the two
differ in their median (2.47 against 2.53) and in nothing a single run
could show.

Note also what the script's summary line used to say: it reported the max
across every case bar the smallest as "the number that belongs in
memoryFactor", which on this machine is 9.6-10.4x -- the 5,000-vertex
case, whose ~156 MB of output is still small enough for baseline and GC
noise to dominate, on both encodings. Following it would have cut the
ceiling to ~100 MiB to chase noise. It now names the large case as the
basis and prints the runs behind it.

For the row counts this system's download ceiling targets that's tens of
MB in practice, not hundreds — but it is real, and it is what
`extract-core`'s own `effectiveCeiling({ format, sink })` actually
protects a page against: because this plugin declares
`capabilities.memoryFactor: 3.0` on a `streaming: false` format, its
`outputBytes` ceiling is `memoryBudget / 3.0` — **≈341 MiB** at the 1 GiB
default `memoryBudget` — regardless of which sink the download writes to,
including a `memorySink` (the sink-exemption applies only to a format
whose `memoryFactor` is `0`; see `@cngeo/extract-core`'s README/AGENTS.md
for the full derivation). See `test/memory-factor.verify.mjs` for the
measurement script itself (run by hand, not part of `npm test`) and its
own in-script notes on why the smallest measured case is excluded from
the declared factor.

## Output-size estimates: the geometry term

`estimateBytes(schema, rows, ctx)` takes an additive, optional third
argument (`ctx.avgGeometryBytes`: the dataset's own average geometry
bytes per row, derived from parquet footer statistics by `extract-core`).
`estimateGpkgBytes` is exported and shared by the plugin and
`gpkgFormatDescriptor` — and is pure JS, so the descriptor models output
bytes without loading sql.js, which is what
`LazyFormatDescriptor.estimateBytes` requires. Called with two arguments
it falls back to the old flat per-row constant.

A GeoPackage geometry BLOB is the same WKB the source held plus an 8-byte
GP header (this writer writes no envelope), so the geometry term is
`1.05 × avgGeometryBytes + 8` — the 1.05 covering SQLite's record and
overflow-page overhead around a large BLOB — plus
`schema.length × 12 + 120` for the attribute columns and SQLite's
per-row fixed cost (record header, page padding, the rtree row).

Measured against the written file: 1,020 B/row for 795 FTW Liechtenstein
field boundaries whose WKB is 745 B/row (that's where SQLite's fixed
per-row cost shows, hence the 120), 11,725 against 10,895 for 400
geoBoundaries CGAZ ADM1 units, 37,897 against 37,052 for 218 CGAZ ADM0
boundaries.

Modelled estimate ÷ bytes actually written:

| dataset | before | after |
|---|---|---|
| 795 FTW Liechtenstein field boundaries | 84,270 / 811,008 = **0.10×** | 752,454 / 811,008 = **0.93×** |
| 218 geoBoundaries CGAZ ADM0 boundaries | 25,724 / 8,261,632 = **0.003×** | 8,529,216 / 8,261,632 = **1.03×** |

This matters here more than for a streaming format: the `blobBytes`
ceiling check above reads `est.outputBytes.max`, and before this the
number it checked modelled no geometry at all — so a GeoPackage download
could sail under a 256 MiB blob ceiling and then try to build a
multi-gigabyte database in the wasm heap.

## Running this package's tests

```
npm test -w @cngeo/format-gpkg
```

`gpkg-write.test.js` builds files in memory and validates them with the
local `ogrinfo`/`duckdb` CLIs (skips those assertions, not the whole
suite, if either is missing — see the environment-check test at the
bottom of that file, which fails loudly if validation was silently
skipped). `gpkg-integration.test.js` additionally touches the network
(the real FTW Liechtenstein file) and skips cleanly offline.
`gpkg-streaming.test.js` covers the per-batch-insert behavior itself
(rows land in the open database before `close()`, the two metadata
`UPDATE`s, `abort()` closing the database).

The OPFS path splits across three files, because Node has neither OPFS nor
`Worker`:

| what | where | covers |
|---|---|---|
| the page half | `gpkg-opfs-protocol.test.js` | request/reply sequencing against a fake worker (which emulates `postMessage`'s transfer semantics with `structuredClone`), one batch in flight, chunk backpressure and `chunk-abort` for a dead sink, the per-request deadlines (including that `finish`'s resets per chunk), every failure path telling the worker to delete its database, the probe's reporting |
| the worker half | `gpkg-opfs-worker.test.js` | the **real** worker body, imported as a `data:` module with `self`/`navigator` faked: the chunked read of a sahpool-shaped pool file, a stale in-header size not truncating it, the claim-file sweep and two workers at once, the `exportFile` fallback and its size cap, the quota code, cleanup ordering. The fake OPFS refuses a second sync access handle on one file, as a real one does -- without that every test of the sweep's interlock passed vacuously. |
| the pool-file layout | `gpkg-sah-file.test.js` | the header and SQLite-header decoding those two depend on |
| which path a page gets | `gpkg-path-choice.test.js` | the probe's effect on the descriptor, the `effectiveCeiling` each path really gets, the fall back to sql.js when sqlite-wasm cannot be imported, and `setSqliteWasmModules` |

And the part only a browser can answer:

```
node packages/format-gpkg/test/browser/opfs-writer.verify.mjs            # correctness
node packages/format-gpkg/test/browser/opfs-writer.verify.mjs --measure  # + the memory table
node packages/format-gpkg/test/browser/opfs-writer.verify.mjs --large    # + a 1.2 GB download
```

It starts its own `serve.py` (a port in 8150–8159), drives the real
`download()` through the real `opfs-sahpool` VFS and the real sqlite-wasm
from the CDN, validates the bytes it pulls back with `ogrinfo` and DuckDB,
asserts the two writers' output agrees value by value over a fixture of
nulls, a `Date`, a bigint past 2^53, a boolean, a nested value and a 40 KB
row, runs TWO writers at once against two real SAHPool VFSes, checks that
an abort and a crashed session leave no OPFS directory, and fails on any
console error.

`memory-factor.verify.mjs` is a slow, hand-run script (deliberately
**not** part of `npm test`) that re-measures the sql.js path's
`memoryFactor` in Node — see "The fallback path's memory ceiling" above.
The browser verifier's `--measure` is its OPFS-path counterpart, and
measures the same quantity (peak resident memory against output size) the
same way (sampled RSS, synthetic WKB at 20,000 vertices a row); the two
cannot share one script because one needs a process and the other needs a
tab.
