# Gazetteer Sidecars Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure four sidecar/client optimizations for range-mode gazetteer
search against the live catalogs, ship what passes its gate as a PR to
cholmes/stac-gazetteer and a PR here.

**Architecture:** An `experiments/e15-gazetteer-sidecars/` harness measures
everything (e14 discipline: fetch-wrapper accounting, measured vs modelled,
counts are the finding). Client changes land in `@cngeo/geocoder-core`
behind additive manifest fields that no-op on absence; the planning sidecar
reuses `cng-pqidx/1.0` (reader relocated to `@cngeo/spec`); new formats
(computed statistics, vocabulary) are additive and gated on measurement.

**Tech Stack:** Node ≥ 24, hyparquet 1.34.1 / hyparquet-compressors 1.1.3 /
hyparquet-writer 0.18.0 (pinned), plain ESM, no build step.

**Spec:** `docs/superpowers/specs/2026-12-31-gazetteer-sidecars-design.md`
(read it first; gates and anti-goals live there).

## Global Constraints

- Work on branch `gazetteer-sidecars` in an isolated worktree
  (superpowers:using-git-worktrees at execution start).
- Every new manifest/collection declaration is **additive and optional;
  absence is a complete no-op** (geoBoundaries full-load behavior must not
  change at all — it is the control).
- Parquet reads: `geoparquet: false` on metadata calls, `utf8: false` on
  every read call; coerce `number|bigint`, never test `typeof === 'number'`
  (AGENTS.md pitfalls 1, 5).
- `@cngeo/geocoder-core` keeps exactly one dependency: `@cngeo/spec`. No
  new import-map lines for existing geocoder pages.
- Sidecar JSON must be small **raw** (data.source.coop serves JSON
  uncompressed); report raw bytes, never gzipped.
- Unit tests are offline (fixtures); live-data checks go in e15 scripts and
  `verify.mjs`-style scripts, run and reported but not in `npm test`.
- Measurements: label every number measured or modelled; medians of ≥ 3;
  request counts are the finding, times are a range.
- Live catalogs are never written; sidecars + amended collection documents
  are served locally against the live parquets. Publishing is a separate
  post-review step (design doc).
- Commits: conventional prefixes (`feat(geocoder-core):`, `test:`,
  `docs:`, `exp:`); end messages with
  `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.
- Model policy: Opus subagents for design-sensitive implementation and all
  review; Sonnet for routine/mechanical tasks.

## Review Focus

Failure modes the spec implies but no obvious test exercises; each line's
test is added to the owning task:

1. **Republished parquet under a cached sidecar** → first group read's
   `Content-Range` total disagrees; client must transparently re-plan from
   the footer and retry once, surfacing a warning, never an error, never
   stale-offset rows. (Task 9)
2. **Sidecar URL serves 404 or an HTML error page** → `PLANNING_INDEX_FAILED`
   warning, footer path proceeds, search still answers. (Task 9)
3. **Sidecar without usable `name_norm` min/max** (missing from
   `coverage.statistics`, or nulls) → planning refuses the sidecar rather
   than binary-searching nothing; falls back to footer. (Task 9)
4. **Vocabulary fuzzy on a query that normalizes to empty, is < 3 chars, or
   is non-Latin script** → returns no fuzzy results, no crash, plain
   results unaffected. (Task 15)
5. **`population` holding BigInt-range values in computed statistics** →
   generator coerces via the `jsonableStat` rules; `JSON.stringify` of the
   sidecar never throws; client range-checks after `Number()`. (Task 12)

---

## Phase I — harness and control baseline

### Task 1: e15 scaffold — corpora, local server, README

**Files:**
- Create: `experiments/e15-gazetteer-sidecars/README.md`, `.gitignore`
  (`out/`), `serve.mjs`, `corpora/overture.json`, `corpora/stlouis.json`,
  `corpora/bexar.json`, `corpora/geoboundaries.json`

**Interfaces:**
- Produces: `serve.mjs` — `node serve.mjs <port>` serving
  `experiments/e15-gazetteer-sidecars/out/` with real Range support
  (copy `serve.py`'s semantics in Node, or spawn `python3 serve.py` from
  repo root; either is fine) so amended collection documents + sidecars are
  `http://localhost:<port>/...` while parquet hrefs stay absolute live URLs.
