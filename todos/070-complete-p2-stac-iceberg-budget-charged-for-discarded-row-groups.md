---
status: complete
priority: p2
issue_id: "070"
tags: [code-review, stac, iceberg, correctness]
dependencies: []
---

# stac/iceberg: the byte budget was charged for row groups `clipRanges` then discarded

## Problem Statement

On the no-bbox path the plan was charged to the budget in full and only afterwards clipped to the remaining row limit, so a read bounded by its ROW limit reported a budget stop and a bytes-based reason for bytes it never fetched. Measured: `limit: 10` over 40 one-row groups of 1 MiB reported 32 MB planned and `budgetStopped: true` where 1 MiB was read.

## Findings

- `rowRangesForBbox` planned every affordable group; `clipRanges(narrowed.ranges, limit - features.length)` threw the surplus away after `bytesPlanned += narrowed.bytes` had already run.
- A user-visible consequence: `reason` said "N features is what 32 MB of this table holds — the rest was not read" about a read the limit had satisfied.

## Proposed Solutions

**Taken:** A `maxRows` option on `rowRangesForBbox`: with no bbox, planning stops as soon as the rows still wanted are covered, so only what is read is charged. Applies only without a bbox — with one, matching rows can be anywhere in a group.

**Alternative:** Charge after clipping, by summing the clipped ranges' groups — rejected: it needs a second pass over the groups to re-derive which ones survived, where stopping the plan early is both cheaper and what the caller actually meant.

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A limit-bound read reports `truncated: true` by rows and `budgetStopped: false`
- [x] `bytesPlanned` reflects the groups actually fetched
- [x] The existing budget tests (whole-read budget, first-group-always-allowed) still hold

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`. Test: "features: a read the ROW limit bounds is not reported as a budget stop".
