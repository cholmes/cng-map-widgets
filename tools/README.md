# tools/

## `make-screenshots.mjs`

Regenerates the fifteen card images the landing page shows, one per demo.
Each recipe drives its demo to the state worth showing, then waits for the
basemap to arrive before it shoots -- a map screenshot taken on `load` is a
grey rectangle.

```bash
python3 serve.py 8010 &
node tools/make-screenshots.mjs 8010                      # all fifteen
node tools/make-screenshots.mjs 8010 layers-demo geocoder-simple
```

Run it after anything that changes how a demo looks. The basemap swap to
`tiles.portolan-sdi.org` is what it was written for: before it, each demo's
image was shot by its own one-off script or by hand, and ten demos had no
script at all.

It reads live data, so a demo can fail on a slow fetch rather than a real
defect; the failure line carries the demo's own `#status` text, which says
which. Re-run the named demos rather than the whole set.

The variant images beside these -- `geocoder-demo/screenshot-dark-mode.png`,
`download-demo/screenshot-draw-active.png`, `raster-demo/screenshot-ftw.png`
and the rest -- document single features, are not card images, and are not in
this tool.

## `gazetteer-conformance.mjs`

Checks whether a published gazetteer catalog actually works, not just whether
it declares the right fields. A JSON Schema (or the STAC `gazetteer`
extension's validator) can confirm a Collection has the right
`gazetteer:*` keys; it cannot confirm that `name_norm` really ascends
byte-wise on its UTF-8 encoding, or that it was produced by the declared
normalization. This tool reads the actual parquet data and checks that.
See [issue #1](https://github.com/cholmes/cng-map-widgets/issues/1), "What a
JSON Schema cannot enforce."

### Usage

```bash
node tools/gazetteer-conformance.mjs <url> [options]
```

`<url>` is either:

- a legacy manifest (`index.json`, top-level `"spec": "cnmw-index/1.0"` or
  `"cng-index/1.0"`), or
- a STAC Collection declaring the gazetteer extension (an asset with
  `"roles": ["gazetteer-index"]`).

Both shapes are supported because the catalogs are mid-migration (issue #1).

```bash
node tools/gazetteer-conformance.mjs \
  https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json
```

Options:

- `--max-groups=<n>` -- max row groups sampled for the sort/normalization
  checks (default 300). Below this, every row group is read; above it, groups
  are evenly subsampled across the whole file rather than just the start.
- `--edge-rows=<n>` -- rows read from the start and end of each sampled row
  group (default 5).
- `--concurrency=<n>` -- parallel range requests (default 12).

Exits non-zero if any check FAILs. WARN does not fail the run.

### What it checks

1. **Structure** -- the document is a recognized manifest or Collection shape.
2. **Required index columns** -- `name`, `name_norm`, `level`, `bbox`, and the
   feature-id column (by whatever name it's declared under). `bbox` may be a
   struct or four flat `xmin`/`ymin`/`xmax`/`ymax` columns; either is
   accepted.
3. **Recommended columns** -- `country`, `country_name`, `parent_name`,
   `area_km2`, `source` (WARN only).
4. **The sort guarantee** -- `name_norm` ascends compared byte-wise on its
   UTF-8 encoding (`Buffer.compare`, not JS `<` or `localeCompare`). On a
   large file this samples row groups rather than reading every row: the
   first/last `--edge-rows` rows of up to `--max-groups` row groups, evenly
   spaced across the file, checking ascent within each sampled block and
   across every consecutive sampled boundary. The report says exactly how
   many rows were checked and whether it was a full or sampled pass.
5. **Normalization round-trip** -- for every sampled row,
   `normalizeName(name)` (imported straight from `@cngeo/spec`, the normative
   implementation) must equal the stored `name_norm`. A handful of mismatches
   is a FAIL: this is exactly what silently breaks prefix search.
6. **Declared counts** -- row-group count and row count, if the document
   declares them, against the parquet footer.
7. **Planning sidecar** (`cng-pqidx/1.0`, spec-draft/parquet-sidecar.md),
   if declared -- WARN on absence, never FAIL: it's an optional
   accelerator, discovered the same way the real `Geocoder` discovers it
   (`index.planning_index` on a legacy manifest; a STAC asset with
   `roles: ["index"]` bound by `cng:indexes` to the gazetteer-index asset's
   key and declaring `cng:index_spec: "cng-pqidx/1.0"`). Checked: it parses;
   `file.byte_length` matches the real parquet; it covers every
   `CONTRACT_COLUMNS` (geocoder-core) entry the file actually has;
   `name_norm` carries per-row-group min/max statistics; and a full
   round-trip against the real footer (byte offsets/lengths, statistics,
   geometry bbox for every covered column) -- reusing
   `make-parquet-index.mjs`'s own `verifyRoundTrip`, the same comparison its
   `--check` flag runs, rather than a second implementation of it. When the
   sidecar additionally carries `computed_statistics` and/or a data-derived
   geometry bbox (`pqidx 1.1`, §6.9), those are re-derived from the real
   column data and compared too -- bounded to a sample of <= 10 row groups
   (evenly spaced across the file), since this is a spot-check of a
   publisher's claim, not a second full read of their catalog.
8. **Vocabulary sidecar** (`cng-gazvocab/1.0`), if declared -- also WARN on
   absence. Discovered via `vocabulary.url` (legacy) or an asset with role
   `"gazetteer-vocabulary"` (STAC). Checked: the spec string;
   `source.byte_length` against the real parquet's actual byte length (so a
   republished index that invalidates every span in the document is
   caught); that its tokens are present and sorted ascending byte-wise,
   same rule as `name_norm` itself; and, sampled to <= 50 tokens, that each
   one really does prefix a row's `name_norm` somewhere in the first row
   group of its declared `[firstGroup, lastGroup]` span.

### Requirements

Needs `hyparquet` and `hyparquet-compressors`. They aren't in this repo's
`package.json`, but are resolvable transitively today; if that stops being
true, install them explicitly:

```bash
npm i -D hyparquet hyparquet-compressors
```

### Performance

Tested live against all three published catalogs (2026-11-20):

| catalog | index size | rows | row groups | runtime |
|---|---|---|---|---|
| geoBoundaries | 3.9 MB | 52,398 | 35 | ~8s (every row group checked, none skipped) |
| Overture divisions | 409 MB | 5,604,021 | 876 | ~27s (300/876 row groups sampled) |
| Who's On First | 604 MB | 9,478,998 | 741 | ~30s (300/741 row groups sampled) |

Metadata (the footer) is always read in full -- that's what makes the
sampling possible. Row data is only ever range-read for the sampled groups.

### Sidecar checks (task 18)

No published catalog declares a planning sidecar, `pqidx 1.1` computed
statistics, or a vocabulary sidecar yet (they're e15 experimental
candidates); checks 7 and 8 above were run instead against the amended
local collections `experiments/e15-gazetteer-sidecars/build.mjs` produces
(`node experiments/e15-gazetteer-sidecars/serve.mjs 8315 &`, then
`node tools/gazetteer-conformance.mjs http://localhost:8315/<catalog>.collection.json`,
`...bcomputed.collection.json`, `...vocab.collection.json`). Every new check
passed cleanly against every real declaration; both check's `FAIL` paths
were separately confirmed against hand-doctored (scratch-only, never
committed) copies of a sidecar and a vocabulary document. Full run output
and the doctored-fixture verification are transcribed in
[`experiments/e15-gazetteer-sidecars/RESULTS.md`, "Task 18"](../experiments/e15-gazetteer-sidecars/RESULTS.md#task-18-conformance-checks-for-the-new-declarations).
