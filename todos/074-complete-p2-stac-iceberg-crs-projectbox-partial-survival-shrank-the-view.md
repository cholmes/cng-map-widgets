---
status: complete
priority: p2
issue_id: "074"
tags: [code-review, stac, iceberg, crs, correctness]
dependencies: []
---

# stac/iceberg-crs: `projectBox` built a smaller box when only some samples survived

## Problem Statement

`projectBox` filtered its sampled outline points with `Number.isFinite` and built a box from whatever was left. For a view reaching outside a State Plane or UTM domain — where proj4 answers Infinity rather than refusing — some edge samples survive and some do not, and the survivors describe a box SMALLER than the view. Pruning files and row groups against it drops data that really is in view, and the read reports `complete: true` while doing it. Only the all-samples-fail case was handled (null → `bboxUnusable`, which reports honestly).

## Findings

- The existing `half` transform tests avoided exactly this case: each asserted that EVERY sample fails, which the filter already handled.
- `bboxToCrs` (the inverse direction, used for the view box) and `extent()` (forward, used for framing) both go through this one function, so one fix covers both.

## Proposed Solutions

**Taken:** Any non-finite sample makes the whole projection unusable: `projectBox` returns null, which `features()` already turns into `bboxUnusable: true` with a reason naming the CRS.

**Alternative:** Fall back to the un-projected box or to reading everything — rejected: `bboxUnusable` already means exactly "the whole table was read up to the limit", which is that behaviour with the caller told about it.

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A box only some of whose samples survive is null
- [x] One NaN ordinate in one sample is enough
- [x] The existing conic-bulge and all-fail tests still hold

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-crs.js`. Test: "projectBox: a box only SOME of whose samples survive is null, not a smaller box".
