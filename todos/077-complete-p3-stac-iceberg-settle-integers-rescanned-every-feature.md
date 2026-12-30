---
status: complete
priority: p3
issue_id: "077"
tags: [code-review, stac, iceberg, performance]
dependencies: []
---

# stac/iceberg: `settleIntegers` re-scanned every feature and column after every batch

## Problem Statement

With `onFeatures` in play each batch was settled as it was handed over, and then the whole feature array was settled again at the end — re-scanning every feature of every attribute column a second time. On a long progressive read (the renderer's path) that is a second full pass over up to `limit` features, and the per-batch settles were already O(batches x features) because each one rescanned only its own batch but the final pass covered all of them again.

## Findings

- The final pass exists for one real reason: a column found unsafe in a late batch must make the EARLIER batches' values strings too, or the column has two types in one MapLibre source.
- That is a narrow repair — the newly-unsafe columns, over what came before — not a full re-settle.

## Proposed Solutions

**Taken:** Track `settledThrough`; when a batch settle discovers a new unsafe column, re-settle only the preceding features for only that column; and at the end settle only the tail no batch has covered (repairing the head again if the tail discovers something new).

**Alternative:** Settle once at the end and never per batch — rejected: a caller that draws each batch straight away must never be handed a BigInt (MapLibre's worker serializer throws on one).

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A column a late batch finds unsafe is still strings in every earlier batch
- [x] The result still survives `JSON.stringify`
- [x] The existing progressive-draw test still holds

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`.
