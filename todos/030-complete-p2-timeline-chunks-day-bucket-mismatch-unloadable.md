---
status: complete
priority: p2
issue_id: "030"
tags: [code-review, timeline, correctness]
dependencies: []
---

# timeline: a day-vs-bucket mismatch left a monthly chunk's partial bucket unloadable

## Problem Statement

In `packages/timeline/src/chunks.js`, `touches()` had a day-vs-bucket granularity mismatch that left an unaligned monthly chunk's partial bucket permanently unable to be loaded.

## Findings

- `packages/timeline/src/chunks.js`, `touches()`: day-granularity touch test did not align with bucket granularity for monthly chunks.

## Proposed Solutions

**Taken:** Fix the `touches()` alignment so a monthly chunk's partial bucket becomes loadable.

**Alternative:** Force monthly chunks to always align to bucket boundaries at ingestion time — a data-side fix, rejected since it would require republishing already-published chunk data.

## Recommended Action

Keep the `touches()` fix; related to finding 014's day-boundary fix in the stac chunking path.

## Acceptance Criteria

- [x] An unaligned monthly chunk's partial bucket is loadable

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `chunks.js`'s `touches()` now handles the day-vs-bucket granularity mismatch so an unaligned monthly chunk's partial bucket is no longer stuck unloadable.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

