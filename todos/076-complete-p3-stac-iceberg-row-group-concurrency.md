---
status: complete
priority: p3
issue_id: "076"
tags: [code-review, stac, iceberg, performance]
dependencies: []
---

# stac/iceberg: `readDataFile` ran one row group at a time

## Problem Statement

`features()` called icebird's `readDataFile` without `rowGroupConcurrency`, so it used icebird's default of 1: a multi-group row range cost one serial round trip per group.

## Findings

- icebird's own `icebergRead` defaults to 4.
- This repo's engine default is 12, which would be four times the heap on a table of 15 MB row groups — the case `DEFAULT_BYTE_BUDGET` exists for.

## Proposed Solutions

**Taken:** `rowGroupConcurrency: 4` — icebird's own default, bounding peak memory at about four decoded groups.

**Alternative:** Make it an option on `features()` — not yet asked for; `maxBytes` is the lever a caller actually reaches for.

## Recommended Action

Keep. Expose it as an option if a host asks.

## Acceptance Criteria

- [x] `readDataFile` is called with `rowGroupConcurrency: 4`

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`.
