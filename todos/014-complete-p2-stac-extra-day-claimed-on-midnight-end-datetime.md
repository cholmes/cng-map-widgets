---
status: complete
priority: p2
issue_id: "014"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: an extra day was claimed when `end_datetime` is midnight without `start_datetime`

## Problem Statement

In `packages/stac/src/chunks-from-stac.js`, an item with `end_datetime` at exact midnight but only a `datetime` field (no `start_datetime`) had its chunk range computed as one day longer than it should be.

## Findings

- `packages/stac/src/chunks-from-stac.js`: midnight `end_datetime` handling assumed `start_datetime` was always present, miscounting the day boundary when only `datetime` was.

## Proposed Solutions

**Taken:** Fix the day-boundary calculation to handle the `datetime`-only case correctly.

**Alternative:** Normalize every item to synthesize `start_datetime`/`end_datetime` from `datetime` up front — a larger refactor than the targeted boundary fix needed.

## Recommended Action

Keep the targeted fix; this pairs with finding 030's day-vs-bucket mismatch in the same chunking area.

## Acceptance Criteria

- [x] Midnight `end_datetime` with only `datetime` no longer claims an extra day

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: the day-boundary calculation in `chunks-from-stac.js` now handles a `datetime`-only item with midnight `end_datetime` correctly.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

