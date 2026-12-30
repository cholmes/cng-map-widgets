---
status: complete
priority: p3
issue_id: "067"
tags: [code-review, stac, iceberg, http]
dependencies: []
---

# stac: a zero-length range read asked the store for `bytes=0--1`

## Problem Statement

`rangeFetchResolver`'s `slice` computed `const last = (end ?? size) - 1`. `??` does not catch `end: 0`, so a read of `[0, 0)` built `Range: bytes=0--1` — malformed, answered 416, surfaced as `ICEBERG_READ_FAILED` on a table that merely asked for nothing.

## Findings

- `packages/stac/src/iceberg-local.js` ~318 (`rangeFetchResolver`). The local-file branch is unaffected: `file.slice(start, 0)` is an empty blob.

## Proposed Solutions

**Taken:** Answer `stop <= start` with an empty `ArrayBuffer` and issue no request.

## Acceptance Criteria

- [x] A `[0, 0)` read returns zero bytes and makes no fetch
- [x] Test in `packages/stac/test/iceberg-local.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes
