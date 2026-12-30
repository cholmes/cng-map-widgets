---
status: complete
priority: p3
issue_id: "084"
tags: [code-review, stac, iceberg, errors]
dependencies: []
---

# stac: an ambiguous recorded path was reported as a missing one

## Problem Statement

`localIcebergSource` checks every path the metadata records against the drop's suffix index. A path matching TWO dropped files (two table folders dropped at once) has no `.entry`, so it fell into `unreadable` and was reported as `ICEBERG_LOCAL_PATHS` "… were not in what was dropped. Drop the whole table folder" — the opposite of the cause, and advice that makes it worse. The resolver's own branch a few lines down already worded the same case correctly.

## Findings

- `packages/stac/src/iceberg-local.js` ~420 (the recorded-paths loop) against ~445 (the read-time branch).

## Proposed Solutions

**Taken:** Collect ambiguous matches separately and raise the resolver's wording — "Two or more dropped files could be …. Drop one table folder at a time." — with `context.path` and `context.candidates`, before the missing-paths check.

## Acceptance Criteria

- [x] The ambiguous case says two or more files matched, and does NOT say "not in what was dropped"
- [x] Test in `packages/stac/test/iceberg-local.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes
