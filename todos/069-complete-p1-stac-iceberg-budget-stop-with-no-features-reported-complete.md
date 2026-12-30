---
status: complete
priority: p1
issue_id: "069"
tags: [code-review, stac, iceberg, correctness]
dependencies: []
---

# stac/iceberg: a budget-stopped read that drew nothing reported `complete: true`

## Problem Statement

`features()` folded the byte budget into `truncated` as `budgetStopped && features.length > 0`. A read that spent its whole budget on files whose rows all fell outside the view therefore came back with `truncated: false`, `complete: true` and `reason: null` — so the renderer said "Nothing in this view" about a table most of whose files it had never opened. Being empty and being finished are different facts, and this is the one bug the reader's whole `complete`/`reason` contract exists to prevent.

## Findings

- `truncated` required at least one feature before a budget stop counted.
- The `reason` ladder had no zero-feature phrasing for a budget stop, so it fell through to `null`.
- `filesRead < filesSelected` is not needed as a separate completeness input: the only ways the file loop exits early are the row limit (already in `truncated`), the budget (now fixed) and `onFeatures` returning false (`stoppedByCaller`).

## Proposed Solutions

**Taken:** `budgetStopped` alone makes the read incomplete, with a zero-feature reason: "nothing in this view in the N MB of this table that could be read — the rest was not read, so zoom in or raise the byte budget".

**Alternative:** Report a separate `budgetStoppedEmpty` flag — rejected: `complete` is the field consumers already read, and adding a flag they do not know about reproduces the silence.

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A budget stop with zero features reports `complete: false`, `truncated: true` and a reason
- [x] The non-empty budget-stop message is unchanged
- [x] Regression test over the stubbed-icebird fixtures

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`. Test: "features: a budget-stopped read that drew NOTHING still says it is incomplete".