- Produces: corpus JSON shape
  `{ "prefix": [{q, expectTopIds?}], "truncation": [{q, expect: [{name, withinTop: 5}], viewport?}], "typo": [{q, expect}], "session": [["s","sa","san","san f"]], "address": [{q, expect}] }`
  — `truncation` only for overture (≥ 15 cases incl. "san" → San
  Francisco, "spring" → Springfield MO with a viewport); `typo` ≥ 20/catalog
  built by character deletion+transposition of real names (address-harness
  perturbation style, hand-checked); `address` only for stlouis/bexar
  (reuse harness exemplars).

- [ ] **Step 1: Write scaffold + corpora** (names above; README states the
  e14 method discipline and how to run).
- [ ] **Step 2: Verify server honors ranges**
  Run: `node experiments/e15-gazetteer-sidecars/serve.mjs 8315 &` then
  `curl -s -D- -o/dev/null -H 'Range: bytes=0-9' http://localhost:8315/README.md | head -3`
  Expected: `206` and `Content-Range: bytes 0-9/...`
- [ ] **Step 3: Commit** `exp(e15): scaffold, corpora, range server`

### Task 2: measure.mjs — accounting harness + baseline-today numbers

**Files:**
- Create: `experiments/e15-gazetteer-sidecars/measure.mjs`,
  `experiments/e15-gazetteer-sidecars/RESULTS.md`

**Interfaces:**
- Consumes: `Geocoder` from `@cngeo/geocoder-core` with injected hyparquet
  (`setHyparquetModules`), corpus files from Task 1.
- Produces: `node measure.mjs --catalog overture --scenario prefix [--url <collectionOrManifest>] [--runs 3] [--label today]`
  printing one JSON line per query
  `{ label, catalog, scenario, q, requests, bytes, depth, rowsReturned, topIds, ms }`
  and a summary block; `--out <file>` appends JSON lines. `depth` =
  longest chain of sequentially dependent requests, computed from a
  `globalThis.fetch` wrapper that stamps start + body-end times (e14's
  monkey-patch of `arrayBuffer`/`json`/`text`; HEAD counts 0 bytes).
  `topIds` lets later runs assert result identity.

- [ ] **Step 1: Write measure.mjs** (fresh `Geocoder` per query — cold —
  plus a `--warm` mode reusing one instance per session list).
- [ ] **Step 2: Run baseline-today on all four catalogs, all applicable
  scenarios, `--runs 3 --label today`**; record tables in RESULTS.md under
  "Baseline (unmodified client)". Expected sanity: overture cold prefix ≈ 4
  sequential depth; geoboundaries strategy `full`.
- [ ] **Step 3: Commit** `exp(e15): measurement harness + today baseline`

### Task 3: retire the HEAD — pass the declared size to hyparquet

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js` (`openRangeIndex`,
  ~`:468-510`), `packages/geocoder-core/src/geocoder.js` (call site ~`:570`)
- Test: `packages/geocoder-core/test/index-loader.test.js`

**Interfaces:**
- Produces: `openRangeIndex(parquetUrl, fetchImpl, initialFetchSize = 65_536, options = {})`
  gains `options.byteLength` (number|undefined) → passed to
  `asyncBufferFromUrl({ url, fetch, byteLength, requestInit })`. Caller
  passes `manifest.index.size`. Undefined → today's behavior.

- [ ] **Step 1: Write failing test** `test('openRangeIndex with byteLength issues no HEAD', ...)`
  — fake fetch records `(method, headers.Range)`; assert zero HEAD requests
  and first request is the footer range, against a fixture parquet buffer
  served by the fake.
- [ ] **Step 2: Run, verify fails** (`npm test -w packages/geocoder-core`,
  new test FAILs: HEAD observed).
- [ ] **Step 3: Implement** (two lines: option + call-site `manifest.index.size`).
- [ ] **Step 4: Tests pass**; also run the package's existing suite.
- [ ] **Step 5: Commit** `feat(geocoder-core): skip the size HEAD when the manifest declares index.size`

### Task 4: plain-search row-group cache

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js`
  (`searchRangeIndex` ~`:630`, `readRangeGroup` ~`:549`),
  `packages/geocoder-core/src/geocoder.js` (`_readAddressRangeGroup`
  ~`:786` — share one cache)
