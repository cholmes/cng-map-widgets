# E15 results

What one gazetteer query costs through **today's unmodified
`@cngeo/geocoder-core`**, on the four catalogs in [`corpora/`](corpora/), and
whether it finds the row Task 1 verified exists. This is the floor every later
sidecar has to beat.

**Every number on this page is MEASURED**, not modelled. Each comes from a
wrapper around `globalThis.fetch` in [`measure.mjs`](measure.mjs) that logs
every request, its transferred bytes (`content-length` — and **0** for a HEAD,
whose `content-length` describes a file none of which crossed the wire) and
re-stamps the request's end when its **body** has been read, not when the
headers arrived. `geocoder-core`'s own planner is never asked what a search
will cost; nothing here is its estimate. The only figures that are the
client's answer rather than the wire's are `rowsReturned`, `topIds` and `hit`.

## Verdicts

One row per candidate this experiment built and measured. "Gate(s)" is what
the candidate's own task brief required it to clear; "measured result" is
the number that settled it; everything else in this document is the
evidence behind these seven rows.

| candidate | gate(s) | measured result | verdict | evidence |
|---|---|---|---|---|
| **D** — client-only fixes | none (this is the control every later candidate is measured against) | typo-ladder retry cost down 54–85% on requests/bytes/time (stlouis/bexar); warm-session reuse gains a further 1.5–3.2× on top of instance-reuse's own 1.4–6.8×; identity gate PASS across 496 queries, known-race exception only | **Ships** | [Candidate D](#candidate-d-client-only-fixes) |
| **A** — published planning sidecar | Gate 1: sidecar ≥10× smaller than the footer it replaces; Gate 2: cold depth 3→2; Gate 4: identity match | Gate 1: 4.3× / 2.1× / 2.1× (overture / stlouis / bexar) — all under 10×; Gate 2: depth unchanged at 3 on every scenario; Gate 4: PASS; real, non-headline cold-bytes win of 8.4–33.7% per range-path query, zero behavior change, self-disclosing fallback | **Measured — dropped by owner decision** (complexity over win). Both headline gates failed; the client path built against the cold-bytes win was removed after measurement — see [Post-measurement decision](#post-measurement-decision) | [Candidate A](#candidate-a-a-published-planning-sidecar) |
| **A-truncation** — truncated-prefix `name_norm` stats | implement only if it would cut ≥30% of sidecar bytes | `name_norm` min/max weight: 5.3% (overture) / 18.1% (stlouis) / 17.6% (bexar) — all under 30%, dominated instead by offset/length/num_values arrays for every other covered column | **Not warranted — not built** | [Candidate A](#candidate-a-a-published-planning-sidecar), "String-stats weight" |
| **B** — rank-bounded selection, footer-only bounds | recall@5 beats control; no lost exact match; requests not up; byte-identical on non-truncated queries | not a measurement distinct from `control` on any of the three catalogs — Overture's footer already carries `level` statistics unconditionally, St. Louis/Bexar's footers carry none either way, so the brief's three bounds-source variants collapse to two measurable ones | **Not built as a distinct variant** — design collapsed 3→2 | [Candidate B](#candidate-b-rank-bounded-candidate-group-selection-under-truncation) |
| **B-computed** — rank-bounded selection, `computed_statistics` bounds | same four gates, against the sidecar-computed variant | recall@5 **0/7** (per-group bounds saturate on short, high-fan-out prefixes); 2 of ~90 lost exact matches at a result-list boundary; 8 of ~90 request-count increases (one traced to a structural fast-wave/range-path split, not a cost regression within one path); byte-identical gate not isolable from Candidate A's own sidecar-size saving | **Does not ship** — fails every gate it could be run against, and does not earn its complexity | [Candidate B](#candidate-b-rank-bounded-candidate-group-selection-under-truncation) |
| **C1** — vocabulary sidecar (`cng-gazvocab/1.0`) | resolution rate × bytes held × added search rounds, scored per catalog (a product to weigh, not a single pass/fail) | bexar: 14/18 vs prominent baseline's 9/18 non-address typos, at ~1/5 the session-amortized bytes (0.24 vs 1.28 MiB), paid lazily; stlouis: 14/16 vs prominent's 16/16 — loses two; overture: 60.15 MiB vocabulary = 30× the ~2 MiB budget, and masked by the catalog's existing prominent-index precedence regardless | **Measured — dropped by owner decision** (complexity over win). A win on bexar only, a loss on stlouis, disqualified on overture; the client path was removed after measurement — see [Post-measurement decision](#post-measurement-decision) | [Task 16](#task-16-measuring-candidate-c1-the-vocabulary-sidecar-against-the-prominent-baseline) |
| **C2** — deletion-hash buckets (`cng-gaztypo/1.0`) | build only if C1 fails everywhere AND the prominent baseline also fails somewhere | that conjunction never held: on every catalog measured, at least one of {prominent, C1} already gave the best answer found | **Not built — trigger never fired** | [Step 3: the C2 decision](#step-3-the-c2-decision) |

`B-computed`'s own verdict is a clear no, but the `computed_statistics`
field it reads from is not undone by that verdict: Task 12 added it to the
`cng-pqidx/1.1` sidecar spec for reasons independent of Candidate B's
selection logic — it is also what a plain Candidate-A sidecar's own
`footerLevelBounds` fallback would read, the cleaner isolation Candidate
B's own verdict names as the right next step and did not have time to run.
The spec field ships; Candidate B's use of it does not.

## Post-measurement decision

**2027-01-01, after this document was finished: the client code for
candidates A and C1 was removed.** Both were built, reviewed and measured
as recorded below; the owner's call on reading the verdicts was that the
machinery costs more than either win is worth — "more complex than worth
it". `@cngeo/geocoder-core` no longer discovers or reads
`index.planning_index`, `prominent_index.planning_index` or `vocabulary`,
and `tools/gazetteer-conformance.mjs` no longer checks a sidecar of either
kind. Nothing measured here is revised: every number, transcript and
`out/*.jsonl` line stays exactly as it was taken, and this page is the
record of what was learned by building them.

What came out of the same experiment and did stay:

- **Candidate D**, whole (the client-only fixes, including
  `byteLength`/skip-the-HEAD and the shared row-group cache).
- **Candidate B's code-level API** — `selectCandidateGroups`,
  `footerLevelBounds` off footer statistics, and `searchRangeIndex`'s
  `order` option — as an internal seam, with the 0/7 recall@5 verdict
  below standing as the reason not to reach for it.
- **The Task 14/14b prominent-subset baseline**, its measurements and its
  guidance, plus the cold-address race fix Task 14b found.
- **`computed_statistics`** in `spec-draft/parquet-sidecar.md` §6.9 and in
  `tools/make-parquet-index.mjs` (generation and `--check`), which serve
  `@cngeo/extract-core`'s pqidx consumers independently of any gazetteer.

`build.mjs` still builds the sidecar documents these measurements were
taken against, for reproduction; since no client reads the declarations,
a fresh `measure.mjs` run against one of its collections now measures the
plain footer path.

The Task 14/14b **prominent-subset baseline** is not a row above because it
was never a gated candidate — it is the measurement floor C1 is compared
against (St. Louis 50%→94%(→100% after 14b) non-address typo resolution at
1.50 MiB eager; Bexar 33%→56%(→50% after 14b) at 1.28 MiB eager), and it is
where a real `geocoder-core` race was found and fixed (see
[Task 14](#task-14-the-prominent-subset-baseline)).

### What this does not show

- **Cold means first wave, not first answer.** `measure.mjs`'s cold path
  reads whichever `search()` promise settles first and never listens for
  the `'results'` / `wave: 'final'` event the two-wave client fires when a
  corrected answer lands moments later (see
  [Still open: the harness never drains the second wave](#still-open-the-harness-never-drains-the-second-wave)).
  Every "cold" hit-rate, request, and byte figure in this document, for
  every candidate, is a first-wave figure for that reason — it is a
  property of the harness, not of any one candidate's measurement.
- **One network location, a handful of sessions.** Every number here was
  measured from one home connection against the live catalogs on
  `data.source.coop`. Absolute `ms` figures are reported as ranges rather
  than single numbers for exactly this reason (e14 saw the same search
  take 9.6s, 8.1s and 7.3s in one afternoon); a different network path
  would move the absolute latencies without necessarily moving the
  request/byte/depth counts, which is why those three — not `ms` — are the
  load-bearing metrics throughout.
- **3-run medians, not distributions.** Every headline request/byte/depth
  figure is a median of 3 runs. That is enough to see a stable effect
  repeat (a 54–85% drop, a saturated bound) but not enough to characterize
  a distribution's tails — the "worst measured" rows in the retry-ladder
  tables are single observations, labeled as such, not medians.
- **Live-catalog nondeterminism is a property of the client, not an
  artifact of this experiment's measurement.**
  [A finding that changes the identity gate](#a-finding-that-changes-the-identity-gate)
  documents a real, structural race — the prominent-wave/main-index
  two-wave resolution, and single-character-keystroke completion-order
  effects — that recurs in every candidate's identity check in this
  document, not only the baseline's. Every identity-gate verdict above is
  scored against that known race, not against bit-for-bit
  reproducibility, which the unmodified client does not have either.

### Corrections made along the way

Two corrections were made to earlier sections during review and left in
place rather than rewritten as if they had been right the first time;
pointing here rather than repeating them:

- **Candidate B's identity gate**
  ([Identity gate](#identity-gate-the-more-reliable-signal-here)) originally
  split its non-matching queries into two categories summing to 8 of 10; a
  review round found a third category, corrected the count to cover all 27
  non-matching queries, and separately rewrote the root-cause explanation
  for the `"s"` request-count outlier after a direct probe showed the
  original causal claim (same candidate groups, different read order) was
  real but irrelevant — the two variants reach the query through
  structurally different code paths, not the same path with a different
  request shape. Marked inline as "**Correction (review round 1)**" in that
  section.
- **Task 14b's first fix attempt** is documented as shipped, measured, and
  reverted within the same task, not edited away: gating the wait on "the
  prefix search found nothing" alone regressed the non-address typo median
  roughly 100× (24ms→2893ms stlouis, 51ms→4123ms bexar) before the
  house-number-gated final version replaced it. The intermediate figures
  stay in the text and in `out/prominent-baseline-<catalog>-fixed.jsonl` as
  the evidence for the regression, not deleted. See
  ["What waiting costs, and the regression the first attempt shipped"](#task-14-the-prominent-subset-baseline)
  under Task 14.
- **This task** fixes one ambiguous sentence in Task 16's bexar cost
  paragraph, flagged in review: "`culbera rd` … flat 3" read as prominent
  winning that query at 3 requests, when prominent actually misses it — at
  a flat 9 requests, the same request count C1 spends correcting it. Fixed
  in place; no other wording in that section changed, and no recorded
  number anywhere else in this file was altered for this task.

### Negative results, as findings

A negative gate is not an absence of result. Three from this experiment are
worth stating as findings in their own right, not only as "candidate X, no":

- **Per-row-group aggregate bounds cannot fix ranking inside a truncated
  candidate set, and the mechanism is structural, not a tuning miss.**
  Candidate B's bounds saturate exactly on the short, high-fan-out prefixes
  where truncation bites hardest: once a query is a single letter or digit,
  nearly every ~6,000-row candidate group already contains *some* level-0,
  high-population row somewhere in it, so "ascending minLevel, descending
  maxPopulation" collapses to a no-op and the fill order falls through to
  plain name order — provably, not by inspection, for Overture's `"m"` (all
  39 candidate groups tied at `minLevel: 0` and `maxPopulation >
  1,000,000`). A richer bounds signal (level + population + bbox,
  `B-computed`) does not help, because the richer signal saturates
  identically. See
  [Candidate B](#candidate-b-rank-bounded-candidate-group-selection-under-truncation).
- **A vocabulary sidecar's value is per-catalog, not a property of the
  mechanism in the abstract.** C1 beats the prominent-subset baseline
  outright on Bexar (14/18 vs 9/18 non-address typos) because it corrects
  the mistyped token and re-runs the real search, where Bexar's resident
  fuzzy scan misses several typo'd street names entirely — and loses on St.
  Louis, where the prominent baseline is already at 16/16 and C1's
  first-token-only rule gives back two of those. Neither number
  generalizes to "vocabulary sidecars work" or "vocabulary sidecars don't";
  the brief's own hypothesized shape (wins on address catalogs, fails on
  global ones) was half right, and the other half — losing to an
  already-near-perfect baseline on one of the two address catalogs — is the
  more interesting finding of the two. See
  [Task 16](#task-16-measuring-candidate-c1-the-vocabulary-sidecar-against-the-prominent-baseline).
- **A published planning sidecar fails its own headline gates honestly,
  and still delivers a real win those gates weren't measuring.** Candidate
  A's sidecar is 2.1–4.3× smaller than the footer it replaces, not the
  ≥10× the brief required, because covering every contract column across
  hundreds of row groups is a flatter encoding of mostly the same
  per-row-group facts, not an order of magnitude fewer of them — and cold
  depth does not move at all, because the sidecar fetch occupies the same
  position in the dependency chain Candidate D's HEAD-retirement already
  shortened. Both are clean, checked failures. What the two headline gates
  don't measure is bytes: 8.4–33.7% off every range-path query, with zero
  behavior change (identity PASS) and a fallback that costs exactly one
  extra request when the sidecar 404s, nothing more. See
  [Candidate A](#candidate-a-a-published-planning-sidecar).

## How to reproduce

```bash
node experiments/e15-gazetteer-sidecars/measure.mjs \
  --catalog overture --scenario prefix --runs 3 --label today \
  --out experiments/e15-gazetteer-sidecars/out/today.jsonl
```

`--catalog` is a corpus name (`overture`, `stlouis`, `bexar`,
`geoboundaries`), `--scenario` one of `prefix`, `truncation`, `typo`,
`session`, `address`; `--url` reads a different catalog document with the same
corpus (which is how a later task points it at an amended manifest on
`serve.mjs`); `--warm` reuses one loaded `Geocoder` per session sequence
instead of a fresh one per query. One JSON line per query on stdout —
`{ label, catalog, scenario, q, requests, bytes, depth, rowsReturned, topIds,
ms, … }` — then a summary line; `--out` appends both.

The whole matrix below was run on **2027-01-01, 23:50–01:30 local**, Node
v24.24.0, hyparquet 1.34.1 injected per AGENTS.md, against the live catalogs
on `data.source.coop` over a home connection. The raw lines are
`out/today.jsonl` (515 lines, gitignored); every number in this file comes
from it.

### The three metrics

- **requests** and **bytes** — counts, and counts are the finding. Stable
  across runs, so a non-integer median in a table below means something
  genuinely varied between runs.
- **depth** — the longest chain of *sequentially dependent* requests: A is
  treated as a dependency of B when A's body finished before B started, and
  `depth` is the longest such chain. Twelve row groups read in parallel are
  depth 1; a manifest → footer → row-group ladder is depth 3. This is the
  metric that tracks what a user waits for on a range-read path, and it is
  the one this experiment exists to attack.
- **ms** — a range, never a point. These catalogs are read over the open
  internet; e14 saw the same search take 9.6 s, 8.1 s and 7.3 s in one
  afternoon.

### What is excluded, and why it is disclosed

`load()` schedules a **background boundary-footer prefetch** on an idle
callback, so a later `select()` finds its footer warm. No scenario here calls
`select()`, and that prefetch lands in whichever query's window it happens to
overlap — so the harness names boundary URLs through a pass-through spy on
`openBoundaryFile` (the real prefetch still runs) and keeps them out of
`requests`/`bytes`/`depth`. It is reported separately instead, as the last two
table columns. St. Louis and Bexar declare **no boundary assets at all**, so
they have none; Overture pays ~20 requests and ~6.2 MiB per cold load for it,
geoBoundaries ~12 requests and ~0.9 MiB. Any later comparison must keep the
same split.

Those two columns are **near-exact and an undercount**, not exact
(`boundaryPrefetchPerQueryApprox` in the output says so). A prefetch read
still in flight when the next query resets the log is summed at the bytes it
had reached, and whatever the final query's prefetch starts after the last
drain is never logged at all. The 6.25 / 6.08 / 6.64 MiB spread across three
Overture scenarios is that undercount moving, not a per-load constant that
varies by scenario.

A third bucket, `trailingOther`, holds requests that are **not** boundary
reads and arrived after `search()` resolved — in practice the main index's
own background load continuing past a `load()` that resolved on the prominent
wave, which is the same mechanism behind the identity finding below. It is
work a query caused but did not wait for. Measured on the warm session
re-run: Overture 46 requests / 13.62 MiB across 36 keystrokes, St. Louis 12 /
0.47 MiB, Bexar 8 / 0.20 MiB, geoBoundaries none. **The cold matrix predates
this bucket**, so for the cold rows that traffic is simply unaccounted rather
than attributed anywhere; it is not inside their `requests`/`bytes`.

## Baseline (unmodified client)

Medians of 3 runs over every query in the scenario. `hit` is the **conjunction
over all three runs** — a query counts as a hit only if every run found the
expected row — which is why a threshold-straddling fuzzy case can score a miss
here and a hit in a single-run check. `hit` is scored against
what Task 1 verified: an `expectTopIds` that comes back (`prefix`), the
expected name inside `withinTop` (`truncation`), the expected name anywhere in
the top 8 (`typo`, `address`), a non-empty answer (`session`, and the
`prefix` rows geoBoundaries publishes no id for).

| catalog | scenario | mode | queries | hit | requests | bytes (MiB) | depth | ms (median) | ms (range) | strategy | prefetch req/query | prefetch MiB/query |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `overture` | prefix | cold | 25 | 25/25 | 4 | 14.99 | 3 | 3109 | 1530–5375 | range | 20 | 6.25 |
| `overture` | truncation | cold | 20 | 9/20 | 5 | 15.45 | 4 | 3258 | 1429–5376 | range | 19.9 | 6.08 |
| `overture` | typo | cold | 26 | 19/26 | 5 | 15.44 | 4 | 2765 | 1438–5384 | range | 19.9 | 6.64 |
| `overture` | session | cold | 36 | 36/36 | 5 | 15.44 | 4 | 2876 | 1447–5717 | range | 19.9 | 6.19 |
| `overture` | session | **warm** | 36 | 36/36 | 1 | 0.48 | 1 | 1286 | 13–6116 | range | 2.8 | 1.05 |
| `stlouis` | prefix | cold | 16 | 16/16 | 4 | 0.38 | 4 | 2561 | 1030–4230 | range | 0 | 0.00 |
| `stlouis` | typo | cold | 23 | 11/23 | 13 | 2.20 | **13** | 12264 | 1101–31880 | range | 0 | 0.00 |
| `stlouis` | address | cold | 11 | 11/11 | 4 | 0.37 | 4 | 3742 | 2576–9429 | range | 0 | 0.00 |
| `stlouis` | session | cold | 32 | 32/32 | 4 | 0.38 | 4 | 2969 | 1082–4166 | range | 0 | 0.00 |
| `stlouis` | session | **warm** | 32 | 32/32 | 1 | 0.21 | 1 | 1129 | 224–4434 | range | 0 | 0.00 |
| `bexar` | prefix | cold | 18 | 18/18 | 4 | 0.33 | 4 | 3334 | 1404–4440 | range | 0 | 0.00 |
| `bexar` | typo | cold | 25 | 9/25 | 23 | 2.54 | **23** | 14945 | 1881–42089 | range | 0 | 0.00 |
| `bexar` | address | cold | 8 | 8/8 | 4 | 0.31 | 4 | 3302 | 2376–4444 | range | 0 | 0.00 |
| `bexar` | session | cold | 33 | 33/33 | 4 | 0.33 | 4 | 3220 | 1737–4750 | range | 0 | 0.00 |
| `bexar` | session | **warm** | 33 | 33/33 | 1 | 0.12 | 1 | 998 | 226–4266 | range | 0 | 0.00 |
| `geoboundaries` | prefix | cold | 38 | 38/38 | 2 | 3.73 | 2 | 2283 | 863–3206 | full | 12 | 0.86 |
| `geoboundaries` | typo | cold | 30 | 28/30 | 2 | 3.73 | 2 | 2209 | 791–3500 | full | 11.9 | 0.91 |
| `geoboundaries` | session | cold | 27 | 27/27 | 2 | 3.73 | 2 | 2323 | 837–3461 | full | 12 | 0.91 |
| `geoboundaries` | session | **warm** | 27 | 27/27 | 0 | 0.00 | 0 | 0 | 0–3272 | full | 1.8 | 0.05 |

Both sanity expectations hold: Overture's cold prefix query is **depth 3–4**
(3 at the median, 4 once a range read is needed), and geoBoundaries reports
`strategy: full`. **No harness errors in 515 recorded lines**, so nothing
below is a gap.

### Where the cost actually is

Split by phase, cold scenarios only (median over every cold query of the
catalog):

| catalog | queries | requests | bytes (MiB) | depth | load's share of bytes | search alone |
|---|---|---|---|---|---|---|
| `overture` | 107 | 5 | 15.43 | 4 | **97.1 %** | 1 req / 0.45 MiB / depth 1 |
| `stlouis` | 82 | 4 | 0.38 | 4 | 44.8 % | 1 req / 0.21 MiB / depth 1 |
| `bexar` | 84 | 4 | 0.33 | 4 | 62.6 % | 1 req / 0.12 MiB / depth 1 |
| `geoboundaries` | 95 | 2 | 3.73 | 2 | **100 %** | 0 req / 0.00 MiB / depth 0 |

Three things fall out of this, and they are what the sidecars have to aim at:

1. **On Overture a finished-name query is almost entirely `load()`.** 97 % of
   its bytes are the manifest plus the 12.9 MB eager "prominent" subset plus
   the main index's footer; the search itself is typically **one** range read
   of ~0.45 MiB, and for a median prefix query **zero** — the prominent
   subset's first wave answers from memory. A sidecar that makes the *search*
   cheaper on Overture is optimizing 3 % of the bytes. The eager subset is
   the target.
2. **geoBoundaries cannot be improved by a read sidecar at all**, which is
   why it is the control: 3.73 MiB downloaded whole, every query answered in
   memory, `search` 0 requests. Its only lever is the 3.73 MiB itself.
3. **St. Louis and Bexar are the opposite shape.** No eager subset, no
   boundary assets, ~0.33–0.38 MiB and depth 4 for an ordinary query — and
   then the typo rows below.

### The retry ladder is the worst thing in the matrix

**This section describes the UNMODIFIED client.** [Candidate D](#candidate-d-client-only-fixes),
landed in Tasks 3–5 and measured in Task 6, cuts every number on this page
by roughly half to 14×, because it shares one row-group cache across the
ladder's rungs instead of re-fetching a group each rung re-touches. The
retry ladder is still the most expensive thing in the matrix relative to an
ordinary query, but it is no longer anywhere near as slow in absolute terms
as the numbers below say. See that section for the re-measurement.

A `typo` query on an address catalog runs the retry ladder (alias →
interpolated → directional → suffix → relaxed), and **each rung is a
sequential probe**: `requests` and `depth` are the *same number* on every one
of those rows, which is the signature of a read that never overlaps anything.

| | median | worst measured |
|---|---|---|
| `stlouis` typo | 13 req / depth 13 / 12.3 s | `hamptno ave`: 23 req, depth 23, **19.6 s**, 0 rows |
| `bexar` typo | 23 req / depth 23 / 14.9 s | `600 hemisfiar plaza way`: 43 req, depth 43, **35.3 s**, 0 rows |

`bexar`'s `4522 fredricksburg rd` spends 26 requests and 17.8 s to return 3
rows, none of them the one asked for. These are the cases where today's
client is both slowest and wrongest, and they are 12/23 and 16/25 of the
typo corpora respectively. Bexar is worse than St. Louis because it publishes
one row per address rather than parcel ranges, so more rungs run before the
ladder gives up.

An ordinary address, by contrast, is cheap and exact — **19/19 hit**, every
one of them. What it costs depends only on which rung answered:

| rung | `stlouis` cases | requests / depth | ms |
|---|---|---|---|
| prefix (no retry) | 6 | 4 / 4 | 2983–3819 |
| `alias` | 1 | 5 / 5 | 3742 |
| `interpolated` | 3 | 7–9 / 7–9 | 7034–8535 |
| `directional` | 1 | 9 / 9 | 7987 |

All 8 Bexar addresses answer on the plain prefix at 4 requests / depth 4 /
2550–4097 ms — the expected consequence of one row per address rather than a
range to interpolate inside.

### A warm instance is 1.4–6.8× cheaper, and nothing today reuses one

The `session` scenario typed one search box one keystroke at a time. Cold is
a fresh `Geocoder` per keystroke (the harness default, and a defined
baseline rather than a realistic one); warm reuses one instance per sequence,
which is what a real search box does.

**These are whole-session totals, loads included.** An earlier draft of this
file reported the warm rows without the shared `load()` each sequence needs —
it ran outside the measured window — which understated Overture's warm
session by ~76 MiB and claimed geoBoundaries' 27 warm keystrokes "cost
nothing at all" when they cost four loads. `measureQuery` now opens a warm
sequence's instance *inside* the window and charges it to that sequence's
first keystroke, and the warm rows below are a re-measurement (2027-01-01
01:56–02:05, `out/today-warm.jsonl`). The cold rows are unchanged — a cold
query always logged its own load — and come from the original matrix.
`opened` on each line, and `openedQueries` on each summary, say how many
loads a total contains.

| catalog | mode | keystrokes | loads | requests | bytes (MiB) | depth/keystroke | total ms |
|---|---|---|---|---|---|---|---|
| `overture` | cold | 36 | 36 | 229 | 577.69 | 4 | 108 208 |
| `overture` | warm | 36 | **5** | 165 | **136.96** | 1 | 52 323 |
| `stlouis` | cold | 32 | 32 | 174 | 19.10 | 4 | 94 052 |
| `stlouis` | warm | 32 | **4** | 85 | 12.35 | 1 | 39 391 |
| `bexar` | cold | 33 | 33 | 173 | 14.32 | 4 | 105 966 |
| `bexar` | warm | 33 | **4** | 79 | 7.41 | 1 | 33 802 |
| `geoboundaries` | cold | 27 | 27 | 54 | 100.71 | 2 | 60 450 |
| `geoboundaries` | warm | 27 | **4** | 8 | 14.92 | 0 | 10 501 |

So reuse is worth **1.5–6.8× on bytes** (Overture 4.2×, St. Louis 1.5×,
Bexar 1.9×, geoBoundaries 6.8×) and 1.4–6.8× on requests (1.4×, 2.0×, 2.2×,
6.8× in the same order) — real, and a good deal less than the 3–12× the
uncorrected numbers implied. The honest reading
of geoBoundaries' warm row is the clearest: 27 keystrokes over four
sequences cost **four loads and nothing else** — 8 requests, 14.92 MiB, and
every keystroke *between* loads free (0 requests, 0 ms at the median). That
is the shape a sidecar cannot improve, because the cost is one whole-file
download per session, not per query.

The per-keystroke warm rows in the baseline table above are *search-phase*
figures for the 32 of 36 keystrokes that did not open anything — which is why
their medians are 1 request and their `ms` range now reaches 6 s: the one
keystroke carrying its sequence's load is in that range too.

One number in the warm column is still not what it looks like: a 2-character
keystroke is expensive even warm. Overture's `ca` cost **26 requests, 25.4
MiB and depth 8** — a short prefix misses the prominent subset and falls
through to range reads of many candidate row groups, where a finished name
(`san francisco`, 4 req / depth 3) does not. Short prefixes, not long ones,
are where Overture's range path is exercised.

**This section, too, describes the unmodified client.**
[Candidate D](#candidate-d-client-only-fixes) cuts these warm-session
totals further — 1.5–3.2× more, on top of the reuse win above — because the
shared row-group cache now also helps ACROSS keystrokes of the same warm
session, not just within one query's retry ladder.

## What today gets wrong

Reproduced from Task 1's verification pass, independently, three runs each:

| catalog / scenario | hit | Task 1 recorded |
|---|---|---|
| `overture` truncation | 9/20 | 9/20 |
| `overture` typo | 19/26 | 18/26 |
| `stlouis` typo | 11/23 | 12/23 |
| `bexar` typo | 9/25 | 10/25 |
| `geoboundaries` typo | 28/30 | 28/30 |
| everything else | all hit | all hit |

Three of the five agree exactly; the other two differ by one query. Those are
fuzzy-fallback cases sitting on the similarity threshold, and which side they
fall takes a different answer on a different run — see the identity section
below, which is the same phenomenon.

The misses, named, so a later run can check it fixed the right ones:

- **`overture` truncation (11):** `san`, `los`, `sea`, `bos`, `mex`, `mum`,
  `tok`, `cape`, `mont`, `chiang`, `bog`. Every one returns a full list of 6–8
  rows; the recognizable place just is not in it. This is a *ranking* failure,
  not a read failure — nothing is missing from the index, and the cost of
  getting it wrong is identical to the cost of getting it right.
- **`overture` typo (7):** `san francsico`, `pairs`, `tokoy`, `buenos aries`,
  `prto`, `hanio`, `amstedam`.
- **`stlouis` typo (12):** `forst park`, `foerst park`, `oilve st`,
  `lindel blvd`, `gravios ave`, `hamptno ave`, `markte st`, `s grnad blvd`,
  `4100 delamr blvd`, `100 n broadwya`, `1 s memorail dr`, `2106 blari ave`.
  Seven of the twelve return **0 rows**.
- **`bexar` typo (16):** `fredricksburg rd`, `culbera rd`, `bandrea rd`,
  `san pedor ave`, `nacogdohces rd`, `austn hwy`, `e housotn st`,
  `w commerec st`, `broadwya`, `san antoino isd`, `convrese el`,
  `helotse el`, `200 e housotn st`, `4522 fredricksburg rd`,
  `100 auditorum circle`, `600 hemisfiar plaza way`. Twelve return **0 rows**.
- **`geoboundaries` typo (2):** `canda`, `indai` — both return rows, just not
  Canada or India. The full-load path scans the whole index, so this is
  nearly solved there, which is the point of keeping it as a control.

## A finding that changes the identity gate

The experiment's fourth rule is that a sidecar may never change *which* rows
an answer contains. That rule assumed today's client returns the same rows
twice. **It does not.** Of the 496 recorded queries, **61 returned a different
`topIds` list between runs of the same query against the same catalog** —
`identity: 'varied'` in the output. They are concentrated exactly where
two-wave search is: 15 of 25 Overture prefix queries, 9 of 20 truncations,
3 typos, 26 session keystrokes, and 6 one-character keystrokes on the address
catalogs.

The cause is structural, not a flake. `load()` resolves as soon as the
prominent index's fast wave is ready, **not** when the main index is; a
`search()` issued in that window is answered from whichever wave has landed,
and which one that is depends on the network. The `hit` column is unaffected
— the row the corpus names came back every time on every `prefix` query — so
what varies is the *rest* of the list and its order, not the answer.

A focused 3-run re-measurement of the two worst scenarios (Overture `prefix`
and St. Louis `session`, 57 queries, `out/identity.jsonl`, with
`measure.mjs` now recording `variants` — every distinct answer seen, as one
array of PAIRED `{ ids, names }` rather than two independently deduped lists,
because Overture publishes eight places called San Francisco and two distinct
id lists can share a name list) says how deep it reaches. (`out/identity.jsonl`
itself was recorded just before that shape change, with the two independently
deduped arrays; the counts below were read off it and are unaffected — the
pairing fix changes how the answers are written down, not which were seen.)
18 of those 57 varied, and:

- **rank 1 was identical across runs in 13 of 18** — so usually it is the
  tail that moves, and usually the two answers differ mainly in length (6
  rows against 8, 8 against 3);
- but **in 5 of 18 rank 1 itself changed**. `reykjavik` returned *Reykjavik*
  top in one run and *Reykjavík* — a different feature id — in another;
  St. Louis's single keystroke `4` returned `400 Olive` top in one run and
  `4100- 4300 Lindell` in another;
- the **top 3 were identical in only 8 of 18**.

So "the same rows came back" is not a property today's client has, and a
later run cannot be compared against one run of it. Consequence for the
sidecar gates: **an identity assertion must compare against the SET of
answers today's client gives** (what `variants` records), and for the cases
above "rank 1 is one of the ids today's client returns at rank 1" is the
strongest claim the data supports. The corpus-level `hit` column is not
affected by any of this — the row each corpus entry names came back on every
run of every `prefix` query.

## Candidate D (client-only fixes)

Tasks 3–5 landed three client-only changes in `@cngeo/geocoder-core`, no
catalog sidecar involved — the "free" fixes this experiment's plan grouped
as **candidate D**, the control every later sidecar candidate is measured
against:

1. **Retire the size HEAD** (Task 3): `openRangeIndex` now passes
   `byteLength: toFiniteNumber(manifest.index?.size)` to hyparquet's
   `asyncBufferFromUrl`, so a manifest that already declares its index's
   size skips the HEAD hyparquet would otherwise issue to learn it. Full-load
   catalogs (geoBoundaries) are untouched — `byteLength` is only ever passed
   on the range-mode call.
2. **One row-group cache per handle** (Task 4): a single 48-entry LRU,
   shared by plain search and the address interpolation ladder, replaces
   what were two separate per-consumer caches.
3. **Projected group reads** (Task 5): a range-mode group read now asks
   hyparquet for `CONTRACT_COLUMNS` (plus a catalog's declared
   `gazetteer:range_encoding.columns`, unioned in) instead of every column
   in the row group — a publisher's extras (Overture's `geometry` point
   column, anything else not on the contract) are never decoded.

This task re-ran Task 2's exact matrix against the same four live catalogs
with these three fixes in place, then diffed every query against Task 2's
recorded baseline.

### How this was measured

Same corpora, same scenarios, same 3-run medians, `--label control`, sequential by
catalog (not parallel, so timings stay comparable to Task 2's run):

```bash
node experiments/e15-gazetteer-sidecars/measure.mjs --runs 3 --label control \
  --catalog <k> --scenario <s> [--warm] \
  --out experiments/e15-gazetteer-sidecars/out/control-d.jsonl        # cold
  # (warm session scenarios went to control-d-warm.jsonl, same shape as
  # Task 2's today-warm.jsonl fix)
```

15 cold invocations (the same matrix minus the four `--warm` runs, which went
to their own file) → `out/control-d.jsonl`: 368 query lines + 15 summaries,
0 errors. 4 warm invocations → `out/control-d-warm.jsonl`: 128 query lines +
4 summaries, 0 errors. Run 2027-01-01, 03:13–04:21 local, same Node v24.24.0,
same live catalogs. Both files are gitignored, same as Task 2's.

### Cold: requests, bytes, depth — medians, before → after

| catalog / scenario | requests | bytes (MiB) | depth | hits |
|---|---|---|---|---|
| `overture` prefix | 4 → 4 | 14.99 → 15.37 | 3 → 3 | 25/25 → 25/25 |
| `overture` truncation | 5 → 4 | 15.45 → 15.38 | 4 → 3 | 9/20 → 10/20 |
| `overture` typo | 5 → 4 | 15.44 → 15.38 | 4 → 3 | 19/26 → 19/26 |
| `overture` session | 5 → 4 | 15.44 → 15.38 | 4 → 3 | 36/36 → 36/36 |
| `stlouis` prefix | 4 → 3 | 0.38 → 0.38 | 4 → 3 | 16/16 → 16/16 |
| `stlouis` typo | **13 → 6** | 2.20 → 0.97 | **13 → 6** | 11/23 → 11/23 |
| `stlouis` address | 4 → 3 | 0.37 → 0.37 | 4 → 3 | 11/11 → 11/11 |
| `stlouis` session | 4 → 3 | 0.38 → 0.38 | 4 → 3 | 32/32 → 32/32 |
| `bexar` prefix | 4 → 3 | 0.33 → 0.33 | 4 → 3 | 18/18 → 18/18 |
| `bexar` typo | **23 → 8** | 2.54 → 0.88 | **23 → 8** | 9/25 → 9/25 |
| `bexar` address | 4 → 3 | 0.31 → 0.31 | 4 → 3 | 8/8 → 8/8 |
| `bexar` session | 4 → 3 | 0.33 → 0.33 | 4 → 3 | 33/33 → 33/33 |
| `geoboundaries` prefix | 2 → 2 | 3.73 → 3.73 | 2 → 2 | 38/38 → 38/38 |
| `geoboundaries` typo | 2 → 2 | 3.73 → 3.73 | 2 → 2 | 28/30 → 28/30 |
| `geoboundaries` session | 2 → 2 | 3.73 → 3.73 | 2 → 2 | 27/27 → 27/27 |

Three expectations from the brief, checked against this table:

- **geoBoundaries (the full-load control) is unchanged, exactly** — not
  "possibly the HEAD": its `totalRequests`/`totalBytes` are byte-identical
  between `today.jsonl` and `control-d.jsonl` on all three scenarios
  (e.g. prefix: 76 requests / 148,628,982 bytes, both runs). `byteLength`
  is only ever passed on the range-mode call (`geocoder.js` `_doLoad`), so
  a full-load catalog never reaches the changed code path at all — there
  was never a HEAD here to retire.
- **Cold depth is down by 1 on every range-catalog scenario where a range
  read is actually needed at the median** — `truncation`/`typo`/`session`
  on Overture, and every scenario on St. Louis/Bexar. `overture prefix` is
  the one median that does **not** move, and the reason is visible at the
  per-query level, not a counterexample: roughly half its queries (finished
  names like `paris`, `boston`) answer entirely from the in-memory
  prominent-wave pass with **zero** range reads, so there is no footer fetch
  for a retired HEAD to shorten. For the half that do need a range read the
  shift is there — e.g. `san francisco` was 5 req / depth 4 in `today.jsonl`
  and is 4 req / depth 3 in `control-d.jsonl`, same row, same hit.
- **Cold bytes are down on range group reads, and the single biggest
  absolute win is the retry ladder** (next section), not Overture's
  multilingual columns — but the *relative* per-read cut is biggest on
  Overture, as the brief predicted: restricting a single range search read
  to a query that did issue one, the median search-phase payload drops
  15–16 % on Overture's `prefix`/`typo` (481→403 KiB, 477→404 KiB) against
  **0 %** on St. Louis/Bexar's equivalent single-group `prefix`/`session`
  reads (212→212 KiB, 126→126 KiB unchanged) — those catalogs' ordinary
  rows are already narrow, so there is little left to project away on a
  single read. The address catalogs' real win is elsewhere:

### The retry ladder, re-measured

This was "the worst thing in the matrix" in Task 2 — strictly sequential,
`requests == depth` on every rung. The shared row-group cache (Task 4)
attacks exactly that: a rung that re-touches a group an earlier rung already
read now finds it in the handle's cache instead of re-fetching it.

| | before (median) | after (median) | worst case, before → after |
|---|---|---|---|
| `stlouis` typo | 13 req / depth 13 / 12.3 s | **6 req / depth 6 / 1.8 s** | `hamptno ave`: 23→**6** req, depth 23→**6**, 19.6 s→**1.4 s**, still 0 rows |
| `bexar` typo | 23 req / depth 23 / 14.9 s | **8 req / depth 8 / 5.5 s** | `600 hemisfiar plaza way`: 43→**22** req, depth 43→**22**, 35.3 s→**15.9 s**, still 0 rows |

St. Louis's median ladder cost fell **54 % on requests, 56 % on bytes, 85 %
on time** (12.3 s → 1.8 s); Bexar's fell **65 % on requests, 65 % on bytes,
63 % on time**. Every one of these rows returns exactly what it returned
before — `hamptno ave` and `600 hemisfiar plaza way` are still misses, 0
rows, `identity: stable` both sides — the cache changes how many times a
group is re-read, never what is in it. Bexar's worst case is still the
worst case in the matrix at 22 requests and 15.9 s, but it used to be 43
requests and 35.3 s to get there.

(`stlouis`/`bexar` `prefix`/`address`/`session` also show the flat −1
request / −1 depth from HEAD retirement, same as every other range-catalog
scenario above; their `typo` scenario shows both that **and** the cache
win, which is why its improvement is so much larger than the others'.)

### Warm sessions, re-measured

The shared cache also pays off **across** keystrokes of one warm session,
on top of the instance-reuse win Task 2 already measured (re-using the
`Geocoder` itself). Same four sequences, same re-measurement method as
Task 2's C1 fix (load charged to the first keystroke that triggers it):

| catalog | requests (before → after) | bytes MiB (before → after) | total ms (before → after) |
|---|---|---|---|
| `overture` | 165 → 70 (**−58 %**) | 136.96 → 94.46 (**−31 %**) | 52,323 → 24,276 (**−54 %**, 2.2×) |
| `stlouis` | 85 → 29 (**−66 %**) | 12.35 → 3.45 (**−72 %**) | 39,391 → 12,323 (**−69 %**, 3.2×) |
| `bexar` | 79 → 33 (**−58 %**) | 7.41 → 3.40 (**−54 %**) | 33,802 → 11,207 (**−67 %**, 3.0×) |
| `geoboundaries` | 8 → 8 (0 %) | 14.92 → 14.92 (0 %) | 10,501 → 9,430 (−10 %, noise) |

Number of session-opening loads is unchanged (5/4/4/4, same as Task 2) — the
win is entirely in what each subsequent keystroke costs, not in how often a
session re-opens. geoBoundaries' warm row is flat on requests and bytes, as
expected for a full-load catalog never touching the changed code; its ms
difference is inside run-to-run noise (both runs are 4 loads and otherwise
near-zero-cost keystrokes).

Overture's byte win (−31 %) is smaller than its request win (−58 %) because
five session-opening loads (~15.7 MiB each, unaffected by anything in
candidate D — the eager "prominent" subset and manifest are not projected)
still dominate the total; the saved bytes come entirely from the cheaper
projected range reads on the keystrokes between loads.

### What moved the wrong way

Disclosed rather than buried: `trailingOther` (work a query causes but does
not wait for — background main-index continuation past a `load()` that
resolved on the prominent wave) went **up**, not down, for the two address
catalogs' warm sessions:

| catalog | `trailingOther` before (warm) | after (warm) |
|---|---|---|
| `overture` | 46 req / 13.62 MiB | 47 req / 11.42 MiB |
| `stlouis` | 12 req / 0.47 MiB | 17 req / 1.80 MiB |
| `bexar` | 8 req / 0.20 MiB | 17 req / 1.29 MiB |
| `geoboundaries` | 0 | 0 |

St. Louis's trailing requests rose 42 % (12→17) and its bytes nearly
quadrupled (0.47→1.80 MiB); Bexar's trailing requests more than doubled
(8→17) and its bytes rose over 6× (0.20→1.29 MiB). This is disclosure, not
a correctness problem —
`trailingOther` is by definition work that happened after the query it is
billed to had already answered, so it cost nothing on the critical path that
any of the tables above measure — but it is a real cost moving the wrong
way, plausibly because the now-cheaper, now-faster main reads let more
background continuation land inside a session's lifetime than before. No
equivalent cold-mode comparison exists: `today.jsonl` predates the
`trailingOther` field entirely (Task 2 disclosed this), so the cold figures
above (47 req / 15.13 MiB Overture, 15 req / 1.92 MiB St. Louis, 15 req /
0.91 MiB Bexar, 0 geoBoundaries) are new information, not a delta.

Three `hit` flips, all on Overture's fuzzy-threshold scenarios, net +0:
`truncation "chiang"` and `typo "prto"` flipped miss→hit; `typo "springfeld"`
flipped hit→miss. These sit exactly on the similarity threshold Task 2 named
as the cause of its own ±1 reproduction noise between Task 1 and Task 2 —
nothing in candidate D touches scoring or the fuzzy fallback, and the
direction is mixed (two gained, one lost), consistent with threshold noise
rather than a systematic regression.

### The identity gate

Per the Task 2 ruling this task was briefed against: identity is checked as
a **set**, not a position, against the **union** of variants Task 2's
baseline recorded for each query (its `topIds` plus, when `identity:
'varied'`, every entry in its `variants` array) — because 61/496 of Task 2's
own queries returned different row sets between identical runs of the
*unmodified* client, a known structural race (`load()` resolving on the
prominent-wave pass before the main index settles). `out/compare-control.mjs`
(gitignored) implements this: every `control-d*.jsonl` line's own signature
set (its `topIds`, plus any `variants`) is checked against the matching
`today*.jsonl` line's recorded signature set, sorted so a reordering within
an already-unordered tail is not counted as a difference.

Across all 496 queries (cold + warm):

- **438 of 496 were `stable` at the baseline** (today's client gave the
  same `topIds` on all 3 runs). Of those, **423 matched exactly** under
  candidate D and **15 did not** (4 changed to a different stable answer, 11
  became newly `varied`).
- **58 of 496 were already `varied` at the baseline.** Of those, 13 of
  candidate D's answers matched one of the baseline's recorded variants
  exactly; 45 produced a signature outside that small 3-run sample. (This is
  58, not the 61 quoted above: that count used `today.jsonl`'s own
  now-superseded warm rows; this comparison uses `today-warm.jsonl`'s
  corrected re-measurement as the baseline's warm source, per Task 2's own
  fix. Same phenomenon, 3 fewer queries landed on the "varied" side of the
  coin on the corrected re-run.)
- **3 `hit`/`miss` flips**, covered above.

That is 60 queries (4 + 11 + 45) whose result set is not literally one of
what `today*.jsonl` recorded. **Every single one of them is the known
race, not a new source of nondeterminism**, checked by catalog:

| catalog | flagged | of which |
|---|---|---|
| `overture` | 55 | two-wave prominent/main-index search — the mechanism Task 2 named |
| `stlouis` | 3 | all 3 are the single-character session keystroke `"2"` (cold and warm) and `"4"` (cold) — Task 2's own "6 one-character keystrokes on the address catalogs" category |
| `bexar` | 2 | both single-character session keystrokes, `"3"` and `"7"` |
| `geoboundaries` | **0** | — |

**Zero flagged queries on geoBoundaries** (the full-load control, which
cannot race because it answers from one fully-loaded in-memory index) and
**zero on an ordinary multi-character address or prefix query** on St. Louis
or Bexar outside the single-digit-keystroke category. Every flagged query
falls inside one of the two race categories Task 2's own baseline already
named before candidate D existed.

This is consistent with, not contrary to, what candidate D actually changes:
none of the three fixes touch ranking, scoring or which rows a search
selects — the projection list (`CONTRACT_COLUMNS`) includes every column the
e15 corpora's ranking and interpolation depend on (`class`, `population`,
`area_km2`, `addr_low`/`addr_high`/`addr_parity`), verified by reading
`packages/geocoder-core/src/types.js`. What candidate D changes is
*timing* — fewer, faster, more-often-cached reads — and the prominent/main
race is resolved by timing, so a faster client draws from the same
nondeterministic distribution differently, not from a new one. The rate of
flagged queries here (60/496 ≈ 12 %) is nearly identical to Task 2's own
within-baseline varied rate (61/496 ≈ 12 %) — consistent with the same race
being sampled twice by two independent sets of 3 runs, not a new source of
variance added on top.

**Identity gate: PASS**, with the known-race exception applied and fully
accounted for above. No genuine result change — one not explained by the
pre-existing prominent/main-index race or the single-character-keystroke
race — was found in 496 queries across cold and warm, on four catalogs, two
load strategies, and five scenario types. Misses stayed misses everywhere
except the two threshold-noise flips already covered.

## Candidate A: a published planning sidecar

Tasks 7–9 gave `@cngeo/geocoder-core` a sidecar-planned range path: a
catalog can publish a `cng-pqidx/1.0` index of its gazetteer-index parquet's
own footer, bound by `cng:indexes` (STAC) or `index.planning_index` (a
legacy `cnmw-index/1.0` manifest), and `openRangeIndex` plans the row-group
layout from that document instead of the parquet's real footer — one small
request instead of a HEAD-sized probe plus a footer GET. This task builds
real sidecars for the three catalogs whose range path can use one
(geoBoundaries is the full-load control; there is no footer to replace) and
measures what changes, against **Candidate D** (Tasks 3–5, already merged
into the code under test) as the floor, not the Task 2 baseline.

### Building the sidecars

`node experiments/e15-gazetteer-sidecars/build.mjs` runs
`tools/make-parquet-index.mjs <live parquet URL> --columns <contract ∩
schema> --stats name_norm,level --out out/<catalog>.pqidx.json` for each
catalog, then writes `out/<catalog>.collection.json` — the live
manifest/collection with a sidecar asset/field added, the gazetteer-index
parquet href kept **absolute and live**, the sidecar href pointing at
`serve.mjs`'s local origin — and a `out/<catalog>-broken.collection.json`
twin whose sidecar href 404s (the fallback demo, below). `--columns` is
`CONTRACT_COLUMNS` (types.js) intersected against each file's own top-level
schema, read live with one `hyparquet` footer probe before the generator
runs:

| catalog | parquet | contract ∩ schema columns |
|---|---|---|
| `overture` | `overture_division_names.parquet` (409 MB, 876 row groups) | 14: `name`, `name_norm`, `level`, `country`, `feature_id`, `source`, `bbox`, `parent_name`, `area_km2`, `geometry_ref`, `name_lang`, `alt_of`, `class`, `population` |
| `stlouis` | `stlouis-gazetteer.parquet` (35.7 MB, 192 row groups) | 10: `name`, `name_norm`, `level`, `country`, `feature_id`, `source`, `bbox`, `parent_name`, `alt_of`, `class` |
| `bexar` | `bexar-gazetteer.parquet` (26.5 MB, 244 row groups) | 10 (same as `stlouis`) |

**A real bug, found building this, not fixed by this task.** The legacy
`cnmw-index/1.0` manifest path never resolves `index.planning_index.url`
against the manifest's own URL — unlike `index.url` and
`prominent_index.url`, both of which go through `resolveManifestUrl` in
`geocoder.js`. A **relative** sidecar href (the natural form, matching
`index.url`'s own convention, and this script's first draft) reaches
`fetch` unresolved: confirmed live as `planningSource: 'footer'` with a
`PLANNING_INDEX_FAILED`/`fetch-failed` warning (`Failed to parse URL from
./overture.pqidx.json`) on **every single Overture query** — a candidate-A
run that never engaged the sidecar at all, caught only because this task's
brief requires checking `planningSource` per run rather than trusting a
byte-count drop. The STAC path (`stlouis`, `bexar`) does not have this bug:
`attachPlanningIndex` (index-loader.js, task 8) resolves the asset href
during `normalizeStacGazetteerCollection`, before `geocoder.js` ever sees
it. `build.mjs` writes an **absolute** `http://localhost:8315/...` sidecar
href for all three catalogs to sidestep this for measurement; the bug
itself is flagged as a follow-up for `geocoder.js` (resolve
`manifest.index.planning_index.url` the same way `index.url` is resolved)
and is **not** fixed here — out of this task's scope.

### Gate 1 — raw sidecar bytes vs. the real footer (≥ 10× required): **FAIL**

| catalog | sidecar bytes | `footer_metadata_bytes` | ratio |
|---|---|---|---|
| `overture` | 496,930 | 2,149,651 | **4.3×** |
| `stlouis` | 81,182 | 167,506 | **2.1×** |
| `bexar` | 99,668 | 210,510 | **2.1×** |

None reaches the brief's ×10 target. The reason is visible in
`make-parquet-index.mjs`'s own build warning on all three
(`the index is … more than 5% of the real footer … the column list may be
wide enough that the footer is the better deal`): covering **every**
contract column across every row group (192–876 of them) costs
offset/length/num_values arrays per covered leaf, and that scales with row
groups × columns the same way the footer's own thrift encoding does — a
published sidecar is a smaller, flatter JSON encoding of *mostly the same
information*, not an order-of-magnitude fewer facts. The name_norm
min/max statistics (the one thing genuinely new, and the reason the row
groups can be pruned without the footer) are a small fraction of the
total — see the string-stats weight below.

### Gate 2 — cold depth (hoped: 3 → 2; record actual): **FAIL, unchanged at 3**

| catalog / scenario | control-d depth | candidate A depth |
|---|---|---|
| `overture` prefix/truncation/typo/session | 3 | **3** |
| `stlouis` prefix/address/session | 3 | **3** |
| `stlouis` typo (ladder) | 6 | **6** |
| `bexar` prefix/address/session | 3 | **3** |
| `bexar` typo (ladder) | 8 | **8** |

The sidecar GET replaces the footer GET at the **same position** in the
dependency chain (manifest → plan-fetch → group-read): it cannot remove a
step Candidate D's HEAD-retirement did not already remove, because the
group read still cannot start before the plan — sidecar or footer — is in
hand, and the plan still cannot be fetched before the manifest names its
URL. The typo ladder's depth is untouched for the same reason the
byte savings below don't scale with ladder length: the plan-fetch happens
**once per opened handle**, not once per rung: Candidate D's shared
row-group cache is what cut the ladder's depth (13→6, 23→8), and nothing
here touches that cache.

### Gate 3 (not in the brief's named three, but the real finding) — cold bytes

Every range-path scenario drops by almost exactly
`footer_metadata_bytes − sidecar bytes`, confirming the savings are the
footer→sidecar substitution and nothing else:

| catalog / scenario | control-d bytes | candidate A bytes | saved | relative |
|---|---|---|---|---|
| `overture` prefix | 15.373 MiB | 13.808 MiB | 1.565 MiB | **10.2 %** |
| `overture` truncation | 15.375 MiB | 13.824 MiB | 1.551 MiB | 10.1 % |
| `overture` typo | 15.380 MiB | 13.805 MiB | 1.575 MiB | 10.2 % |
| `overture` session | 15.382 MiB | 13.824 MiB | 1.558 MiB | 10.1 % |
| `stlouis` prefix/address/session | 0.375–0.376 MiB | 0.293–0.294 MiB | ~0.082 MiB | **21.8–21.9 %** |
| `stlouis` typo (ladder) | 0.973 MiB | 0.891 MiB | 0.082 MiB | 8.4 % |
| `bexar` prefix/address/session | 0.312–0.331 MiB | 0.207–0.225 MiB | ~0.106 MiB | **30.2–33.7 %** |
| `bexar` typo (ladder) | 0.880 MiB | 0.774 MiB | 0.106 MiB | 12.0 % |

`(2,149,651 − 496,930)/1024/1024 = 1.576 MiB` (Overture),
`(167,506 − 81,182)/1024/1024 = 0.0823 MiB` (St. Louis),
`(210,510 − 99,668)/1024/1024 = 0.1057 MiB` (Bexar) — every measured delta
above matches its catalog's predicted number to three significant figures.
**Relative** savings are biggest on the smallest catalogs (St. Louis,
Bexar), where the footer is a bigger share of an ordinary query's total
bytes; **absolute** savings are biggest on Overture, whose footer is the
largest. Requests are unchanged everywhere (Gate 2), so this is a pure
bytes win with no latency-shape change.

**Warm sessions are noisier and do not show a clean win.** Same method as
Candidate D's re-measurement (one load charged to its first keystroke),
3-run medians per keystroke, summed per session:

| catalog | control-d | candidate A |
|---|---|---|
| `overture` | 70 req / 94.46 MiB / 24,276 ms | 85 req / 92.39 MiB / 22,807 ms |
| `stlouis` | 29 req / 3.45 MiB / 12,323 ms | 30 req / 4.13 MiB / 4,821 ms |
| `bexar` | 33 req / 3.40 MiB / 11,207 ms | 34 req / 2.58 MiB / 5,310 ms |

Opened-load counts match exactly (5/4/4, same as every prior warm
measurement), so these are not different sessions — but request counts rose
by one to fifteen and bytes moved in both directions. This is the same
two-wave prominent/main-index race and single-character-keystroke
nondeterminism the identity section below documents, landing differently
across a handful of session-opening loads measured once each (3 runs
median per keystroke, not per session) — not a regression attributable to
the sidecar, which only ever changes ONE fetch per opened handle and cannot
by itself explain a request count moving by fifteen. Read the cold,
per-query table above as the real signal; the warm totals are disclosed
rather than smoothed over.

### Gate 4 — `topIds` identical to control-d: **PASS**, same known-race exception as Task 6

`out/compare-a.mjs` (Task 6's `compare-control.mjs`, retargeted at
`control-d*.jsonl` as the baseline and `candidate-a*.jsonl` as the
candidate) applied the identical set-based comparison across all 412
candidate-A query lines with a control-d counterpart:

- **355 of 412 were `stable` in control-d and matched exactly.**
- Of the remainder, every flagged query (`stableChanged`,
  `newNondeterminism`, `variedNewVariant` combined) falls inside one of
  Task 2/6's own documented race categories, checked by key: Overture's
  two-wave prominent/main-index race (`prefix "paris"/"tokyo"`,
  `typo "prto"`, `truncation "san"`, several `session` keystrokes) or a
  single-character session keystroke on an address catalog
  (`stlouis session "2"`, `bexar session "7"`). **Zero** flagged queries on
  an ordinary multi-character St. Louis or Bexar query, and **zero** on
  geoBoundaries.
- **One hit/miss flip**: `overture typo "prto"` (hit in control-d, miss in
  candidate A) — the same fuzzy-similarity-threshold query Task 6's own
  RESULTS.md already named as sitting on the threshold and flipping
  between independent 3-run samples (`chiang`/`prto`/`springfeld`).

No genuine result change was found outside those two pre-existing races,
which is the same standard Task 6 applied to Candidate D. geoBoundaries'
single confirmation scenario (next section) is additionally **byte-exact**,
not just hit-identical.

### The geoBoundaries control, confirmed unchanged

One scenario, against the **live** catalog (no sidecar: full-load has no
footer to plan from) — `prefix`, 38 queries, 3 runs, `--label A`:
`totalBytes: 148,628,982` in both `candidate-a.jsonl` and `control-d.jsonl`,
byte-for-byte identical, `planningSource` absent on every line (the field
is `undefined` on the full-load path, as `IndexInfo`'s own doc comment
says). Confirms the brief's prediction directly rather than by inference:
sidecars only ever touch the range path, and geoBoundaries' full-load
strategy never reaches that code at all.

### Fallback demo: a 404'd sidecar, one measured query per catalog

`out/<catalog>-broken.collection.json` points the sidecar asset/field at a
URL that does not exist. One representative query per catalog, happy path
(sidecar engaged) next to the fallback (sidecar 404s):

| catalog | query | sidecar engaged | sidecar 404s |
|---|---|---|---|
| `overture` truncation | `"san"` | 12 req / 16,048 KiB / `sidecar` / miss | 13 req / 18,806 KiB / `footer` / miss |
| `stlouis` address | `"4100 Delmar"` | 3 req / 254.0 KiB / `sidecar` / hit | 4 req / 338.3 KiB / `footer` / hit |
| `bexar` address | `"100 Military Plaza"` | 3 req / 219.3 KiB / `sidecar` / hit | 4 req / 327.5 KiB / `footer` / hit |

Every fallback run reports `planningSource: 'footer'` and a
`PLANNING_INDEX_FAILED` warning with `reason: 'fetch-failed'`
(`HTTP 404`), and answers **exactly as well as the happy path** — `"san"`
is still one of the documented truncation misses (unrelated to sidecars;
it misses on both paths), and both addresses still hit. The fallback costs
**exactly one extra request** (the failed sidecar probe) plus the full
footer's bytes instead of the sidecar's smaller ones — i.e. it pays the
Candidate-D price, not a new penalty, once the sidecar is ruled out. No
scenario broke, hung, or returned a different answer because its sidecar
was unreachable.

### String-stats weight, and the A-truncation decision

What fraction of each sidecar's raw bytes is spent on `name_norm`'s
min/max statistic strings — the one thing a footer read strictly lacks, and
the input to the brief's truncation rule (implement truncated-prefix stats
only if they would cut ≥ 30 % of sidecar bytes):

| catalog | name_norm min+max bytes | sidecar bytes | weight |
|---|---|---|---|
| `overture` | 26,309 | 496,930 | **5.3 %** |
| `stlouis` | 14,726 | 81,182 | **18.1 %** |
| `bexar` | 17,493 | 99,668 | **17.6 %** |

All three are well under 30 %. **Decision: truncation is NOT warranted.**
The dominant cost on every sidecar is the offset/length/num_values arrays
for every *other* covered column across hundreds of row groups (Gate 1's
finding), not the name_norm strings a truncated-prefix scheme would
shrink — so a generator `--stats-truncate N` / client widen-by-one-group
follow-on would spend effort on the wrong 5–18 %, not the other 82–95 %. No
follow-on step was implemented.

### Verdict

Candidate A passes the identity gate and delivers a real, if modest, byte
reduction (8.4–33.7 % per range-path query, scaling with how much of the
read's total bytes the footer itself was) with zero behavior change and a
safe, self-disclosing fallback. It **fails both of the brief's headline
gates**: the sidecar is 2–4× smaller than the footer it replaces, not 10×,
because it is a flatter encoding of mostly the same per-row-group facts
rather than an order of magnitude fewer of them; and cold depth does not
improve at all, because the sidecar occupies the exact same position in
the request chain Candidate D's HEAD-retirement already shortened. A
published sidecar is a bytes optimization on this measurement, not a
latency one — the opposite of what Candidate D's HEAD-retirement was.

## Candidate B: rank-bounded candidate-group selection under truncation

Tasks 11–12 gave `@cngeo/geocoder-core`'s range path a second lever,
independent of Candidate A's sidecar: when a query's candidate row groups
exceed `RANGE_MAX_CANDIDATE_GROUPS` (24, hardcoded, no public override),
`selectCandidateGroups` no longer just takes the first 24 in name order. It
keeps every exact-match group unconditionally, then fills the remaining
slots by ascending `minLevel`, then descending `maxPopulation` (against a
threshold), then viewport overlap, then name order — bounds supplied by
`footerLevelBounds`, which reads per-row-group `{ minLevel, maxPopulation,
bbox }` from whichever of three independently-optional sources exists: a
sidecar's `computed_statistics` (data-derived min/max, Task 12), a
sidecar's or footer's native per-row-group `level` column statistics, or a
sidecar's `geometry.bbox`. The goal: a single-letter or single-digit query
that used to truncate to 24 arbitrary name-order groups instead keeps the
groups most likely to hold the answer.

### The truncation corpus

Every existing `truncation` entry in `corpora/overture.json` (the only
catalog with one before this task) turned out **not to truncate** —
`"san"` is 10 candidate groups, `"sa"` is 19, both under the 24 cap.
Confirmed live by calling `findCandidateGroups` directly against each
catalog's open range handle before writing anything, rather than trusting
the existing hand-picked entries:

| catalog | query | candidate groups | truncates (cap 24)? |
|---|---|---|---|
| overture | `"a"` / `"m"` / `"s"` | 37 / 39 / 54 | yes |
| overture | `"san"` | 10 | no |
| stlouis | `"1"` / `"2"` | 56 / 27 | yes |
| stlouis | `"3"` | 23 | no (kept anyway, as a same-scenario non-truncated comparison point) |
| bexar | `"1"` / `"2"` | 77 / 36 | yes |
| bexar | `"3"` | 21 | no (not added — already under cap, less useful) |

Added: three single-letter entries to `corpora/overture.json`'s
`truncation` array; a new `truncation` array to `corpora/stlouis.json`
(three single-digit entries — this catalog's name space is dominated by
house-number prefixes, so alphabetic single letters yield only 1–2
candidates there, useless for this purpose); a new `truncation` array to
`corpora/bexar.json` (two single-digit entries). Chosen empirically, kept
minimal.

### Ground truth, without raising the cap

There is no supported way to raise `RANGE_MAX_CANDIDATE_GROUPS` from
outside the package — it is a module-level `const`, not covered by the
`Geocoder` constructor's `__deps` seam. `measure.mjs --ground-truth`
instead reuses the real, already-loaded `Geocoder` instance's own private
`_rankAndFilter` (the exact ranking code `search()` itself uses), fed an
**uncapped** row set from the publicly exported `searchRangeIndex(handle,
queryNorm, { maxGroups: Number.MAX_SAFE_INTEGER })` — no production code
changed, only a measurement-time technique. This read is never counted
against the measured query's own `requests`/`bytes`. It runs only for
queries the capped search itself reported `truncated: true` for.

### What bounds source actually engaged, per catalog

Checked directly (not assumed): **Overture's live footer already carries
native per-row-group `level` statistics** (confirmed for all 876 row
groups). Because `footerLevelBounds` is unconditional — there is no option
to turn it off — this means **Overture's "no sidecar" control and
"footer-bounds-only" are not two measurements, they are the same one**:
`minLevel` bounds are already live on every Overture query today, sidecar
or not. St. Louis and Bexar's footers carry **no** level statistics at all
(confirmed: 0/192 and 0/244 row groups), so for them "control" and
"footer-bounds-only" coincide for the opposite reason — bounds are
genuinely null either way without a sidecar. There is no public way to
measure a `B-footer-only` variant distinct from `control` on any of the
three catalogs; the brief's three variants collapse to two measurable
ones (`control` and `B-computed`), and that collapse is itself a finding,
not a gap in this task.

`build.mjs --computed <catalog>` built the three `B-computed` sidecars
(`--computed-stats level,population --computed-bbox bbox` for Overture,
`--computed-stats level --computed-bbox bbox` for St. Louis/Bexar, which
have no population column), served locally from `serve.mjs`. `planningSource`
read `'sidecar'` for every `B-computed` query and `'footer'` for every
`control` query, on all three catalogs — confirmed from the raw measurement
lines, not inferred.

### Gate: recall@5 beats control on the truncation corpus — **FAIL**

**0 of 7** truncated queries had their ground-truth (uncapped) top-5 fully
present in the `B-computed` run's own capped top-5.

| query | ground truth top-5 present in capped top-5? |
|---|---|
| overture `"a"` | no |
| overture `"m"` | no |
| overture `"s"` | no |
| stlouis `"1"` | no |
| stlouis `"2"` | no |
| bexar `"1"` | no |
| bexar `"2"` | no |

Root cause, confirmed by direct probe rather than inferred: the bounds are
**saturated**. For Overture `"m"`, all 39 candidate groups report
`minLevel: 0` — every ~6,400-row group spanning a one-letter name-prefix
range happens to contain *some* level-0 (country/top-admin) row somewhere
in it, so the "ascending minLevel" tiebreak is a complete no-op. The
`maxPopulation` tiebreak is equally saturated (all 39 groups report
`maxPopulation > 1,000,000`). With both bounds tied across the board, the
fill order falls through to the final tiebreak — plain name order — and
the selection is *provably* unchanged from what a client with no bounds at
all would pick: the selected group indices for `"m"` are `322..345`,
strictly consecutive. `"a"` (32/37 groups tied at level 0) and `"s"`
(53/54 tied) show the same pattern, just short of total saturation. A
per-row-group aggregate bound answers "does this bucket of ~6,000 rows
contain *a* good row anywhere," not "is *the* best-ranked row for this
query in this bucket" — and once a query prefix is short enough to need
truncation at all, nearly every bucket already contains *a* country or a
populous place, so the aggregate cannot discriminate among them. This is a
structural limit of per-group bounds, not a bug in the fill-order logic
itself, and it does not improve with `B-computed`'s richer signal (level +
population + bbox) over footer-only level bounds, because the richer
signal saturates identically.

### Gate: no lost exact match — **FAIL** (2 of ~90 measured queries)

`overture|prefix|"san francisco"` and `overture|prefix|"buenos aires"`
each lost one row whose `rank.matchClass` was `'exact'` in `control`'s
top-N. Neither case is truncation (both queries' candidate-group counts
are well under the cap) and in neither case did the candidate **set**
change — `selectCandidateGroups`' rule (a) only *reorders* an
under-the-cap set, it never drops a member. What changed is which row
filled the **last** slot of the (diversity/limit-capped) result list: in
both cases the exact match was the marginal 8th-of-8 entry under
`control`'s read order, and a different, equally-ranked row took that slot
under `B-computed`'s reordered read. This is visible end to end: same
candidate groups, same rows read, different final ranking at the boundary
because the rows arrived at the ranker in a different order. It is a
genuine, if narrow, side effect of reordering reads under the cap — not a
row ever pruned from consideration — and it is exactly the kind of thing
this gate exists to catch.

### Gate: request counts not up — **FAIL** (8 of ~90 queries increased)

Seven of the eight are `+1` request (`"spring"`, `"mumbai"`,
`"reykjavik"`, `"cape town"`, …) — plausible, modest coalescing-boundary
noise from reordering an under-cap read (pitfall 9's "requests are merged
runs of adjacent byte ranges"; a different read order can merge
differently). The eighth, Overture `"s"` (control: 3 req, `B-computed`
median: 12 req), looked alarming enough to check directly.

**Correction (review round 1):** an earlier draft of this paragraph
claimed the selected candidate-group set/order was bit-for-bit identical
between variants and that the cause lay elsewhere in the read path. That
was checked by calling `selectCandidateGroups` directly against each
handle in isolation — which showed the *range path's own* selection logic
would agree if both variants reached it — but the raw measurement rows
show `control` never reaches that logic at all for this query: `control`'s
aggregated row reports `truncated: false` and `phases.search.requests: 0`
in every one of its 3 runs, meaning the answer came entirely from the
eager `prominent_index` fast wave loaded during `load()` — the
candidate-group-selection code path is never entered. `B-computed`'s row,
by contrast, reports `truncated: true` and `phases.search.requests: 9`
(median), i.e. it *does* reach the range search and
`selectCandidateGroups`. These are two structurally different code paths,
not "same groups read, different request shape" — the comparison my
direct probe made was real but irrelevant to what the actual `control`
measurement did. `control`'s `phases.load` also took longer (2,636 ms
median) than `B-computed`'s (1,681 ms), consistent with a remote-footer
read racing a local (already-loaded) prominent-index lookup and losing
more often than a local-sidecar read does — which is this file's
already-documented "two-wave prominent/main-index race" (see the Candidate
D section), not a new mechanism. This task's per-run jsonl rows are
aggregated (median/`.some()`), not a per-run trace, so the race's exact
mechanics aren't independently confirmable from what's committed — but the
structural claim (different code paths, `control` via the fast wave,
`B-computed` via the range path) is what the data supports, and is the
same root cause behind this query's identity-gate instability, below.
Worth its own follow-up: a sidecar that makes planning *faster* can shift
how often the prominent-index shortcut applies, a second-order effect of
candidate A/B's local-sidecar approach that neither candidate's design
anticipated.

### Gate: non-truncated queries byte-identical to control — **FAIL, and not the test this corpus can run**

46 mismatches. This gate's premise doesn't hold for how `B-computed` is
actually deployed: getting `computed_statistics` at all *requires* a
`cng-pqidx/1.0` sidecar (Task 12 adds fields to the same sidecar Task
7–10's Candidate A already built), so switching from `control` (live
catalog, footer-planned) to `B-computed` (local sidecar, sidecar-planned)
changes **two** things at once — Candidate A's already-measured
footer-vs-sidecar metadata-byte saving, and Candidate B's bounds-based
reordering — with no way, from the public API, to hold the first constant
while varying the second. (St. Louis/Bexar's own plain Candidate-A
sidecars, built in Task 10 with `--stats name_norm,level` and no
`computed_statistics`, would isolate this properly, since their regular
footer-style `level` stats feed the *same* `footerLevelBounds` fallback
path — a cleaner A/B was available and not used here, for lack of time;
flagged as the right next step rather than re-run under this task.) Byte
and request deltas reported below are therefore the **combined, real
shipping shape** of the two candidates together, not Candidate B in
isolation — which is also why they mostly point the same direction as
Candidate A's already-reported win (`B-computed` reads *fewer* bytes than
`control` on almost every query, e.g. Overture prefix scenario: 15.38 →
13.88 MiB median) rather than a clean identity match.

### Identity gate (the more reliable signal here)

SET-based, same method as Candidates A/D: of the 53 measured queries, 26
are stable and matched. The other 27 split into **three** categories
(this file's first draft named only two of them, summing to 8 of the 10
non-matching rows rather than all 10 — corrected below), none of which
change any gate verdict above:

- **17 "varied, matched a baseline variant"** — both sides are unstable
  across their 3 runs (the already-documented single-character/two-wave
  race), but every signature `B-computed` produced was already one of
  `control`'s own observed variants. 0 hit/miss flips, 0 rows present in
  `B-computed` and missing from `control`.
- **7 "varied, produced a new variant"** — both sides unstable, but at
  least one of `B-computed`'s signatures was not among `control`'s
  observed variants. All on queries already in the known-race category
  (Overture `"san"`/`"m"`, St. Louis/Bexar single-digit truncation
  entries) or newly exercising it for the first time via this task's own
  truncation-corpus additions on St. Louis/Bexar, where a candidate-group
  read exceeding the worker pool's concurrency (12) resolves its first
  wave by *completion order*, not by request order — confirmed as the same
  pre-existing mechanism documented elsewhere in this file for
  single-character session keystrokes, not something Candidate B
  introduced.
- **2 "new nondeterminism on a baseline-stable query"** — Overture `"a"`
  and `"s"`, both in the headline truncation corpus. `control` was
  perfectly stable across its 3 runs (one signature, no variance);
  `B-computed` was not (2–3 distinct signatures across its 3 runs), with
  *no overlap at all* to `control`'s answer for `"s"` and partial overlap
  for `"a"` (one of `B-computed`'s three runs happened to match
  `control`'s stable signature exactly, the others didn't). `"s"`'s case
  has a confirmed structural cause, not just bad luck: per the request-count
  gate above, `control`'s answer for `"s"` comes entirely from the
  prominent-index fast wave (deterministic, never touches the
  race-prone range path), while `B-computed`'s reaches the range search's
  candidate-group selection (which *is* subject to the known
  completion-order race) — two different code paths drawing from
  different row subsets, so zero overlap is expected, not surprising.
  `"a"`'s case has no such structural asymmetry (both variants show
  `truncated: true` and identical search-phase byte counts, so both
  reach the same range-path code); there, `control`'s 3 runs simply
  happened to land on the same signature by chance while `B-computed`'s 3
  runs split two ways — a small-sample artifact of the same pre-existing
  race, not a new mechanism.
- **1 "stable, CHANGED"** — Overture `"gdansk"`: both `control` and
  `B-computed` return a mix of two distinct `featureId`s with duplicate
  alt-name rows in the top-N (`control`: 1×`54b47840…` + 3×`521ae2e4…`;
  `B-computed`: 3× + 3×, six rows instead of four). The **set of distinct
  places** is identical (`{54b47840…, 521ae2e4…}`) in both; what changed
  is how many of each place's alt-name rows cleared the relevance bar and
  the resulting list length. Not a lost place — a shift in alt-name-row
  multiplicity, worth a UI that dedupes by `featureId` rather than by row.

26 + 17 + 7 + 2 + 1 = 53, accounting for every measured query.

### Verdict

`B-computed`'s richer bounds (level + population + bbox, from
`computed_statistics`) do not fix the truncation-induced ranking problem
they were built for: **0/7 recall@5 on the dedicated truncation
corpus**, because per-row-group aggregate bounds are saturated exactly on
the short, high-fan-out prefixes where truncation bites hardest — nearly
every candidate group already contains *some* low-level, high-population
row once a query is a single letter or digit, so the fill-order tiebreaks
collapse to name order, the same thing the client did before Task 11
existed. `B-computed` also costs two small, real regressions relative to
`control` — one lost exact match at a result-list boundary (2/~90), and
one request-count outlier (`"s"`, 3 → 12 req) traced to `control`
answering entirely from the prominent-index fast wave while `B-computed`
reaches the range search's candidate-group selection, a structural
path difference rather than a cost difference within the same path —
against no compensating correctness win. Two of this task's four headline
gates could not be run as specified: `B-footer-only` does not exist as a
measurement distinct from `control` on any of the three catalogs
(Overture's footer already has level stats unconditionally; St.
Louis/Bexar's footers have none either way), and "byte-identical for
non-truncated queries" conflates Candidate A's already-measured
sidecar-size saving with Candidate B's reordering, because the public API
offers no way to have computed statistics without also swapping footer
reads for sidecar reads. The identity gate mostly holds (26/53
stable-matched, 17/53 matched a known race variant, 0 lost rows), with
two narrow, explainable exceptions: `"gdansk"`'s alt-name-row multiplicity,
and a 2-query new-instability pair (`"a"`, `"s"`) tied to the same
fast-wave/range-path split as the request-count outlier above.
**Candidate B, as measured, does not earn its complexity
on this corpus**: it changes read order and, on these queries, modestly
increases cost without improving the recall it targets.

## Task 14: the prominent-subset baseline

St. Louis and Bexar both run the fuzzy Jaro-Winkler fallback (`fuzzy.js`) in
range mode, and that fallback **never range-reads** — it only scans a
manifest's `prominent_index`, when one exists. Neither catalog declares one
today, which is the known, undisclosed reason the Baseline table above shows
`stlouis typo 11/23` and `bexar typo 9/25`: every non-address typo on either
catalog was always going to miss, not because the fallback is weak but
because it had nothing to scan. This task builds that missing asset and
re-measures, as the baseline Candidate C (a gazetteer vocabulary sidecar,
Tasks 15–16) will be compared against.

### Building the subsets

`build.mjs --prominent [stlouis] [bexar]` decodes the **whole** live
gazetteer-index parquet with hyparquet (every column, not just
`CONTRACT_COLUMNS` — `loadFullIndex` decodes whatever it is handed, so "same
schema" means the real schema), keeps only the non-address levels (`class:
'address'` is level 3 on both catalogs, confirmed against a live row sample
and against the level histogram this script prints), and re-encodes the kept
rows with `hyparquet-writer`'s `parquetWriteBuffer`, using the **exact same
schema array** the source footer reported — no pruning, because every column
is kept. Filtering preserves the source's ascending byte-wise `name_norm`
sort with no re-sort needed. Verified round-trip-faithful on a live sample
before this was wired in: the struct `bbox` column decodes to a plain object
and re-encodes unchanged, and a read-back of a small written file was
byte-for-byte `JSON.stringify`-identical to the filtered source rows minus
order. zstd is unavailable in hyparquet-writer (the same constraint
`@cngeo/extract-core`'s own geoparquet writer documents); `parquetWriteBuffer`
used its SNAPPY default as-is — fine for a local baseline, noted rather than
hidden.

```
$ node experiments/e15-gazetteer-sidecars/build.mjs --prominent
stlouis prominent: 786159 total rows -> 20377 kept (levels 0,1,2), 1572804 bytes, 2 row group(s)
bexar   prominent: 997118 total rows -> 30875 kept (levels 1,2),  1343044 bytes, 2 row group(s)
```

| catalog | total rows | kept rows | kept % | prominent bytes | prominent MiB |
|---|---|---|---|---|---|
| `stlouis` (levels 0–2) | 786,159 | 20,377 | 2.6% | 1,572,804 | 1.50 |
| `bexar` (levels 1–2) | 997,118 | 30,875 | 3.1% | 1,343,044 | 1.28 |
| `overture` (live, for reference) | ~5,604,021 | 167,842 | 3.0% | 13,556,855 | 12.93 |

Each amended collection (`out/<catalog>.prominent.collection.json`) is built
straight from the **live** collection document — not from candidate A's or
B's already-amended copy — so this baseline isolates the prominent-index
effect on its own: no planning sidecar, no computed statistics, nothing else
changed. The new asset declares `roles: ["gazetteer-index","prominent"]`,
which is the exact binding `normalizeStacGazetteerCollection` (index-loader.js)
reads into `manifest.prominent_index`; the main index asset's `href` is made
absolute against the live parquet, same treatment as every other variant this
script builds. Overture needed nothing built — `cn-gazetteer-overture`
already ships a live 12.9 MB `prominent_index`, fetched directly to confirm
it is unaffected by this task.

### Resolution rate: non-address typos

Measured against `out/<catalog>.prominent.collection.json` (St. Louis,
Bexar) and the live Overture manifest, same `typo` corpus, same
`--runs 3`, cold (no `--warm`), same scoring as the Baseline table.

| catalog | non-address typos | before (control-d) | after (prominent baseline) |
|---|---|---|---|
| `stlouis` | 16 | 8/16 (50.0%) | **15/16 (93.8%)** |
| `bexar` | 18 | 6/18 (33.3%) | **10/18 (55.6%)** |
| `overture` | 26 (whole corpus; no address rows) | 19/26 (73.1%) | 18/26 (69.2%) |

These are as-measured-in-Task-14 figures, kept as they were published.
Task 14b's fix moves St. Louis and Bexar by one query each, in opposite
directions (16/16 and 9/18) — see "Fixed in Task 14b" below for which
queries and why. Overture is untouched by that fix (no address rows, so
the branch it changed is unreachable there).

Non-address is "every typo corpus entry whose expected answer is not itself a
street address" (`, MO #####` / `, TX` in the expected string) — the class of
query the fuzzy fallback can actually answer once it has rows to scan.
St. Louis goes from half to 15/16; Bexar, with a smaller and noisier
prominent slice relative to its corpus, goes from a third to over half.
Overture's number is unchanged within the same run-to-run variance
`control-d` already disclosed for this scenario (`identityVaried: 2` there,
`4` here) — expected, since nothing about Overture's setup changed; it is
reported for completeness, not as a finding.

Examples that flipped miss → hit on St. Louis: `forst park`, `foerst park`
→ Forest Park; `oilve st` → Olive St; `gravios ave` → Gravois Ave; `hamptno
ave` → Hampton Ave; `markte st` → Market St; `s grnad blvd` → S Grand Blvd —
every one tagged `rank.matchClass: "fuzzy"` in the raw output, confirming the
fallback (not some other code path) is what now answers them.

### The address-ladder rows never needed a prominent index, and a cold
### measurement of one makes them look broken

The typo corpora also carry literal street-address queries (house number +
street), which St. Louis and Bexar answer through the **separate** retry
ladder (`_addressLadder`, Recipe 1b), never through `_prominentFull`. A first
pass at the cold (no `--warm`) numbers looked like a regression: address-only
hits collapsed from 3/7 to **0/7 on both catalogs**, simultaneously, the
moment either catalog got a prominent index. That is too clean to be the
address matching itself breaking — and it isn't:

- `_doLoad` starts the main range index's footer open and the prominent
  index's full fetch **in parallel**, but only `prominent_index` is
  `await`ed before `load()` resolves (`geocoder.js`, the two-wave branch) —
  the main index keeps opening in the background, and `_mainReady`/`_range`
  flip once its footer read (a live-network round trip against the real
  35.7 MB / 26.5 MB file) lands, which measured **1–2+ seconds** against
  `localhost:8315`'s otherwise-instant local documents.
- `_addressLadder`'s probes go through `_searchRowsPlain`, which checks
  `this._range` and falls back to `this._prominentFull` when it is not yet
  set (`geocoder.js:1005-1022`) — a fallback written for the *generic*
  two-wave prefix/fuzzy path, where scanning the prominent rows early is the
  intended behaviour. For an address query the prominent subset has **no**
  address rows at all (level 3 is deliberately excluded), so every ladder
  rung returns empty during that window.
- `measure.mjs`'s cold path (`measureQuery`) opens a fresh `Geocoder` and
  calls `search()` immediately — always inside that window, because the
  small local prominent file finishes loading before the live 26–36 MB main
  index's footer does. The client schedules a background second wave
  (`_scheduleSecondWave`) that would correct this moments later via a
  `'results'` event tagged `wave: 'final'`, but `measureQuery` only reads the
  first-settled `search()` promise and has never listened for that event (no
  scenario exercised this interaction before — Overture has no address rows,
  and St. Louis/Bexar never had a `prominent_index` until this task).

Confirmed by re-running the same corpus `--warm` (one `Geocoder` reused
across all 23/25 queries in a run, so only the *first* query per run pays
the cold-open race):

| catalog | address typos | cold (prominent baseline) | warm (prominent baseline) | control-d (no prominent, cold) |
|---|---|---|---|---|
| `stlouis` | 7 | 0/7 | **3/7** | 3/7 |
| `bexar` | 7 | 0/7 | **3/7** | 3/7 |

Warm matches `control-d` exactly on both catalogs: address-ladder resolution
is **unchanged** by adding a prominent index once the race is avoided. The
non-address numbers are identical cold vs. warm too (15/16 and 10/18 either
way), so the only thing sensitive to this race is the address ladder. This is
a real, reproducible gap in `_searchRowsPlain`'s two-wave fallback (it has no
business answering an address-ladder probe from prominent-only rows, race or
not) and in `measure.mjs`'s cold-query harness (it never drains the async
second wave).

#### Fixed in Task 14b, and re-measured

**The `0/7` figures above measure the bug, not the address matching.** Task
14b fixed it in `geocoder-core`: `_searchRowsPlain` — which only the address
ladder calls — no longer falls back to `_prominentFull` at all, and
`_runSearch` waits for `_mainReadyPromise` and re-runs the query against the
real index when the prominent rows cannot answer it. Re-run cold, same
corpus, same `--runs 3`, same amended collections, nothing else changed
(`out/prominent-baseline-<catalog>-14b.jsonl`):

| catalog | address typos | cold (before 14b) | cold (after 14b) | warm | control-d (no prominent, cold) |
|---|---|---|---|---|---|
| `stlouis` | 7 | 0/7 | **3/7** | 3/7 | 3/7 |
| `bexar` | 7 | 0/7 | **3/7** | 3/7 | 3/7 |

Cold now equals warm equals `control-d` on both catalogs, which is the claim
this section always made and could not previously demonstrate cold.

The non-address halves move by one query each, in opposite directions, and
the whole-corpus cold typo totals are **19/23** (stlouis, from 15/23) and
**12/25** (bexar, from 10/25):

| catalog | non-address typos | cold before 14b | cold after 14b | warm | control-d |
|---|---|---|---|---|---|
| `stlouis` | 16 | 15/16 | **16/16** | 15/16 | 8/16 |
| `bexar` | 18 | 10/18 | **9/18** | 10/18 | 6/18 |

`stlouis` gains `lindel blvd` → Lindell Blvd; `bexar` loses `blanc rd`, whose
expected answer is the address row `Blanco Rd, San Antonio` and which now
resolves to the street row `Blanco Road` from the prominent rows instead.
Both are the same mechanism, described under "what waiting costs" below.

#### What waiting costs, and the regression the first attempt shipped

Waiting for the main index is correct and **expensive**: it is a live-network
footer open against a 26–36 MB file, 1–2 s, paid once per `Geocoder` but by
whichever query is unlucky enough to be the one waiting. The first attempt at
this fix gated the wait on "the prefix search found nothing" alone, which put
**every** cold first-wave miss on that path — including the typo'd place
names the prominent index exists to answer. Measured, non-address typo rows
only (`out/prominent-baseline-<catalog>-fixed.jsonl`, kept for the record):

| catalog | non-address cold median, before 14b | first attempt | final |
|---|---|---|---|
| `stlouis` | 24 ms (3 req) | **2893 ms (7 req)** | 54 ms (3 req) |
| `bexar` | 51 ms (3 req) | **4123 ms (9 req)** | 88 ms (3 req) |

About 100× the latency for the same hit rate — the fast prominent wave,
destroyed by a fix aimed at something else. On `stlouis` it made the cold
typo median (2522 ms) *slower than `control-d`, which has no prominent index
at all* (1789 ms). The final version gives the fast wave its full turn first
— the prefix search, then the Jaro-Winkler fallback over the prominent rows —
and only a query the prominent subset cannot answer **at all** pays the wait.

One exception, and it is where the two non-address queries above move: **a
query that opens with a house number never lets the fuzzy scan pre-empt the
wait** (`parseAddressQuery`, the same parse the interpolation rung runs).
A leading number is the one unambiguous thing a person types when they mean
an address; without the exception, `1 Memorial Dr` cold is answered by the
prominent street row `S Memorial Dr` at fuzzy similarity rather than by the
ladder's `1 S Memorial Dr, St. Louis, MO 63102`. Street **suffixes** are
deliberately not part of the test, though `looksLikeAddress` offers them: on
an address gazetteer a typo'd street *name* carries a suffix too (`oilve st`,
`gravios ave`), so gating on suffixes puts the whole non-address corpus back
on the slow path.

So the gate admits false negatives by design — a numberless address query
(`blanc rd`) is treated as a place name — and each one costs the **awaited
promise** the ladder's better answer. What it does not cost is the two-wave
contract: a false negative degrades to exactly the pre-14b behaviour, a fast
first wave corrected by the second `'results'` event once the main index
lands, and what it returns meanwhile is a real row of the catalog, not a
prominent-derived address. A false negative the prominent rows cannot answer
at all still waits, because the wait sits below the fuzzy attempt rather than
instead of it. The trade was taken in that direction because a 100× latency
regression is felt on every keystroke and a numberless street query's
second-wave correction is not felt at all — but it **is** a trade, and
`bexar`'s 10/18 → 9/18 is what it cost here.

The cold address path pays the wait, as designed, and the figures say the
wait is not what makes it slow: `stlouis` address typos run 3198 ms cold
against 2799 ms **warm** and 1762 ms on `control-d`; `bexar` 9366 ms cold
against 15216 ms warm and 15895 ms on `control-d`. An address query is
expensive on these catalogs whether or not anything waited.

#### Still open: the harness never drains the second wave

Task 14b deliberately did not change `measure.mjs`, so the other half of the
original finding stands: its cold path reads the first-settled `search()`
promise and never listens for the `'results'` event, so a query the prominent
subset answers is recorded as the prominent wave alone. `100 N Broadway` in
the `address` scenario shows it — it prefix-matches the POI row `100 N.
Broadway (Larson Tower Garage)`, which the subset carries, so the first wave
is non-empty, the ladder never runs, and the harness records 1 row where a
client listening for `'results'` gets both a moment later (`stlouis/address`
10/11 against `control-d`'s 11/11; `bexar/address` 8/8 either way). That is
the two-wave contract working and the harness not implementing it. Every
"cold" figure in this document is a first-wave figure for the same reason.

### Eager bytes held, and what it costs a cold load

The prominent file is fetched **whole, every `load()`**, same as Overture's
already-documented 6.2–6.6 MiB/query eager cost. Cold `typo` scenario,
medians of 3 runs:

| catalog | requests (before → after) | bytes (before → after) | depth (before → after) |
|---|---|---|---|
| `stlouis` | 6 → **3** | 996 KiB → **1709 KiB** (+71.6%) | 6 → **2** |
| `bexar` | 8 → **5** | 901 KiB → **1722 KiB** (+91.2%) | 8 → **4** |

Fewer, shallower requests (most non-address queries now answer straight from
the in-memory prominent rows, no range read at all) at the cost of more bytes
per cold load (the whole 1.3–1.6 MB prominent file, whether or not a given
query needed it) — the identical trade-off Overture already makes at a larger
scale.

**These are Task 14b's final figures.** They are close to what Task 14's first
pass reported (`6 → 3` / `+71.6%` / depth `6 → 2` and `8 → 3` / `+69.3%` /
depth `8 → 2`) but they are not the same measurement: `stlouis` is
unchanged because its address typos were already a minority of the median,
while `bexar` moves from 3 requests and depth 2 to 5 and depth 4 — the range
reads its cold address queries skipped when they gave up inside the load
window. The first attempt's corrected figures, in between, were `7 req / 2533
KiB / depth 6` and `9 req / 2213 KiB / depth 8`: that is what it costs when
every cold miss waits.

### Verdict (baseline, not a gated candidate)

This task establishes a measurement floor, not a pass/fail candidate: St.
Louis and Bexar's non-address typo resolution roughly doubles (50%→94%,
33%→56% as Task 14 measured it; 50%→100% and 33%→50% after Task 14b's
one-query corrections) once the fuzzy fallback has a prominent subset to
scan, at the cost of
~0.7–0.8 MB more per cold load for roughly half the requests at a third to
half the depth —
and the address-ladder path this task's corpus also exercises is now
measurable cold, at 3/7 on both catalogs, matching warm and `control-d`,
since Task 14b stopped its probes being answered from the prominent subset.
Candidate C (Tasks 15–16) is compared against these numbers, not against
`control-d`'s 0%-resolution floor — and against the cold *latency* regime
they were taken in (tens of ms for a non-address typo, seconds for an
address query), which Task 14b's review round showed is easy to destroy
without changing a single hit count.

## Task 16: measuring Candidate C1 (the vocabulary sidecar) against the prominent baseline

Task 15 built `_fuzzyViaVocabulary` and the `cng-gazvocab/1.0` sidecar; this
task measures it against the same typo corpus, the same live catalogs, and
the same two comparators (`control-d`, no fallback at all; the Task 14b
prominent-subset baseline) the brief requires, then decides whether a second
candidate (C2, deletion-hash buckets) is worth building at all.

### Step 1: vocabulary sizes (already built in Task 15; verified unchanged)

`out/{stlouis,bexar,overture}.gazvocab.json` already existed from Task 15's
`build.mjs --vocabulary` run. Re-checked on disk rather than rebuilt — the
brief says regenerate only if missing:

| catalog | raw bytes | MiB | budget (~2 MiB) |
|---|---|---|---|
| `stlouis` | 175,699 | 0.17 | pass, 10× under |
| `bexar` | 246,569 | 0.24 | pass, 8× under |
| `overture` | 63,077,055 | 60.15 | **fail, 30× over** |

Unchanged from Task 15's report. The cause is structural (every level of a
multilingual global gazetteer, 2.6M distinct first tokens), not a tuning
problem — scoping C1 to address/local catalogs, not global ones, is the
shape of the answer Step 3 below confirms.

### Step 2: typo resolution, cold, against `out/<catalog>.vocab.collection.json`

Served locally by `serve.mjs 8315` (real Range support). Command, same shape
as Task 14b's:

```
node experiments/e15-gazetteer-sidecars/measure.mjs --catalog <c> --scenario typo \
  --url http://localhost:8315/<c>.vocab.collection.json --runs 3 \
  --label candidate-c --out out/candidate-c-<c>.jsonl
```

`control-d.jsonl` (Task 6, live catalog, no sidecar of any kind) is reused
unchanged as the control column — nothing about the live catalogs changed
since it was recorded, so a fresh control run would reproduce the same
numbers. `out/prominent-baseline-<c>-14b.jsonl` is Task 14b's final column.
New files only: `out/candidate-c-{stlouis,bexar,overture}.jsonl`,
`out/candidate-c-{stlouis,bexar}-address.jsonl`. No protected file touched.

Split by whether the expected answer is itself a street address (same rule
Task 14 used: `, MO #####` / `, TX` in `expect`):

| catalog | non-address typos | control-d | prominent (14b final) | **C1** | address typos | control-d | prominent | **C1** |
|---|---|---|---|---|---|---|---|---|
| `stlouis` | 16 | 8/16 (50.0%) | **16/16 (100%)** | 14/16 (87.5%) | 7 | 3/7 | 3/7 | 3/7 |
| `bexar` | 18 | 6/18 (33.3%) | 9/18 (50.0%) | **14/18 (77.8%)** | 7 | 3/7 | 3/7 | 3/7 |

Whole-corpus cold typo: `stlouis` control 11/23, prominent 19/23, **C1
17/23**; `bexar` control 9/25, prominent 12/25, **C1 17/25**.

**The split result the brief anticipated, realized exactly: it differs by
catalog.** On `bexar`, C1 beats the prominent baseline outright (14/18
against 9/18) — the prominent subset's resident Jaro-Winkler scan misses
typo'd street names (`culbera rd` → Culebra Rd, `bandrea rd` → Bandera Rd,
`austn hwy` → Austin Hwy, `broadwya` → Broadway, `nacogdohces rd` →
Nacogdoches Rd) that C1's vocabulary-rewrite ladder answers correctly,
because the vocabulary scores similarity against the single mistyped TOKEN
rather than the whole resident row. On `stlouis` it is the other way:
prominent is already perfect on this corpus (16/16) and C1 gives two of
those back. The address-typo half is **identical across all three columns on
both catalogs** — expected, since neither fallback touches the address
ladder (`_addressLadder` never reaches `_fuzzyFallback` at all).

Per-query detail (`control:hit/requests  prominent:hit/requests  C1:hit/requests`),
the two stlouis queries C1 loses that prominent wins:

```
'lindel blvd'   control:False/6  prominent:True/3   C1:False/6
's grnad blvd'  control:False/4  prominent:True/3   C1:False/4
```

`s grnad blvd` needs a correction in the SECOND token (`grnad` → `grand`);
C1 only ever fuzzes the first token (Task 15's decision #5, "`forest prak`
stays unanswered" — the same limitation, a different example). `lindel
blvd` is subtler and worth recording precisely: `control`'s raw answer for
this query is `['Lindel', 'Lindell Park Subdivision Historic District',
'LINDELL 66', 'Lindell Bank']` with an **exact** match on `'Lindel'` — a
genuine, distinct place in the catalog. A non-empty prefix result
(`rank.matchClass` carries `'exact'`/`'prefix'`, never `'fuzzy'`) is never
reordered or augmented (AGENTS.md's documented rule, also governing the
resident fuzzy fallback), so `_fuzzyFallback` — and therefore
`_fuzzyViaVocabulary` — never runs for this query at all, on control or on
C1, which read the real range index directly. The prominent baseline's
RESIDENT search over its own in-memory rows apparently does not surface
that same `'Lindel'` row for this query (empty first wave there, so its
fuzzy scan runs and lands on `'Lindell Blvd'`) even though the row's level
is within prominent's scope — a discrepancy between the resident prefix
search and the real range prefix search that is outside this task's scope
to chase further, flagged rather than fixed, per the brief's "report what
you measure, attribute honestly" instruction. The practical consequence:
**C1 cannot out-perform a correction mechanism that never even starts.**

The one query where bexar's prominent baseline answers WRONG and C1
answers right is the inverse of Task 14b's own `blanc rd` finding:
`'blanc rd'` — `control:True/9  prominent:False/3  C1:True/9`. Prominent's
resident scan substitutes the street row `Blanco Road` (documented in Task
14b as the gate's accepted false-negative trade); C1 never substitutes
anything — it rewrites the query's first token and re-runs the REAL range
search, which finds the correct row.

One bexar query neither beats: `'san antoino isd'` —
`control:False/8  prominent:True/3  C1:False/9`. The typo is in the
**second** token (`antoino` → `antonio`); C1's first-token-only rule cannot
reach it, and happens to lose to prominent here for the same reason
`lindel blvd` did going the other way on stlouis: different correction
mechanisms, different blind spots, same documented limitation (decision 5).

### Eager-vs-lazy bytes, and what "added rounds" means for each mechanism

The brief's product is "resolution rate × bytes held in memory × added
search rounds." The two candidates spend on completely different axes:

| | bytes held | when paid | added network rounds at query time |
|---|---|---|---|
| **prominent** | 1.50 MiB (stlouis) / 1.28 MiB (bexar) | every `load()`, unconditionally | **zero** — answered from resident memory |
| **C1** | 0.17 MiB (stlouis) / 0.24 MiB (bexar) | once per session, lazily, **only if a typo ever needs fuzzy correction** | **+1 request/+1 depth** over the antecedent failed prefix search, when the vocabulary fallback actually fires (≤ 1 vocab fetch + 1 rewritten range read; Task 15's `VOCABULARY_MAX_CANDIDATES` caps the worst case at 3 rewrites) |

C1's bytes figure in this table is the SESSION cost — one fetch, reused for
every subsequent typo in that `Geocoder` instance — not the cold, one-query-
one-Geocoder harness cost below, which re-pays it on every triggering query
because each cold query opens a fresh instance. That harness artifact is
visible directly: `'hamptno ave'` costs 7 requests under C1 against
`control`'s 6 (a failed attempt), and every other corrected stlouis query
shows the same +1; on `bexar`, correction costs typically +1 to +2 over the
antecedent failure (`'culbera rd'` control 8 req / C1 9 req — prominent
misses this one too, at a flat 9 req, not the win its request count might
suggest at a glance; `'bandrea rd'` control 9 / C1 10).

Whole-corpus cold medians (requests / bytes / depth), same as the earlier
"Eager bytes held" table's shape:

| catalog | control-d | prominent (14b) | **C1** |
|---|---|---|---|
| `stlouis` typo | 6 req / 996 KiB / depth 6 | 3 req / 1709 KiB / depth 2 | **6 req / 997 KiB / depth 6** |
| `bexar` typo | 8 req / 901 KiB / depth 8 | 5 req / 1722 KiB / depth 4 | **9 req / 1142 KiB / depth 9** |

C1's whole-corpus median is statistically indistinguishable from `control-d`
on `stlouis` (the median query is an address query neither fallback
touches) and slightly WORSE than control on `bexar` (the median there falls
on a query C1's ladder runs on). **Prominent is cheaper in requests and
depth on every measured median here** — its resident scan genuinely avoids
network reads that a miss would otherwise cost, where C1's vocabulary
rewrite only ever ADDS a round to a search that already failed. C1's
advantage is not per-query latency; it is the session-amortized byte cost
and the complete absence of a new failure surface (next paragraph).

### C1 introduces no new race, unlike the eager prominent preload

Task 14/14b's headline finding was a real regression: prominent's EAGER,
unconditional fetch raced the main index's footer open, and the
`_addressLadder`'s probes were briefly answered from a prominent subset with
no address rows at all (0/7 cold, both catalogs, until Task 14b's fix).
**C1 cannot reproduce that failure mode by construction** — the vocabulary
is fetched lazily, only from inside `_fuzzyFallback`'s null-rows branch,
which Task 15's design decision 3 already establishes is unreachable while
a prominent index exists and is otherwise reached only after the main
range index and the address ladder have both already had their turn.
Measured directly: `address` scenario (correctly-spelled address lookups,
not typos) under C1's amended collections, cold, 3 runs:

```
node experiments/e15-gazetteer-sidecars/measure.mjs --catalog <c> --scenario address \
  --url http://localhost:8315/<c>.vocab.collection.json --runs 3 \
  --label candidate-c --out out/candidate-c-<c>-address.jsonl
```

| catalog | C1 address scenario | control-d | prominent cold (pre-14b bug) |
|---|---|---|---|
| `stlouis` | **11/11** | 11/11 | 0/7 of the address-typo subset (the bug Task 14b fixed) |
| `bexar` | **8/8** | 8/8 | 0/7 of the address-typo subset (same bug) |

No new cold-open race to fix, because there is nothing eager to race.

### Overture: the measurement the record needs, and why it is not really C1

`out/overture.vocab.collection.json` declares the vocabulary AND keeps
Overture's own live `prominent_index` (12.9 MiB, already in the live
manifest) — `build.mjs --vocabulary`'s amendment is additive, not a
replacement, for the legacy-manifest path. Per Task 15's design decision 3
("a catalog declaring both a prominent index and a vocabulary never
reaches the vocabulary path at all, even cold"), this means the measurement
below is **not actually exercising C1** — it is re-measuring Overture's
existing prominent-index behaviour, already recorded in Task 14:

```
node experiments/e15-gazetteer-sidecars/measure.mjs --catalog overture --scenario typo \
  --url http://localhost:8315/overture.vocab.collection.json --runs 3 \
  --label candidate-c --out out/candidate-c-overture.jsonl
```

Result: 18/26 hit, median 4 req / 15,747 KiB / depth 3 / 2704 ms — the exact
same 18/26 Task 14's live-manifest prominent measurement already reported
("Overture's number is unchanged... 18/26 here"), confirming by identity
that the vocabulary asset sat there unused. This is the "token measurement
for the record" the brief asked for rather than a hollow exercise: it
confirms structurally, not just by byte-count, that C1 is a non-event for
Overture as currently ordered — disqualified twice over, once by the 30×
budget overage (Step 1) and once by never being reached at all while a
prominent index exists. Building a prominent-free Overture variant to force
the vocabulary path open was not attempted — the budget failure already
settles Overture's case regardless of what such a variant would measure,
and the brief is explicit that Overture does not merit an hour of
measurement time.

### Gate verdicts, per catalog

- **`stlouis`: C1 does not ship.** Prominent already answers this catalog's
  typo corpus at 100% (16/16 non-address) with zero added query-time network
  rounds; C1 gives back two of those sixteen for a byte saving (0.17 MiB
  lazy vs 1.50 MiB eager) that does not matter here because 1.50 MiB was
  never close to a budget problem in the first place. Prominent wins on two
  of the three axes and the third (bytes) is not the binding constraint for
  this catalog.
- **`bexar`: C1 ships.** It resolves 14/18 non-address typos against
  prominent's 9/18 — a clear, repeatable win on the axis that matters most
  — at a fifth of the session-amortized bytes (0.24 MiB lazy vs 1.28 MiB
  eager), and at a per-query round cost (+1 to +2 over a failed search) that
  is the same order of magnitude as what prominent's own misses already
  cost on this catalog. The product favors C1 here even though its flat
  per-query request count never beats prominent's successful-case 3.
- **`overture`: C1 does not ship, and is not actually reachable today.**
  Disqualified by the budget (60.15 MiB, 30× over) independent of
  resolution, and masked by the existing prominent index's precedence even
  if it were not.

The brief's hypothesized shape — "C1 misses its budget on Overture but wins
on address catalogs" — is half right: it does win on ONE address catalog
(`bexar`) but loses outright on the other (`stlouis`), where prominent
already had nothing left to improve on. **The per-catalog split itself is
the finding**, exactly as the brief said it could be.

### Step 3: the C2 decision

**C2 not built: C1/prominent answered it.**

The brief's condition for building C2 (deletion-hash buckets,
`cng-gaztypo/1.0`) is narrow and explicit: only if C1 fails EVERYWHERE yet
the prominent baseline ALSO fails somewhere. That conjunction does not hold:

- `stlouis`: prominent does not fail — it is the best answer measured on
  this catalog (16/16 non-address), so the "prominent also fails somewhere"
  half of the condition is false here.
- `bexar`: C1 does not fail — it is the best answer measured on this
  catalog (14/18, well above prominent's 9/18), so the "C1 fails
  everywhere" half of the condition is false here.
- `overture`: structurally out of scope for either sidecar candidate at
  its declared size (60.15 MiB vocabulary; the existing 12.9 MiB
  prominent index is what the live catalog already ships and already
  measured as the corpus's effective floor in Task 14). Building C2 here
  would mean sizing a THIRD sidecar against the same 5.6M-row, 2.6M-token
  vocabulary that already broke C1's budget by 30×; nothing about a
  deletion-hash bucket format changes that the underlying problem is
  Overture's own scope, not the sidecar's encoding.

On every catalog measured, at least one of {prominent, C1} already gives
the best answer found. There is no catalog where a third candidate would
have something to add that this task's two comparators do not already
cover, so Task 17–21's remaining work (the brief's later tasks) should
treat C1 as catalog-scoped — a tool for an address/local gazetteer without
(or instead of) a prominent index, not a universal replacement for one, and
not a candidate worth a third sidecar format to improve on.

### Files (Task 16 additions)

```
out/candidate-c-stlouis.jsonl          C1's cold typo matrix, stlouis (gitignored)
out/candidate-c-bexar.jsonl            C1's cold typo matrix, bexar (gitignored)
out/candidate-c-overture.jsonl         C1's cold typo matrix, overture -- NOT a real C1
                                        exercise; see "Overture" above (gitignored)
out/candidate-c-stlouis-address.jsonl  C1's cold address-scenario matrix, stlouis (gitignored)
out/candidate-c-bexar-address.jsonl    C1's cold address-scenario matrix, bexar (gitignored)
```

No existing file (vocabulary, collection variant, or any `*.jsonl` Task
14/14b/15 produced) was touched or overwritten.

## Files

```
measure.mjs          the harness
build.mjs             Task 10: builds candidate A's sidecars + amended local
                      collections/manifest (out/<catalog>.pqidx.json,
                      out/<catalog>.collection.json, out/<catalog>-broken.collection.json)
RESULTS.md           this
depth.mjs            `depthOf`, the request-chain metric, on its own so it can be tested
depth.test.mjs       its offline unit tests (`npm test` runs them; 10 cases)
out/today.jsonl         515 lines: the cold matrix above (gitignored, regenerate to re-check)
out/today-warm.jsonl    the corrected warm session re-run (gitignored)
out/identity.jsonl      the identity re-measurement (gitignored)
out/control-d.jsonl     candidate D's cold matrix, Task 6 (gitignored)
out/control-d-warm.jsonl  candidate D's warm session re-run, Task 6 (gitignored)
out/compare-control.mjs   diffs control-d*.jsonl against today*.jsonl and applies
                           the set-based identity gate (gitignored; the numbers
                           it prints are transcribed into the Candidate D section)
out/candidate-a.jsonl      candidate A's cold matrix, Task 10 (gitignored)
out/candidate-a-warm.jsonl candidate A's warm session re-run, Task 10 (gitignored)
out/compare-a.mjs          diffs candidate-a*.jsonl against control-d*.jsonl, same
                           identity gate as compare-control.mjs (gitignored; the
                           numbers it prints are transcribed into the Candidate A section)
out/run-matrix-a.sh, out/run-warm-a.sh   the matrix/warm invocations Task 10 ran
                           (gitignored, same shape as Task 6's run-matrix-control.sh)
out/<catalog>.prominent.parquet      Task 14: the non-address row subset (gitignored)
out/<catalog>.prominent.collection.json  Task 14: the live collection + that
                           asset, declared roles: ["gazetteer-index","prominent"]
                           (stlouis, bexar only; gitignored)
out/prominent-baseline-<catalog>.jsonl        Task 14's cold typo matrix per catalog (gitignored)
out/prominent-baseline-<catalog>-warm.jsonl   Task 14's warm re-run, stlouis/bexar only,
                           isolating the cold-load race from the address ladder (gitignored)
out/prominent-baseline-<catalog>-14b.jsonl    Task 14b's FINAL cold re-measurement,
                           typo + address scenarios, stlouis/bexar only (gitignored).
                           Same command as the `-warm` run without `--warm`, against
                           the same .prominent.collection.json. These are the numbers
                           the Task 14b tables above report.
out/prominent-baseline-<catalog>-fixed.jsonl  Task 14b's FIRST attempt, kept as the
                           evidence for the latency regression it caused (every cold
                           first-wave miss waited for the main index) (gitignored)
out/prominent-baseline-<catalog>-fastwave.jsonl  the intermediate run with the wait
                           reordered but no house-number gate (gitignored)
```

## Task 18: conformance checks for the new declarations

`tools/gazetteer-conformance.mjs` checked the manifest contract (required/
recommended columns, declared counts vs. the footer, the `name_norm` sort
guarantee, the normalization round-trip) but knew nothing about the three
declarations this branch adds: the planning sidecar (Candidate A, shipped
as an optional accelerator with a safe footer fallback), its `pqidx 1.1`
`computed_statistics`/data-derived geometry bbox (Candidate B-computed), and
the vocabulary sidecar (Candidate C1, shipped scoped to stlouis/bexar). A
publisher declaring any of these had no tool to check their own sidecar
against their own data before publishing it. This task adds that.

### What was added

Three new checks, run only when the corresponding declaration is present
(absence is `WARN`, never `FAIL` — every one of these is optional):

1. **Planning sidecar (`cng-pqidx/1.0`).** Discovered the same way the real
   `Geocoder` discovers it — `index.planning_index` for a legacy manifest,
   or a STAC asset with `roles` including `"index"` bound by `cng:indexes`
   to the gazetteer-index asset's own key and declaring
   `cng:index_spec: "cng-pqidx/1.0"` (mirrors index-loader.js's
   `resolvePlanningIndex`, including "keep looking past an invalid
   candidate"). Once found: it parses (`parseParquetIndex`); `file.byte_length`
   matches the real parquet; it covers every `CONTRACT_COLUMNS` entry the
   file actually has (`indexCovers`); `name_norm` carries min/max statistics
   to binary-search; and a full round-trip against the real footer — reusing
   `make-parquet-index.mjs`'s own `verifyRoundTrip` (now exported, with its
   `main()` guarded behind an entry-point check so importing the file no
   longer runs its CLI) rather than a second, possibly-diverging
   reimplementation of that comparison.
2. **Computed statistics (`pqidx 1.1`, §6.9).** When the sidecar carries
   `computed_statistics` and/or a data-derived geometry bbox
   (`geometry.derived: "data"`), re-derives them from the real column data
   and compares — the one part of the document `verifyRoundTrip` cannot
   check, since there is no footer statistic to compare against. Bounded to
   a sample of ≤ 10 row groups (evenly spaced, via the same
   `pickSampleIndices` the sort-guarantee check already used), not a full
   re-read: a conformance tool spot-checks a publisher's claim, it does not
   re-read their whole catalog. `make-parquet-index.mjs`'s
   `computeDataDerivedStats` gained an optional `groupIndices` parameter and
   `verifyComputedStatistics` an optional `sampleGroups` option to make this
   possible without duplicating the comparison logic; omitted (what
   `generate()`/`check()` still pass), both default to every row group,
   identical to their pre-task-18 behavior — confirmed by re-running
   `packages/extract-core/test/make-parquet-index-cli.test.js` unchanged
   (10/10 pass).
3. **Vocabulary sidecar (`cng-gazvocab/1.0`).** Discovered via
   `vocabulary.url` (legacy) or an asset with role `"gazetteer-vocabulary"`
   (STAC). Checks: the spec string; `source.byte_length` against the real
   parquet's actual byte length (not just the manifest's declared size —
   the strongest available ground truth that the vocabulary describes THIS
   build of the index); that tokens are present and sorted ascending
   byte-wise (`Buffer.compare` on the UTF-8 encoding, the same guarantee
   `name_norm` itself carries — never JS default string order, per the
   UTF-16/UTF-8 astral-plane hazard); and, sampled to ≤ 50 tokens, that each
   one really does prefix a row's `name_norm` somewhere in the first row
   group of its declared `[firstGroup, lastGroup]` span (reading only that
   one group, cached across tokens whose spans share it — most spans are a
   single group, and `firstGroup` is, by construction, where the generator
   first saw the token, so it is always sufficient). A malformed entry
   (not `[string, number, number]`) or an out-of-range span is reported as
   its own `FAIL`, distinct from "didn't match."

Both sidecar checks open the gazetteer-index parquet only once — the same
`file`/`metadata` already fetched for the existing sort/normalization
checks — so the new checks cost one extra request for the sidecar JSON
itself, plus up to 10 (computed stats) + up to 50-deduplicated-by-group
(vocabulary) row-group reads, never a second footer fetch.

### Verification of the new checks themselves

Before trusting these against real catalogs, each check was run against a
hand-doctored negative fixture (scratch-only, never written under the
protected `out/`): a copy of `overture.pqidx.json` with one `name_norm`
`min_value` corrupted correctly produced `FAIL` on the round-trip check with
the exact mismatching values named; a copy of `stlouis.gazvocab.json` with
token 0 renamed to a nonsense string correctly produced **two** `FAIL`s — one
for breaking the sidecar's own sort order, one for no longer prefixing any
row in its span. Both fixtures and their throwaway HTTP server were deleted
after confirming the failure paths; nothing under `out/` was touched.

### Step 2: run against the local amended collections

Served by `experiments/e15-gazetteer-sidecars/serve.mjs 8315` (real Range
support — `python3 -m http.server` would silently break every range read).
Ran against all eight local collections the new checks apply to: the three
catalogs' Candidate A (planning sidecar) collections, their Candidate
B-computed (`pqidx 1.1`) collections, and the two Candidate C1 (vocabulary)
collections that ship scoped (stlouis, bexar — Overture's vocabulary is
disqualified per Task 16 and was never wired into a `.vocab.collection.json`
check here for that reason, though the file exists in `out/` for the
measurement harness). No `out/` file was created or modified; these runs
only read.

| collection | new PASS | new WARN | new FAIL | total summary |
|---|---|---|---|---|
| `stlouis.collection.json` | planning sidecar parses, byte_length, coverage, name_norm stats, round-trip (5) | computed stats, vocabulary (2) | — | 11 passed, 4 warned, 1 failed |
| `bexar.collection.json` | same 5 | same 2 | — | 11 passed, 4 warned, 1 failed |
| `overture.collection.json` | same 5 | same 2 | — | 12 passed, 3 warned, 0 failed |
| `stlouis.bcomputed.collection.json` | planning sidecar (5) + computed stats (1) | vocabulary (1) | — | 12 passed, 3 warned, 1 failed |
| `bexar.bcomputed.collection.json` | same 6 | same 1 | — | 12 passed, 3 warned, 1 failed |
| `overture.bcomputed.collection.json` | same 6 | same 1 | — | 13 passed, 2 warned, 0 failed |
| `stlouis.vocab.collection.json` | vocabulary byte_length, sort, 50/50 tokens matched (3) | planning sidecar (1) | — | 9 passed, 3 warned, 1 failed |
| `bexar.vocab.collection.json` | same 3 | same 1 | — | 9 passed, 3 warned, 1 failed |

Every new check passed cleanly against every declaration that exists today.
`computed_statistics`/data-derived `bbox` matched on all 10 sampled row
groups on every `.bcomputed.collection.json`, and the geometry bbox check
correctly named `level`/`population` (Overture only)/`bbox` as the columns
it re-derived. Both vocabulary collections matched all 50 sampled tokens
against their declared spans with no malformed entries and no out-of-range
spans.

The one `FAIL` on every `stlouis`/`bexar` variant is the **pre-existing**
normalization round-trip mismatch the conformance tool already reported
before this task (`"100.3 The Beat"` → stored `"100 3 the beat"`, computed
`"1003 the beat"`; similarly `"0.227 Acres..."` and `"Pre/k For Sa..."` on
Bexar) — a live-data quirk in how a decimal point/slash folds, unrelated to
any of the three sidecar declarations and unchanged by this task. Noted for
completeness, not something this task's brief asked to fix.

Negative paths were also exercised against the catalogs' own `-broken.json`
fixtures (Task 10/15's 404 demonstrations): `stlouis-broken.collection.json`
correctly reports `FAIL` ("could not fetch … HTTP 404") for the planning
sidecar rather than silently treating a 404 as absence, and likewise
`stlouis.vocab-broken.collection.json` for the vocabulary sidecar — matching
the real `Geocoder`'s own distinction between "not declared" (silent) and
"declared but broken" (a `PLANNING_INDEX_FAILED`/`VOCABULARY_FAILED`
warning at runtime; a loud `FAIL` here, since a conformance tool's whole job
is to catch exactly this before it ships).

### Files

```
tools/gazetteer-conformance.mjs   three new sections (planning sidecar, computed
                                   statistics, vocabulary sidecar), ~280 lines added
tools/make-parquet-index.mjs      verifyRoundTrip/verifyComputedStatistics exported;
                                   computeDataDerivedStats/verifyComputedStatistics
                                   gained an optional group-sampling parameter
                                   (default: every group, unchanged behavior);
                                   main() now guarded so the file is import-safe
```
