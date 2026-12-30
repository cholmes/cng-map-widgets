---
status: pending
priority: p3
issue_id: "082"
tags: [code-review, stac, iceberg, docs]
dependencies: []
---

# stac/iceberg: two review findings assessed as working-as-intended, and left as they are

## Problem Statement

Two findings from the PR #24 review were re-verified in code and NOT changed. Both are recorded here so the reasoning is on the record rather than rediscovered.

1. **`schema({ geometryColumn: 'not-a-geometry' })` falls back to `candidates[0]`** instead of refusing with "no geometry column named X".
2. **`rowGroupsRead`/`rowGroupsTotal` are reported for groups narrowed only by the BYTE BUDGET**, where AGENTS.md says `rowGroupsTotal: null` means "nothing was narrowed".

## Findings

1. The fallback is deliberate and tested: "A name the snapshot does not have falls back rather than failing: the name may come from a STAC document describing another snapshot" (`iceberg-table.test.js`). It is the same tolerance as a stale snapshot pin — a STAC document that names a column a later snapshot renamed must not turn a readable table into an error. `features()` agrees with it: it refuses with `ICEBERG_NO_GEOMETRY` only when there is no geometry column at ALL, and the message then names the requested column. Making this a refusal would be a behaviour change against a documented decision, not a bug fix.
2. With a finite budget and no statistics, `rowRangesForBbox` genuinely selects a subset of the groups — by bytes rather than by geometry — so the counts describe work that really was narrowed, and `features: a read with no bbox is bounded by the byte budget` asserts them. The AGENTS.md sentence is about BBOX narrowing and is imprecise rather than contradicted. Suppressing the counts would lose the one signal that says how much of a file a budget-bound read covered.

## Proposed Solutions

**Taken:** Neither changed.

**Alternative for 1:** Refuse when `geometryColumn` names a column the snapshot has and that is not geometry, while still falling back for a name the snapshot does not have at all. That splits the two cases honestly and is the change to make if this ever bites.

**Alternative for 2:** Reword AGENTS.md pitfall 15's "`rowGroupsTotal: null` means nothing was narrowed" to say "no row-group narrowing was possible, by bbox or by budget", which is what the code does.

## Recommended Action

Take the AGENTS.md rewording (2) with the next docs pass. Leave (1) alone unless a reader reports being silently given the wrong column.

## Acceptance Criteria

- [ ] AGENTS.md pitfall 15 reworded to cover budget-only narrowing
- [ ] A decision recorded on whether `geometryColumn` naming a non-geometry column should refuse

## Work Log

### 2026-12-30 - PR #24 review fixes

Both re-verified in code during the PR #24 review-fix pass and deliberately not changed; reasoning above.