- Test: `packages/geocoder-core/test/index-loader.test.js`

**Interfaces:**
- Produces: `createGroupCache(maxEntries = 24)` →
  `{ get(index): Promise<rows>|undefined, set(index, promise), delete(index) }`
  (promise-keyed LRU, failed promises evicted — the `_addressGroupCache`
  semantics, extracted). `openRangeIndex` attaches `handle.groupCache =
  createGroupCache()`; `searchRangeIndex` and `readRangeGroup` consult it.
  `geocoder.js`'s `_readAddressRangeGroup` delegates to the same
  `handle.groupCache` (one cache per handle, not two).

- [ ] **Step 1: Failing tests** —
  `test('second search over overlapping groups issues no re-reads', ...)`
  (fake fetch counts group-range GETs for "sa" then "san" on a fixture);
  `test('failed group read is retried next call', ...)`.
- [ ] **Step 2: Verify fail.**
- [ ] **Step 3: Implement**, replacing `_addressGroupCache`'s internals with
  the extracted helper (its two existing tests must stay green).
- [ ] **Step 4: Full package suite passes.**
- [ ] **Step 5: Commit** `feat(geocoder-core): share one row-group LRU across search and interpolation`

### Task 5: projected group reads

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js`,
  `packages/geocoder-core/src/types.js` (export the column list)
- Test: `packages/geocoder-core/test/index-loader.test.js`

**Interfaces:**
- Produces: `CONTRACT_COLUMNS` in `types.js` — exactly AGENTS.md's manifest
  contract list: required `name, name_norm, level, country, feature_id
  (renamed per manifest), source, bbox` + read-when-present `parent_name,
  parent_id, country_name, area_km2, geometry_ref, name_lang, alt_of,
  class, population, addr_low, addr_high, addr_parity`.
  `searchRangeIndex`/`readRangeGroup` pass
  `columns: intersection(CONTRACT_COLUMNS ∪ manifest range_encoding.columns, schema top-level columns)`
  to `parquetReadObjects` — so Overture's `geometry` point column and
  publisher extras are never decoded. Intersection empty-safe: if the
  schema lacks every contract column the existing `INDEX_SCHEMA_MISMATCH`
  path already fired.

- [ ] **Step 1: Failing tests** —
  `test('group reads project contract columns only', ...)` (fixture parquet
  with an extra fat column; assert it is absent from returned rows and that
  `name/bbox/geometry_ref/addr_*` survive);
  `test('projection keeps renamed feature_id column', ...)`.
- [ ] **Step 2: Verify fail. Step 3: Implement. Step 4: Suite passes.**
- [ ] **Step 5: Commit** `feat(geocoder-core): project range reads to the contract columns`

### Task 6: control baseline measurement

- [ ] **Step 1:** Re-run Task 2's matrix with `--label control`. Record in
  RESULTS.md ("Control = today + Tasks 3-5"), including per-catalog deltas
  (requests, bytes, depth) and `topIds` identity vs `today` (assert
  identical; any diff is a Task 3-5 bug — stop and fix).
- [ ] **Step 2: Commit** `exp(e15): control baseline after free client fixes`

## Phase II — candidate A: pqidx as planning sidecar

### Task 7: relocate the pqidx reader to @cngeo/spec

**Files:**
- Move: `packages/extract-core/src/parquet-index.js` →
  `packages/spec/src/parquet-index.js`
- Modify: `packages/spec/src/index.js` (export `INDEX_SPEC,
  parseParquetIndex, metadataFromIndex, indexCovers, indexFromMetadata,
  ParquetIndexError`), `packages/extract-core/src/parquet-index.js`
  becomes a re-export file (`export * from '@cngeo/spec'`-scoped names),
  extract-core's internal imports unchanged in behavior.
- Test: existing `packages/extract-core/test/parquet-index.test.js` must
  pass untouched; add one spec-package test importing from `@cngeo/spec`.

- [ ] **Step 1: Failing test** in `packages/spec/test/`:
  `test('spec exports the pqidx reader', ...)` asserting
  `typeof parseParquetIndex === 'function'` etc.
- [ ] **Step 2: Verify fail. Step 3: Move + re-export.**
- [ ] **Step 4:** `npm test` (whole repo) green; `npm run check:types` green.
- [ ] **Step 5: Commit** `refactor(spec): host the cng-pqidx reader; extract-core re-exports`

### Task 8: declare a planning sidecar in the manifest

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js`
  (`normalizeStacGazetteerCollection` ~`:160-324`, legacy passthrough)
