---
status: complete
priority: p3
issue_id: "085"
tags: [code-review, extract-core, working-copy]
dependencies: []
---

# extract-core: a copy that read the table out ON a rail called itself a sample

## Problem Statement

`fillWorkingCopy` tests `bytes >= budget` and `copy.rows.length >= maxRows` so the NEXT batch is never fetched — which means a read that ended exactly on a rail trips them. A table of exactly `maxRows` rows, read to its last row, reported `complete: false`, `scope: 'sample'` and "the first N rows, stopped at the row limit" while holding every row the table has. Completeness is the axis a UI renders, so this understates a copy that is in fact entire.

## Findings

- `packages/extract-core/src/working-copy.js` ~818–819 (the rails) and ~835 (`complete = result.complete && !byteLimited && !rowLimited`).
- Reached by the real Iceberg source, whose `features()` reports `complete: true` when its own limit was never hit. A source that learns it is exhausted only by the caller's `false` (the test harness shape) still reports `complete: false`, correctly — it cannot know.

## Proposed Solutions

**Taken:** Track whether a batch was actually CUT SHORT (`clampBatch` removed rows) separately from a rail merely reached. When the source says the read finished and nothing was cut short — no clamped batch here, no limit the source itself reports — completeness wins and neither rail is reported, so `defaultReason` stops saying "stopped at the row limit" about a read that stopped at the end of the table.

**Alternative:** Ask for one more batch to find out. Rejected: on the Iceberg path that is a whole extra data file read.

## Acceptance Criteria

- [x] A source that reports `complete: true` with rows exactly on the rail gives `complete: true`, scope `entire`, `rowLimited: false`
- [x] A source reporting its own `rowLimited` still gives `complete: false`
- [x] Tests in `packages/extract-core/test/working-copy.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes
