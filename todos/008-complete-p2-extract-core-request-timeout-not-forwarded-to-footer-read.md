---
status: complete
priority: p2
issue_id: "008"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: `requestTimeoutMs` was not forwarded to the cached footer read

## Problem Statement

In `packages/extract-core/src/parquet-io.js` (around line 235), the `requestTimeoutMs` option was dropped on the path that reads a footer served from the plan cache, so that read had no effective timeout.

## Findings

- `packages/extract-core/src/parquet-io.js:235`: `requestTimeoutMs` not forwarded to the cached footer read.

## Proposed Solutions

**Taken:** Forward `requestTimeoutMs` to the cached footer read path as well as the uncached one.

**Alternative:** Apply a single package-wide default timeout at the fetch layer regardless of caller option — rejected since it would override a caller's explicit choice to disable or extend the timeout.

## Recommended Action

Keep the fix; this is one instance of the broader timeout-naming inconsistency tracked separately in finding 048.

## Acceptance Criteria

- [x] `requestTimeoutMs` applies to both cached and uncached footer reads

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `requestTimeoutMs` is now forwarded to the cached footer read in `parquet-io.js:235`.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