- Test: `packages/geocoder-core/test/index-loader.test.js`

**Interfaces:**
- Produces: `manifest.index.planning_index = { url, spec } | undefined`.
  STAC source: an asset with `roles` including `"index"` and
  `cng:indexes: "<key of the gazetteer-index asset>"`; `spec` from
  `cng:index_spec` (accept only `cng-pqidx/1.0`; others → undefined +
  recorded reason). Same for `prominent_index.planning_index` when bound to
  the prominent asset's key. Legacy manifest: `index.planning_index`
  carried verbatim when `{ url, spec }`-shaped. URL resolved against the
  collection URL. Only the resolved URL is recorded; fetching is the
  Geocoder's, lazy (the aliases precedent).

- [ ] **Step 1: Failing tests** — collection fixture with a bound index
  asset → `planning_index` populated with absolute URL; unknown
  `cng:index_spec` → undefined; no binding → undefined; legacy passthrough.
- [ ] **Step 2-4: fail → implement → suite green.**
- [ ] **Step 5: Commit** `feat(geocoder-core): read a cng:indexes planning-sidecar declaration`

### Task 9: sidecar-planned openRangeIndex, with fallback and staleness

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js`,
  `packages/geocoder-core/src/geocoder.js` (pass declaration + surface
  warnings)
- Test: `packages/geocoder-core/test/index-loader.test.js`,
  `packages/geocoder-core/test/geocoder.test.js`

**Interfaces:**
- Produces: `openRangeIndex(..., { byteLength, sidecar, onStale })` where
  `sidecar = { url, spec }`. Sidecar path: fetch JSON → `parseParquetIndex`
  → require `indexCovers(index, CONTRACT_COLUMNS ∩ schema)` **and**
  `name_norm ∈ coverage.statistics` with non-null min/max → build
  `handle.groups` from `columns[name_norm].min/max` + cumulative
  `row_groups.num_rows`; `handle.metadata = metadataFromIndex(index)`;
  `byteLength = index.file.byte_length` (retires HEAD and footer GET).
  Any failure (fetch, parse, coverage, stats) → footer path + warning
  `{ code: 'PLANNING_INDEX_FAILED', reason }` on the returned
  `handle.warnings[]` (geocoder emits it like `PROMINENT_INDEX_FAILED`).
- Staleness: group reads go through a fetch wrapper asserting the 206
  `Content-Range` total equals `byte_length` and `Last-Modified` (when the
  sidecar carries one) is unchanged; on mismatch call `onStale()` once.
  Geocoder's `onStale`: drop handle, re-open via footer path, retry the
  in-flight query once, emit `{ code: 'PLANNING_INDEX_STALE' }`.
- `handle.planningSource: 'sidecar' | 'footer'` for measurement and
  `IndexInfo`.

- [ ] **Step 1: Failing tests** — happy path (fixture pqidx of a fixture
  parquet: zero HEAD, zero footer-range GET, groups equal footer-derived
  groups, `searchRangeIndex` rows identical); 404 → footer fallback +
  `PLANNING_INDEX_FAILED`; HTML body → same; pqidx lacking `name_norm`
  stats → same with `reason: 'statistics'`; stale `Content-Range` total →
  one footer re-plan, query answers, `PLANNING_INDEX_STALE` emitted.
- [ ] **Step 2-4: fail → implement → whole-repo suite green.**
- [ ] **Step 5: Commit** `feat(geocoder-core): plan the range index from a declared cng-pqidx sidecar`

### Task 10: build + measure A

**Files:**
- Create: `experiments/e15-gazetteer-sidecars/build.mjs`
- Modify: `experiments/e15-gazetteer-sidecars/RESULTS.md`

- [ ] **Step 1: build.mjs** — for each catalog: run
  `tools/make-parquet-index.mjs <live parquet URL> --columns <contract ∩ schema> --stats name_norm,level --out out/<catalog>.pqidx.json`,
  then write `out/<catalog>.collection.json` — the live
  collection/manifest with the sidecar asset added (absolute live parquet
  href, localhost sidecar href). Print each sidecar's raw bytes vs
  `footer_metadata_bytes`.
- [ ] **Step 2: Measure** `--label A` against the local collections, all
  scenarios. RESULTS.md table: raw sidecar bytes vs footer bytes (gate:
  ≥ 10×), cold depth (gate: 3 → 2 metadata+group... record actual), cold
  bytes, `topIds` identical to control (gate), fallback demo (serve 404,
  one measured run).
- [ ] **Step 3:** Record A's gate verdict + the string-stats weight
  breakdown (are `name_norm` min/max strings dominant? → feeds A-truncation
  decision: implement truncated-prefix stats **only if** they'd cut ≥ 30%
  of sidecar bytes; if so, add as a follow-on step pair here: generator
  `--stats-truncate N` + client widen-by-one-group, with its own identity
  test).
- [ ] **Step 4: Commit** `exp(e15): measure candidate A (planning sidecar)`

## Phase III — candidate B: rank-bounded group selection

### Task 11: bounded selection in the client

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js`
  (`findCandidateGroups` stays; new pure fn + `searchRangeIndex` order),
  `packages/geocoder-core/src/geocoder.js`
  (`_searchRangeRowsFirstWave` ~`:1423`)
