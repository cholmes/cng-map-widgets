# E15 — gazetteer sidecars

**Question:** which sidecar files, published beside a cloud-native
gazetteer's names index, measurably improve what `@cngeo/geocoder-core` can
answer and what it costs to answer it — and which are a publisher burden
that buys nothing?

This directory is the measurement rig. Task 1 built the scaffold only: the
corpora below, a Range-supporting server, and this file. **No numbers have
been measured yet.** Later tasks generate sidecars into `out/`, amend each
catalog's manifest or STAC Collection to declare them, serve both from
`serve.mjs`, and measure a client reading through them against the same
client reading the live catalog unchanged. Findings land in `RESULTS.md`
beside this file, the way
[`e14-search-cost`](../e14-search-cost/RESULTS.md) and
[`e13-render-column`](../e13-render-column/RESULTS.md) do.

Design doc:
[`docs/superpowers/specs/2026-12-31-gazetteer-sidecars-design.md`](../../docs/superpowers/specs/2026-12-31-gazetteer-sidecars-design.md).

## Method discipline (inherited from e14)

Three rules, because every one of them was a way an earlier experiment
nearly lied:

1. **Label every number `measured` or `modelled`.** A *measured* number
   comes from a wrapper around `fetch` that logs each request, its
   transferred bytes and when its body finished. A *modelled* number is what
   the client's own planner says it will cost. They are different numbers
   and e14 found them a factor of four apart.
2. **Report medians of at least three runs, and read times as proportions.**
   These catalogs live on `data.source.coop` over a home connection; e14 saw
   the same Sentinel-2 search take 9.6 s, 8.1 s and 7.3 s on one afternoon.
   Request counts and byte counts are stable; wall-clock is not.
3. **A corpus entry's expectation is a row that was verified to exist**, not
   a place somebody remembered. Everything in `corpora/` was confirmed by a
   live `Geocoder` search against the catalog it belongs to — see
   "What was verified", which also records the entries that *fail today*,
   since those are the baseline the sidecars have to beat.

A fourth, specific to this experiment: **a sidecar may never change which
rows an answer contains, only what it cost to find them or how far up the
list they came.** A measurement that reports a cheaper search and a
different answer is reporting a bug.

## How to run

```bash
# A Range-supporting static server for out/ (default port 8315). A path
# out/ does not hold falls back to this directory, so /README.md and
# /corpora/overture.json are served from the same origin.
node experiments/e15-gazetteer-sidecars/serve.mjs 8315 &

# It really does serve ranges -- python3 -m http.server does NOT:
curl -s -D- -o/dev/null -H 'Range: bytes=0-9' http://localhost:8315/README.md | head -3
#   HTTP/1.1 206 Partial Content
#   ...
#   Content-Range: bytes 0-9/<size>
```

Measurement scripts arrive with the later tasks; each takes `--url` naming
the catalog to read (live, or an amended document on this server) and reads
one of the corpora below.

## The catalogs

| key | rows | levels | what it is for |
|---|---|---|---|
| `overture` | 5,604,021 | 0–4 | the big multilingual one; 409 MB index on the range path plus a 12.9 MB eager "prominent" subset. ODbL-1.0, **share-alike**. |
| `stlouis` | 786,159 | 0–3 | addresses published as **parcel ranges**, so a house number inside a run is interpolated, not a row. 35.7 MB, range path. |
| `bexar` | 997,118 | 1–3 | addresses as **one row each** — the control against St. Louis's range encoding. 26.5 MB, range path. |
| `geoboundaries` | 52,398 | 0–2 | the full-load control: 3.9 MB, downloaded whole, so every search is in memory and no sidecar can make a read cheaper. |

The `indexUrl` of each is in its corpus file. St. Louis and Bexar are read
with `addresses: true`: both are STAC Collections and neither declares
`gazetteer:range_encoding`, so `'auto'` would leave the address path off.

## The corpora

One JSON file per catalog in `corpora/`. Shape:

```jsonc
{
  "catalog": "overture",
  "indexUrl": "https://…/index.json",
  "note": "what is peculiar about this catalog",
  // A query a user finishes typing. `expectTopIds` are feature ids that
  // must come back; omitted where the catalog publishes none.
  "prefix": [{ "q": "san francisco", "expectTopIds": ["713e9077-…"] }],
  // Overture only: a query cut short, and the row that ought to survive
  // the cut. Name-keyed, because which of six San Franciscos is right is
  // the question, not the premise.
  "truncation": [{ "q": "san", "expect": [{ "name": "San Francisco", "withinTop": 5 }],
                   "viewport": [-93.5, 37.0, -93.1, 37.4] }],
  // One character deleted or two transposed, from a name verified to exist.
  // `expect` is that real name.
  "typo": [{ "q": "san francsico", "expect": "San Francisco" }],
  // One search box, one keystroke at a time. What a session costs.
  "session": [["s", "sa", "san", "san f", "…", "san francisco"]],
  // stlouis / bexar only: an address a person types.
  "address": [{ "q": "2108 Blair Ave", "expect": "2108 Blair Ave, St. Louis, MO 63106" }]
}
```

Counts:

| | overture | stlouis | bexar | geoboundaries |
|---|---|---|---|---|
| `prefix` | 25 | 16 | 18 | 38 |
| `truncation` | 20 | — | — | — |
| `typo` | 26 | 23 | 25 | 30 |
| `session` (sequences / keystrokes) | 5 / 36 | 4 / 32 | 4 / 33 | 4 / 27 |
| `address` | — | 11 | 8 | — |

Notes on the shapes, each of which is a decision rather than an accident:

- **`truncation` is keyed by name, `prefix` by feature id.** A finished
  query has one right answer and an id pins it. A cut-short query is
  asking whether a *recognizable* place survived the cut, and Overture
  publishes San Francisco five times over (California, Guatemala, Panama,
  Colombia, Honduras, El Salvador) at three levels — so the question is
  whether a row named "San Francisco" is in the top five at all.
- **`typo` queries are one deletion or one transposition**, the two
  perturbations
  [`address-harness.verify.mjs`](../../packages/geocoder-core/test/address-harness.verify.mjs)
  generates, applied by hand to a name read back off the live index. No
  substitutions and no phonetics: those are a different experiment.
- **geoBoundaries ADM0 rows carry no `expectTopIds`.** CGAZ ADM0 has no
  `shapeID` column at all (AGENTS.md, the manifest contract), so
  `featureId` is `null` on every country row; 23 of the 38 `prefix` entries
  are scored on "something came back" instead. The 15 ADM1/ADM2 entries
  carry real ids.
- **Accents are part of the expected name.** `Montréal`, `Gdańsk`,
  `Bogotá`, `Reykjavík`, `Zürich`. The index's sort key is the
  accent-stripped `name_norm`, but what a user is shown — and what a
  corpus compares against — is the published `name`.

## What was verified

Every corpus entry was checked against its live catalog on **2026-12-31**,
with `@cngeo/geocoder-core` from this repo (Node 24.24.0, hyparquet
injected). Nothing below is hand-asserted.

What was checked, per category:

- `prefix` — the declared `expectTopIds` come back for the query. Entries
  with no ids: something comes back.
- `truncation` — the expected *name* is returned for a search of that name
  itself, i.e. the row exists. The truncated query's current rank was
  recorded too, as the baseline.
- `typo` — the `expect` name is returned for a search of itself. Same
  baseline recording for the perturbed query.
- `address` — same, for the expected address row.
- `session` — the last term of each sequence returns something.

Result: **every entry confirmed, no misses.**

| catalog | prefix | truncation targets | typo bases | address targets | session finals |
|---|---|---|---|---|---|
| `overture` | 25/25 | 20/20 | 26/26 | — | 5/5 |
| `stlouis` | 16/16 | — | 23/23 | 11/11 | 4/4 |
| `bexar` | 18/18 | — | 25/25 | 8/8 | 4/4 |
| `geoboundaries` | 38/38 (15 by id, 23 by "non-empty") | — | 30/30 | — | 4/4 |

### The baseline the sidecars have to beat

Recorded in the same pass. These are the entries the current client gets
**wrong today**, and they are why the corpora contain them:

- **Overture truncation: 11 of 20 miss.** `san` → San Francisco, `los` →
  Los Angeles, `sea` → Seattle, `bos` → Boston, `mex` → Mexico City, `tok`
  → Tokyo, `cape` → Cape Town, `mont` → Montréal, `bog` → Bogotá are all
  *absent* from the top 8; `mum` → Mumbai lands at rank 6. The nine that
  pass (`lon`, `ams`, `ber`, `par`, `kyo`, `chiang`, `por`, `nair`, `gda`,
  and `spring` at rank 3 with the Springfield-MO viewport) show the bar is
  reachable, not that it is met.
- **Overture typo: 8 of 26 miss** — `san francsico`, `pairs`, `tokoy`,
  `buenos aries`, `prto`, `hanio`, `amstedam`, `springfeld`. The fuzzy
  fallback only scans the eager prominent subset on the range path
  (AGENTS.md, recipe 1), which is exactly the limit a sidecar could lift.
- **geoBoundaries typo: 2 of 30 miss** (`canda`, `indai`) — the full-load
  path scans the whole index, so it is nearly a solved problem there, which
  is the point of keeping it as a control.
- **St. Louis typo: 11 of 23 miss. Bexar typo: 15 of 25 miss.** Both are on
  the range path with no prominent subset of their own, so there is almost
  nothing for the fuzzy fallback to scan — `fredricksburg rd`,
  `san pedor ave` and `e housotn st` all come back empty on Bexar.
- **Addresses already work, and that is the point of having them.** Every
  one of St. Louis's 11 and Bexar's 8 is found, 18 of 19 at rank 1
  (`100 N Broadway` is rank 2, behind a parking-garage POI of the same
  name). The three interpolated St. Louis cases — `2108 Blair Ave`,
  `527 N Grand Blvd`, `4344 Shaw Blvd` — resolve to the number asked for.
  So a sidecar has nothing to fix here; what it can change is the **cost**,
  which is what the later tasks measure.

**One caveat on `spring`.** The brief asks for a viewport case, and this is
it — but the viewport barely earns its keep: Springfield MO is rank 4
without it and rank 3 with it. Read that case as "a viewport did not hurt",
not as evidence the boost works.

## Files

```
README.md            this
.gitignore           out/
serve.mjs            Range-supporting static server for out/
corpora/*.json       four corpora, one per catalog
out/                 generated: sidecars, amended documents, measurements
```
