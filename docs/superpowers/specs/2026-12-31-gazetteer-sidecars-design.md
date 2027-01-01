# Gazetteer sidecars: design

2026-12-31. Status: approved 2026-12-31 (user), with publish-after-review.

## Intent

Make range-mode gazetteer search (every index over 5 MiB: Overture 409 MB,
St. Louis 35.7 MB, Bexar 26.5 MB) cheaper and better by publishing small
derived sidecar files beside the index parquet, in the way
[capillary](https://github.com/IchoTolotos/capillary)'s index format does
with its resident "guides" — and prove each candidate against the live
catalogs before any of it becomes spec. Deliverables: an
`experiments/e15-gazetteer-sidecars/` in the e13/e14 pattern, a PR to
[cholmes/stac-gazetteer](https://github.com/cholmes/stac-gazetteer) for what
measures well, and a PR here that reads the new declarations.

Why now: the code recon (2026-12-31) found three concrete gaps —

1. **Cold search is 4 sequential round trips** (manifest → HEAD → footer →
   group reads), and Overture's footer alone is **2,150,142 bytes**, all on
   the critical path before the first query can plan.
2. **Candidate-group truncation is rank-blind.** `searchRangeIndex` caps at
   the first 24 candidate groups *in name_norm order*; a short prefix on
   5.6M rows matches hundreds of groups, so prominent places sorting late
   ("san…" → San Francisco) can be silently truncated away. Ranking is
   purely post-hoc (`_rankAndFilter` runs after all reads).
3. **Typo tolerance does not exist on St. Louis or Bexar.** `_fuzzyRows`
   returns `null` on a range index with no `prominent_index`, and neither
   address catalog publishes one. Fuzzy never range-reads, by design.

Plus two client-only inefficiencies: range group reads are unprojected
(every column decoded, including Overture's point geometry), and nothing
caches groups across keystrokes on the plain search path (only the
24-entry interpolation LRU survives a query).

## Goals

- Cut the cold path's sequential depth and metadata bytes (candidate A).
- Make group truncation rank-aware so short queries stop missing prominent
  results (candidate B).
- Restore typo tolerance on range-mode indexes with no prominent subset
  (candidate C).
- Take the free client-side wins: projection, keystroke-to-keystroke group
  cache (candidate D).
- Explore pqidx-format optimizations for this use (string-stats size,
  truncated-prefix stats, per-group bbox for viewport-aware selection) and
  any further sidecar kind that earns its bytes.
- Every shipped claim measured against live catalogs, request counts as the
  finding and times as a range (the e14 discipline).

## Non-goals

- **Re-sorting published indexes** (capillary's hierarchy-contiguous entry
  order). It requires republishing the live catalogs, so it ships as a
  builder-recommendation paragraph in the spec PR, not a tested claim.
- Porting capillary's format or reading its index files.
- Substring/n-gram search, multi-source federation, write paths.
- Changing the full-load (≤ 5 MiB) path. geoBoundaries is the control: its
  behavior must not change at all.

## Anti-goals (failure even if it "works")

- A sidecar that changes which rows a query returns relative to the
  footer path, except where that is the stated point (B's selection order,
  C's new fuzzy results). pqidx's own rule 4 — degrade to "read more" or
  "fall back to the footer", never to a narrower wrong answer — applies to
  every candidate.
- A client that *requires* any sidecar. Absence of every new declaration
  must be a complete no-op (the §6 amendment pattern: additive, optional,
  no-op on absence).
- A speculative 404 per catalog that lacks a sidecar. Discovery is by
  declaration, never by naming convention (the pqidx §8 posture).
- A format whose viability depends on transport compression —
  data.source.coop serves JSON uncompressed, so sidecars must be small raw.

## Constraints

- The live catalogs cannot be edited by us; sidecars and amended
  collection documents are served locally against the live parquets
  (pqidx's own validation recipe). pqidx offsets are absolute, and a
  sidecar may live on a different host than the parquet, so this is
  representative of production, not a simulation shortcut.
- `metadataFromIndex` reconstructs hyparquet metadata from a pqidx, so a
  planning sidecar can replace the footer for *reads* too, not just
  planning — but only for covered columns; reading an uncovered column
  still needs the footer.
- Freshness binding comes free from `sizeCheckedFetch`'s existing checks
  (Content-Range total, Last-Modified, 416); no checksums.
- Subagent policy: Opus for design/debugging/review-grade work, Sonnet for
  routine; measurements run as scripts, not agents.

## Approaches considered

**1. A bespoke gazetteer planning format** (per-group name_norm min/max +
offsets, new JSON shape). Rejected: duplicates `cng-pqidx/1.0`, which
already exists in this repo with reader, generator, round-trip validator
and a measured 30× metadata saving on Sentinel-2, and whose §6.8 rules
(additive versioning, absolute offsets, derived-data auditability) we'd
have to restate.

**2. Reuse `cng-pqidx/1.0` as-is, extend only where measurement demands**
(chosen). One pqidx per gazetteer index, generated with
`--stats name_norm,level,population` (+ `--geometry` where a point column
exists), declared on the collection. A gets its planning table, B gets its
rank bounds, from the *same file* — one fetch serves both. Anything the
format genuinely lacks for this use becomes a measured, additive pqidx 1.1
proposal rather than a fork.

**3. Port capillary's section layout** (one binary blob with guides).
Rejected: opaque to DuckDB/QGIS/curl, a new reader in every language, and
against the project's published-data thesis. Capillary contributes the
*ideas* (round budgeting, rank bounds, deletion tables), not the container.

The user picked 2, explicitly asking that pqidx-level optimizations and
further sidecar kinds be explored rather than taken as fixed.

## The candidates

### A. pqidx as the planning sidecar

Declare a pqidx (covering the columns search actually needs, with stats
for `name_norm` at minimum) on the gazetteer collection. `openRangeIndex`
gains a branch: given a declared sidecar, fetch it (one small GET; its
`file.byte_length` retires the HEAD) and build `groups[]` +
`metadataFromIndex` metadata from it, never touching the footer. Cold
sequential depth: 4 → 3 (manifest → sidecar → group reads) — the manifest
names the sidecar, so 2 metadata round trips is the floor. Failure of the
sidecar fetch falls back to the footer path with a warning
(`index-unusable` precedent).

Measure: sidecar raw size vs `footer_metadata_bytes` on all three
catalogs; cold requests/bytes/depth to first results; **identical rows**
on a fixed query corpus vs the footer path.

Explore within A (the pqidx optimizations asked for):

- **String-stats weight.** 876 Overture groups × 2 full `name_norm`
  strings may dominate the document. If so: a measured, additive pqidx 1.1
  option for **prefix-truncated string statistics** with a declared
  truncation length, paired with the client rule that already exists for
  `stats_truncated` (widen the binary search by one group each side).
  Ships only if the size delta is worth the widened reads.
- **Per-group bbox** via existing `geometry` stats (Overture's point
  column) or bbox-struct min/max — enables viewport-aware group selection
  in B. Zero new format surface if it fits what pqidx already carries.
- Scalar-collapse and columnar layout are already in the format; verify
  they hold for gazetteer shapes (e.g. `level` min/max arrays).

### B. Rank-bounded candidate-group selection

Capillary's BLOCKS idea: per-group upper bounds (min `level`, max
`population`, bbox) let the client read the *best-bounded* 24 groups
instead of the first 24 by name order, and order the first wave of 5 by
bound. Bounds come from the pqidx when declared, from footer stats
otherwise.

**Verified 2026-12-31 against the live footers**: Overture carries
min/max for `level` (and `class`/`country`) but none for `population`,
`prominence`, `area_km2` or `bbox.*`; St. Louis and Bexar carry stats on
`name_norm` only. So footer-only B is level-bounds-at-best on Overture
and nothing elsewhere — and pqidx rule 5 ("an index is derived data —
reproducible from the footer alone") forbids a conforming sidecar from
carrying what the footer lacks. B therefore requires the one pqidx 1.1
extension this design proposes: **computed statistics** — per-group
min/max the generator derives by reading the column data itself, carried
in the same per-column shape but explicitly marked as data-derived (the
`bbox_split` exception is the existing precedent for
not-reproducible-from-footer content; the audit property becomes
"re-derivable from the *data*", which `--check` can verify the same
way). This is squarely the pqidx-optimization exploration the user asked
for. Measure the level-only footer variant too, as the zero-spec
baseline B must beat.

Two more footer absences the sidecar can make up, found the same way:
St. Louis and Bexar declare **no `sorting_columns`**, so a sidecar can
carry the sort declaration §6.3(2) wants; and their bbox columns carry
no stats, so viewport-aware selection there is computed-stats-or-nothing.

Measure: a corpus of short/ambiguous prefixes with known expected top
results ("san" → San Francisco, "spring" → Springfield…, plus
viewport-boosted cases); recall@5 of expected results under truncation,
footer path vs bounded path; request count unchanged or lower. Risk to
respect: name-order reading is what makes early `onBatch` results stable;
bound-order changes first-wave composition — the second-wave re-rank
(`resultsAddRows` grows-only) must still converge to the same final set.

### C. A typo sidecar

Two shapes, measured against each other; the experiment decides which (or
neither) ships:

- **C1, vocabulary sidecar**: distinct first tokens (or distinct tokens)
  of `name_norm`, each with its group span(s). Client loads it eagerly
  (like a prominent index but far smaller — it's a vocabulary, not rows),
  runs the existing Jaro-Winkler scan over the vocabulary, and turns
  matched tokens into ordinary prefix range reads. Covers *all* rows, not
  a prominence-biased subset; reuses `fuzzy.js` unchanged.
- **C2, capillary deletion table**: every token with one letter deleted,
  hashed into buckets; a typo query probes its own deletion variants,
  range-reads matching buckets. More rounds, much smaller resident state;
  the shape proven by capillary's 65% top-1 typo accuracy.

Measure on St. Louis + Bexar (where today's answer is *nothing*) and
Overture (where today's answer is prominent-only): sidecar size vs index
size; typo-corpus resolution rate (reuse the address harness's
perturbation generator); added round trips; memory held. Gate: ≤ 2 added
round trips per typo query, and size small enough that eager load is
honest (C1) or probes stay bounded (C2).

### D. Client-only wins (no spec surface)

- **Projection**: pass `columns` to `searchRangeIndex`/`readRangeGroup`
  reads, excluding what search never ranks on (`geometry` point column,
  anything not in the row contract). Watch the e14 lesson: non-adjacent
  chunks can raise per-group request count — measure bytes *and*
  requests; keep whichever projection wins on both, possibly per-catalog.
- **Keystroke group cache**: an LRU of decoded groups on the plain search
  path (the interpolation path already has one), so "s"→"sa"→"san"
  re-reads nothing. Size it like `_addressGroupCache` (24, promise-keyed,
  failures evicted).

Measure: bytes and requests for a typed-query session (character by
character) on all three catalogs, before/after.

## Measurement harness

`experiments/e15-gazetteer-sidecars/`: `build.mjs` (generate sidecars
from the live parquets into gitignored `out/`, plus amended local
collection documents), `measure.mjs` (fetch-wrapper accounting per the
e14 method: every number labelled measured or modelled, medians of ≥ 3,
counts are the finding), fixed query corpora per catalog (prefix,
short-ambiguous, typo, address), `RESULTS.md` with corrections inline.
Candidates are measured independently and then together (A+B share a
file; C and D compose with either).

## Ship gates

| candidate | ships if |
|---|---|
| A | identical rows on the corpus; metadata bytes ≥ 10× smaller; cold depth 4→3; graceful fallback shown |
| A-truncation | only if full-string stats dominate size AND widened reads cost < the bytes saved |
| B | recall@5 of expected prominent results improves on truncated queries; requests not up; final result set converges |
| B-computed-stats | B's gate met only via computed stats, AND `--check` can re-derive them from the data |
| C | typo resolution appears on STL/BEX at ≤ 2 added rounds; sidecar ≤ ~5% of index size (C1 eager) or bounded probes (C2) |
| D | bytes/session down with requests not up; zero result change |

What fails a gate still gets written up in RESULTS.md and the spec PR's
"considered and not included" section — negative results are results.

## The two PRs

**stac-gazetteer PR**: for each surviving sidecar, an asset-role
declaration following the `gazetteer-aliases` precedent — a new role plus
a `gazetteer:*` field naming the sidecar's spec string (e.g. roles
`["index","metadata"]` with `gazetteer:planning_index` → asset key, spec
`cng-pqidx/1.0`; a `gazetteer-vocabulary` or `gazetteer-typos` role for
C). Schema changes additive in v1.0.0 (it's still a draft proposal), plus:
the builder-stats recommendation from B, the hierarchy-sort
recommendation (untested, labelled so), and the measured numbers in the
README so the fields justify themselves. Examples updated with real
values from e15.

**cng-map-widgets PR**: `index-loader.js` normalization of the new
declarations (manifest carries resolved URLs; interpretation stays in
testable pure functions); `openRangeIndex` sidecar branch; bounded group
selection; the C client; D; `gazetteer-conformance.mjs` checks for each
new declaration (sidecar round-trips against the footer, vocabulary
matches the index); `tools/` generator additions; AGENTS.md and
design-doc §6 amendments; unit tests offline per repo convention, e15
verify scripts against live data.

## Resolutions from the builder check (my calls, each reversible in review)

1. **Baseline: strongest control.** `openRangeIndex` never passes
   `byteLength` to `asyncBufferFromUrl`, so hyparquet issues a HEAD the
   manifest's `index.size` already answers. That free fix lands first,
   inside D, and **every gate is read against the fixed baseline** —
   honest measurement takes the strongest control. A's case then rests on
   metadata bytes (2,149,643 → sidecar size on Overture) and depth 3→2,
   not on a HEAD a one-line fix retires.
2. **The pqidx reader moves to `@cngeo/spec`.** `parquet-index.js` is
   already pure and I/O-free; geocoder-core depends only on spec, and
   must stay that way (an unmapped transitive specifier fails at runtime
   with no build step). extract-core re-exports, so no published contract
   breaks. Fits "prefer fewer, broader packages".
3. **B is honest-heuristic, gated.** Sound bounds from per-group
   min(level)/max(population) are expected to be uninformative on a
   name-sorted index (groups mix levels arbitrarily) — but today's
   first-24-by-alphabet is *also* a heuristic, not a correctness
   baseline. Rule: when candidates ≤ cap, B changes read *order* only and
   the final set must be identical; when truncated, B must beat
   name-order on corpus recall@5 **and lose no exact-name match that
   name-order found**. If level-only bounds fail that, computed stats
   (population) are the candidate, not a softer gate.
4. **Stale sidecar: transparent re-plan, never an error.** On the first
   freshness signal (Content-Range total mismatch, 416, Last-Modified
   drift — the `sizeCheckedFetch` checks, which move to spec with the
   reader), the client drops the sidecar, re-opens from the footer,
   retries the in-flight query once, and emits a warning
   (`index-unusable`-style, `reason: 'stale'`). The "identical rows" gate
   holds against a fixed snapshot; a mid-session republish exercises the
   fallback, not the gate.
5. **C must beat the prominent-subset baseline.** A prominent index is
   already specified, implemented, and published for Overture; we can
   generate one for St. Louis/Bexar locally. C1/C2 ship only if they beat
   it on (typo resolution rate × size held in memory) — otherwise the
   spec PR's answer for address catalogs is "publish a prominent subset",
   a recommendation costing zero new format. C is scoped to **non-address
   vocabulary** (street names, places — not house numbers, where fuzzy
   matching has no meaningful answer and the address ladder already
   handles typed perturbations); eager budget is absolute, ~2 MB, not a
   fraction of index size (5% of Overture would exceed the prominent
   subset it competes with).
6. **Coverage contract: the client refuses, the spec recommends.** A
   planning sidecar must cover the index's required columns plus declared
   extras (`geometry_ref`, `addr_*`) or the client falls back to the
   footer with a warning — checked with `indexCovers` before first use.
   Same rule bounds D: projection never drops a contract column, and D's
   "zero result change" includes the *fields* on rows (a sidecar or
   projection that silently degrades `select()`'s fast path fails the
   gate).
7. **Discovery reuses the pqidx §8 convention verbatim** (asset with
   roles `["index","metadata"]`, `cng:indexes` naming the bound asset
   key) rather than minting `gazetteer:planning_index`; the extension
   README references it. One convention across the project; the C sidecar
   gets a role of its own (`gazetteer-vocabulary` / `gazetteer-typos`)
   per the aliases precedent. The spec PR lands alone against the draft
   v1.0.0 — the five address fields AGENTS.md calls "proposed" are not in
   that repo, and nothing stacks on them.

## Decided

- pqidx reuse over a bespoke planning format (user's call).
- Hierarchy re-sort out of measured scope (user's call).
- Experiment before spec; gates above decide what ships (user's framing:
  "implement the optimizations and measure to see if they're good ideas").
- Sidecars generated locally, served locally against live parquets (my
  call; it is the pqidx spec's own validation recipe and exercises the
  absolute-offset/cross-host rules).
- **Publish after review** (user's call, 2026-12-31): everything is built
  and measured local-only first; once the user has reviewed the
  measurements and PRs, surviving sidecars are published to the live
  Overture catalog through `~/repos/cn-gazetteer-overture` →
  portolan-mirrors as a separate, later step. St. Louis and Bexar stay
  local-only recommendations either way (not ours to republish).
- Opus subagents for design-sensitive implementation and review, Sonnet
  for routine (user's call).

## Left to the builder

- C1 vs C2 internals (hash function, bucket count, token vs first-token)
  — settled by measurement, within the gates.
- Exact pqidx `--columns`/`--stats` sets per catalog.
- Cache sizes, wave ordering details, warning codes' exact names
  (following existing taxonomies).
- Whether B needs any spec field at all or only footer stats + a
  recommendation.
