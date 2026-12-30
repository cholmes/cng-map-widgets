---
status: complete
priority: p2
issue_id: "055"
tags: [code-review, maplibre, performance, iceberg]
dependencies: []
---

# maplibre iceberg renderer: a pan with followView false rebuilt every feature to refresh one sentence

## Problem Statement

With a working copy held, `onMoveEnd` called `redraw()` on every `moveend` whether or not the layer followed the view. With `followView: false` the query is unbounded, so the result is the same rows in the same order: `queryCopy` ran over every row and an identical FeatureCollection was handed to MapLibre, purely to refresh the coverage string.

## Findings

- `redraw()` omits the bbox from `queryCopy` when `state.followView` is false, so the drawn set cannot change on a move.
- Only `state.coverage` (and the note derived from it) is a function of where the map is looking, and `coversBbox` is a cheap test.

## Proposed Solutions

**Taken:** `refreshCoverage()` — recomputes `coversBbox` only, rewrites the note when the answer changed, and does no `setData` at all. `onMoveEnd` calls `redraw()` when following the view and `refreshCoverage()` when not.

**Alternative:** Memoize the last query result and skip `setData` when the indexes are identical — rejected: it still runs the query over every row, and it hides the actual invariant (an unbounded query cannot change on a move) behind a cache.

## Recommended Action

Keep the explicit split.

## Acceptance Criteria

- [x] A pan with `followView: false` and a copy held performs no `setData`
- [x] Coverage and the note still update on such a pan
- [x] No network on either path (unchanged)

## Work Log

### 2026-12-30 - PR #24 review fixes

Added `refreshCoverage()` and the branch in `onMoveEnd`. Test in `iceberg-copy.test.js` counts `setData` across two pans with `followView: false` and asserts zero.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
