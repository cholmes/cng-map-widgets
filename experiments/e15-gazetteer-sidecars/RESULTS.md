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

## Files

```
measure.mjs          the harness
RESULTS.md           this
depth.mjs            `depthOf`, the request-chain metric, on its own so it can be tested
depth.test.mjs       its offline unit tests (`npm test` runs them; 10 cases)
out/today.jsonl      515 lines: the cold matrix above (gitignored, regenerate to re-check)
out/today-warm.jsonl the corrected warm session re-run (gitignored)
out/identity.jsonl   the identity re-measurement (gitignored)
```
