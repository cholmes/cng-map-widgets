---
status: pending
priority: p2
issue_id: "093"
tags: [code-review, architecture, stac, extract-core, maplibre]
dependencies: []
---
# The Iceberg work exports ~57 new symbols; many read as internals

## Problem Statement
PR #24 adds ~28 exports to extract-core's index.js, ~14 to stac's, ~15 to maplibre's. A large share are internals (sortIndexes, compareValues, decodedBytesOf, clipRanges, rowRangesForBbox, settleIntegers, sampleNote, copyNote, readOptionsFrom, ...). Tests import deep paths, so none of these are needed publicly; on published packages they are a semver commitment nothing requires.

## Findings
- Architecture review of PR #24: tests use deep imports (`../src/iceberg-table.js`), so the index re-exports were a choice, not a test need.

## Proposed Solutions
1. Prune index.js re-exports to the consumer surface (openIcebergTable, openIcebergTableWith, resolveIcebergInput, icebergCopySource, CRS + loader seams, constants); leave the rest reachable by deep path. Effort: S-M. Risk: a doc snippet or example may import a pruned name — run verify-snippets after.
2. Keep the surface and document it. Effort: S. Risk: frozen internals.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] index.js exports reviewed against callers (tests, examples, docs/verify-snippets.mjs)
- [ ] npm test + verify-snippets pass after pruning

## Work Log
- 2026-12-30: filed from PR #24 multi-agent review; deferred (no behavior change).
