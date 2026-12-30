---
status: complete
priority: p2
issue_id: "018"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: `pointHistogram` double-counted points across a zoom range

## Problem Statement

In `packages/maplibre/src/timeline/pmtiles-chunk-format.js`, `pointHistogram` summed point counts over a range of zoom levels instead of one, double-counting points that existed at two zoom levels in the source tiles.

## Findings

- `packages/maplibre/src/timeline/pmtiles-chunk-format.js`, `pointHistogram`: summed across a zoom range rather than one pinned zoom.

## Proposed Solutions

**Taken:** Pin `pointHistogram` to one zoom level.

**Alternative:** De-duplicate counted points by id across the summed zoom range — more correct in theory but requires per-point identity the tile format does not expose; pinning one zoom was the available fix.

## Recommended Action

Keep the single-zoom pin.

## Acceptance Criteria

- [x] `pointHistogram` reads from exactly one zoom level
- [x] No double-counting across zooms

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `pointHistogram` now pins one zoom level instead of summing over a zoom range, eliminating the double-count.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

