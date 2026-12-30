---
status: complete
priority: p3
issue_id: "036"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: part-listing eviction, key collisions, and interval edge cases

## Problem Statement

Four related small-impact bugs in extract-core: `evict()` could not drop a stale part listing; `partListingKey` could collide across different datasets; an empty `[t, t)` time window incorrectly matched interval rows; and a flat-schema lookup was used for the time-type guard.

## Findings

- `evict()` unable to drop a stale part listing.
- `partListingKey` collision possible across datasets.
- Empty `[t, t)` window matched interval rows that should be excluded.
- Time-type guard used a flat-schema lookup that did not match nested schemas.

## Proposed Solutions

**Taken:** Fix all four as one batch: correct `evict()`, make `partListingKey` collision-proof, exclude rows for an empty window, and fix the time-type guard's schema lookup.

**Alternative:** Fix only the highest-impact of the four (the collision) and defer the rest — rejected since all four were small, same-area fixes cheaper to land together.

## Recommended Action

Keep the combined fix.

## Acceptance Criteria

- [x] All four sub-issues have regression coverage

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with tests that failed first: fixed `evict()`'s inability to drop a stale part listing, made `partListingKey` collision-proof across datasets, excluded rows for an empty `[t, t)` window, and corrected the time-type guard's schema lookup.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