- Test: `packages/geocoder-core/test/index-loader.test.js`

**Interfaces:**
- Produces: `selectCandidateGroups(groups, candidates, { cap, queryNorm, bounds })`
  → `number[]` (group indexes, read order). `bounds` =
  `{ minLevel?: number[], maxPopulation?: (number|null)[], bbox?: ([w,s,e,n]|null)[] } | null`
  (arrays indexed by group ordinal; from footer `level` stats when present,
  from sidecar `computed_statistics` when declared — Task 12).
  Rules (the design doc's resolution 3, exactly):
  (a) `candidates.length <= cap` → return candidates in name order
  (final set unchanged; bounds may reorder only the first wave);
  (b) truncated → always include every group whose `[min,max]` could
  contain `queryNorm` exactly (binary search), then fill to `cap` by bound
  score: `minLevel` asc, then population-threshold flag (any ≥ 100,000)
  desc, then viewport-overlap when a viewport is passed, then name order;
  (c) `bounds == null` → today's behavior verbatim.
- `searchRangeIndex` accepts `options.order: number[]`.

- [ ] **Step 1: Failing tests** — ≤ cap returns identical set/order; > cap
  keeps exact-match groups; > cap prefers min-level groups; null bounds =
  byte-identical to today (regression corpus of synthetic groups).
- [ ] **Step 2-4: fail → implement → suite green.**
- [ ] **Step 5: Commit** `feat(geocoder-core): rank-bounded candidate-group selection under truncation`

### Task 12: computed statistics in the pqidx generator (pqidx 1.1, additive)

**Files:**
- Modify: `packages/spec/src/parquet-index.js` (parse + expose),
  `tools/make-parquet-index.mjs` (`--computed-stats a,b`),
  `spec-draft/parquet-sidecar.md` (new §6.x, additive-1.1 posture)
- Test: `packages/extract-core/test/parquet-index.test.js` (or its new
  spec-package home)

**Interfaces:**
- Produces: sidecar top-level
  `"computed_statistics": { "<path>": { "min": [...], "max": [...] } }` —
  values per the existing `jsonableStat` rules, `null` = unknown =
  never-prune; arrays row-group-parallel; **source is the column data,
  read by the generator** (document: audit = re-derivable from the data;
  `--check` re-reads and compares; a 1.0 client ignores the key).
  `parseParquetIndex` returns it as `index.computedStatistics` (validated:
  parallel lengths, finite-or-null numbers after `Number()`, BigInt
  coerced). Bbox-as-computed: reuse the existing `geometry.bbox` field
  when stats are absent but a bbox struct exists — generator flag
  `--computed-bbox <structCol>` filling `geometry.bbox` with
  data-derived boxes (marked `"derived": "data"` inside `geometry`).
- geocoder: Task 11's `bounds` built from `computedStatistics.population`
  (max) + footer-or-computed `level` (min) + `geometry.bbox`.

- [ ] **Step 1: Failing tests** — round-trip parse of a fixture carrying
  the block; BigInt population → Number; `--check` catches a doctored max;
  1.0 fixture without the key → `computedStatistics` undefined.
- [ ] **Step 2-4: fail → implement (generator reads only the named columns,
  group by group, projected) → repo suite green.**
- [ ] **Step 5:** spec-draft §6.x written (state the audit-property change
  explicitly).
- [ ] **Step 6: Commit** `feat(spec,tools): computed statistics in cng-pqidx (additive 1.1)`

### Task 13: measure B

- [ ] **Step 1:** `build.mjs` grows `--computed-stats population --computed-bbox bbox`
  for the three catalogs (STL/BEX have no population → bbox + level only).
- [ ] **Step 2:** Measure the truncation corpus three ways: control,
  B-footer-only (level bounds, Overture only), B-computed. RESULTS.md:
  recall@5 per variant (gates: beats control; no lost exact match —
  assert from `topIds`), request counts (gate: not up), non-truncated
  queries byte-identical.
- [ ] **Step 3:** Gate verdicts for B and B-computed-stats; commit
  `exp(e15): measure candidate B`.

## Phase IV — candidate C: typo tolerance without a prominent index

### Task 14: the prominent-subset baseline

- [ ] **Step 1:** `build.mjs` grows a prominent-subset builder for
  STL/BEX: non-address rows (STL levels 0-2; BEX levels 1-2), written with
  `hyparquet-writer` (same schema, same sort, zstd unavailable → snappy is
  fine for a local baseline; note it), declared in the amended collections
  as `roles: ["gazetteer-index","prominent"]`. Print row counts + bytes.
- [ ] **Step 2:** Measure the typo corpus on STL/BEX with the baseline
  (existing fuzzy machinery now has rows to scan) and on Overture with its
  live 12.9 MB prominent. Record: resolution rate, eager bytes held.
- [ ] **Step 3: Commit** `exp(e15): prominent-subset typo baseline`

### Task 15: C1 — vocabulary sidecar

**Files:**
- Modify: `packages/geocoder-core/src/index-loader.js` (declaration:
  asset role `gazetteer-vocabulary` → `manifest.vocabulary = { url }`),
  `packages/geocoder-core/src/geocoder.js` (`_fuzzyRows` ~`:1362` grows a
  third branch), `packages/geocoder-core/src/fuzzy.js` (scan over tokens —
  reuse `fuzzyScan` unchanged if its input shape allows)
- Create: generator in `experiments/e15-gazetteer-sidecars/build.mjs`
  (promoted to `tools/make-gazetteer-vocabulary.mjs` only if C ships)
- Test: `packages/geocoder-core/test/geocoder.test.js`, fixtures

**Interfaces:**
- Format `cng-gazvocab/1.0`:
  `{ "spec": "cng-gazvocab/1.0", "source": { "href", "byte_length" }, "scope": { "levels": [...] }, "tokens": [["token", firstGroup, lastGroup], ...] }`
  — distinct **first** tokens of `name_norm` for in-scope rows (scope
  excludes address-class levels), each with its contiguous row-group span
  (first tokens are contiguous because the index is name_norm-sorted);
  tokens sorted; raw size printed by the generator.
- Client: `manifest.vocabulary` → lazy fetch on first fuzzy need (not on
  `load()`), held as `this._vocab`; failure →
  `{ code: 'VOCABULARY_FAILED' }` warning once, then permanent null.
  New method `_fuzzyViaVocabulary(queryNorm, options)`: Jaro-Winkler the
  query's **first token** over vocab tokens (existing thresholds), take
  top ≤ 3 tokens, rewrite the query's first token, run
  `_searchRowsPlain(rewritten)` per candidate (serial, stop on first
  non-empty — the ladder convention), tag results
  `rank.matchClass: 'fuzzy'` + `rank.similarity`. Entered from
  `_fuzzyRows`'s null case only (prominent still wins when present —
  C must *beat* it in e15 to change that ordering, and doesn't in code).
- Round budget: ≤ 1 vocab fetch (amortized) + ≤ 2 search rounds (gate).

- [ ] **Step 1: Failing tests** — fixture vocab + fixture index:
  `'brookln'` resolves via vocabulary on a range handle with no prominent;
  empty/short/non-Latin queries → no crash, no requests; vocab 404 → one
  warning, fuzzy silently absent (today's behavior).
- [ ] **Step 2-4: fail → implement → repo suite green.**
- [ ] **Step 5: Commit** `feat(geocoder-core): vocabulary-sidecar fuzzy fallback (cng-gazvocab/1.0)`

### Task 16: measure C — and C2 only if C1 fails

- [ ] **Step 1:** Generate vocabularies for all three; print raw bytes
  (gate: eager/lazy budget ~2 MB; expect STL/BEX tiny, Overture the risk).
- [ ] **Step 2:** Measure typo corpus: control (nothing), prominent
  baseline (Task 14), C1. RESULTS.md: resolution rate × bytes held ×
  added rounds. Gate: C1 ships only where it beats the prominent baseline
  on that product; record per-catalog (the answer may differ by catalog —
  that is a finding, not a failure).
- [ ] **Step 3 (conditional):** If C1 misses its budget on Overture but
  wins on address catalogs, scope the spec text accordingly and skip C2.
  Build C2 (deletion-hash buckets: `{ spec: 'cng-gaztypo/1.0', buckets: 2^18, entries: [...] }`,
  probe = hash query-token deletions, ≤ 2 bucket reads) **only if** C1
  fails everywhere yet the prominent baseline also fails somewhere —
  otherwise record "C2 not built: C1/prominent answered it" in RESULTS.md.
- [ ] **Step 4: Commit** `exp(e15): measure candidate C`

### Task 17: final RESULTS.md

- [ ] **Step 1:** Gate table (A, A-truncation, B, B-computed, C1, C2, D)
  with verdicts and the numbers behind each; "what this does not show";
  corrections-inline section; negative results written up.
- [ ] **Step 2: Commit** `exp(e15): results`

## Phase V — ship what survived

### Task 18: conformance checks for the new declarations

**Files:**
- Modify: `tools/gazetteer-conformance.mjs`
- Test: live-run documented in `tools/README.md` (the tool is a
  live-data script; unit tests not required by repo convention)

- [ ] **Step 1:** Add (for shipped candidates only): declared planning
  sidecar → fetch, `parseParquetIndex`, round-trip vs the real footer
  (reuse `--check`'s comparison), coverage of contract columns, `name_norm`
  stats present — FAIL on mismatch, WARN on absent declaration; computed
  stats → re-derive a sample of ≤ 10 groups from data, compare; vocabulary
  → sample ≤ 50 tokens, verify each prefixes a real row in its span.
- [ ] **Step 2:** Run against the three local amended collections; paste
  summaries into RESULTS.md.
- [ ] **Step 3: Commit** `feat(tools): conformance checks for gazetteer sidecars`

### Task 19: documentation

**Files:**
- Modify: `AGENTS.md` (manifest-contract table rows + a pitfall if
  staleness earned one), `docs/design/widgets-architecture.md` §6 (new
  amendment blocks, the established pattern), `spec-draft/parquet-sidecar.md`
  (already touched in Task 12 — verify consistency),
  `packages/geocoder-core/README.md`

- [ ] **Step 1:** Write amendments for shipped candidates only; every new
  field documented as additive/optional/no-op-on-absence, with the
  measured numbers beside it.
- [ ] **Step 2:** `node docs/verify-snippets.mjs agents` green (if any
  snippet was touched).
- [ ] **Step 3: Commit** `docs: gazetteer sidecar declarations and measurements`

### Task 20: the stac-gazetteer PR

**Files (in `~/repos/stac-gazetteer`, branch `sidecars`):**
- Modify: `gazetteer/v1.0.0/README.md` + `schema.json`, `CHANGELOG.md`,
  `examples/*.json`

- [ ] **Step 1:** `cd ~/repos/stac-gazetteer && git fetch origin && git switch -c sidecars origin/main`
- [ ] **Step 2:** For shipped candidates: README sections — planning
  sidecar via the pqidx discovery convention (asset roles
  `["index","metadata"]` + `cng:indexes`, spec string `cng-pqidx/1.0`,
  linking the pqidx spec), `gazetteer-vocabulary` role + format reference
  (if C shipped), builder recommendations (keep `level`/`population`
  stats; declare `sorting_columns`; prominent subset for address
  catalogs; hierarchy-contiguous sort **labelled untested**). Schema:
  additive asset-field definitions only. Examples: real values from e15.
  Measured numbers quoted in README so each field justifies itself.
- [ ] **Step 3:** Validate every JSON file parses + schema-validates (the
  repo README's loop); commit on the branch
  (`feat: sidecar declarations — planning index, vocabulary, builder guidance`).
- [ ] **Step 4:** Push and open the PR with `gh pr create` — body: what
  measured, the gate table, what was considered and not included (with the
  negative numbers), link to e15. End body with
  `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

### Task 21: the cng-map-widgets PR

- [ ] **Step 1:** `npm test`, `npm run check:types`, affected
  `examples/*/verify.mjs` (at minimum `geocoder-simple` and
  `address-search` against `python3 serve.py`) — all green, outputs
  recorded.
- [ ] **Step 2:** Whole-branch review per the chosen execution method
  (fresh Opus reviewer); fix findings.
- [ ] **Step 3:** Push `gazetteer-sidecars`, `gh pr create` — body: the
  RESULTS.md gate table, per-catalog before/after (requests, bytes, depth,
  recall, typo resolution), the spec-PR cross-link, publish-after-review
  note. End with the attribution line.

---

## Self-review notes (done)

- Spec coverage: A→T7-10, A-truncation→T10 conditional, B→T11-13,
  B-computed→T12-13, C→T14-16, D→T3-5(+6), harness/gates→T1-2/6/17,
  conformance→T18, docs→T19, PRs→T20-21, publish-after-review deliberately
  absent (post-review step per design doc). Hierarchy sort appears only as
  labelled-untested spec text (T20).
- Type consistency: `handle.groupCache` (T4) consumed by T9's sidecar path
  unchanged; `CONTRACT_COLUMNS` (T5) consumed by T9's `indexCovers` and
  T11 untouched; `selectCandidateGroups` bounds shape matches T12's
  `computedStatistics` arrays.
- Proportion: bodies given only where tests/signatures don't determine
  them (selection rules, formats, staleness protocol).
