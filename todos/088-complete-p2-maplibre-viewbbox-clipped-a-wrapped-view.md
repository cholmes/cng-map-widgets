---
status: complete
priority: p2
issue_id: "088"
tags: [code-review, maplibre, iceberg, correctness]
dependencies: []
---

# maplibre iceberg renderer: viewBbox clipped a view panned past 180 instead of wrapping it

## Problem Statement

MapLibre keeps panning past the antimeridian in ORDERED but out-of-range coordinates — west 170, east 190 for a view straddling 180. Both of `viewBbox`'s guards (`e - w >= 360`, `w > e`) pass for such a box, so it fell through to the clamp and became `[170, s, 180, n]`: half the view silently dropped, the features in the other half never read, and the result still reporting `complete: true`.

## Findings

- The copy path's `areaFromBounds` (imagery-search-model.js) already wraps out-of-range longitudes into range and splits into a MultiPolygon when the wrapped box crosses the antimeridian, so the two paths disagreed about the same view.
- A wrapped box with `west > east` is the antimeridian case `viewBbox` already handles by reading everywhere: a single `[w, s, e, n]` with `w > e` would prune every data file.

## Proposed Solutions

**Taken:** Wrap with the same `wrapLon` arithmetic before clamping. A view wholly outside the range becomes the same box in range; one that crosses the antimeridian after wrapping becomes the whole-world box (no narrowing), which is the existing honest answer.

**Alternative:** Return two boxes and read both — rejected: `features({ bbox })` takes one box, and splitting is a reader-side change out of this PR's scope. The whole-world fallback over-reads but never under-reads, which is the right direction for a correctness fix.

## Recommended Action

Keep the wrap. A two-box read is worth considering in `@cngeo/stac` later.

## Acceptance Criteria

- [x] `[170, -20, 190, 20]` reads everywhere rather than clipping to 180
- [x] `[190, 10, 200, 20]` becomes `[-170, 10, -160, 20]`
- [x] In-range views are unchanged

## Work Log

### 2026-12-30 - PR #24 review fixes

Added `wrapLon` and the wrap branch to `viewBbox`, with a test covering all three shapes.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
