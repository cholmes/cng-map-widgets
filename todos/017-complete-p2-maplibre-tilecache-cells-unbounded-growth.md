---
status: complete
priority: p2
issue_id: "017"
tags: [code-review, maplibre, performance]
dependencies: []
---

# maplibre: `TileCache.cells` grew unbounded while panning

## Problem Statement

In `packages/maplibre/src/timeline/tile-cells.js`, `TileCache.cells` accumulated entries for every tile ever seen with no pruning, growing without bound during normal panning.

## Findings

- `packages/maplibre/src/timeline/tile-cells.js`: `TileCache.cells` never evicted entries for tiles no longer in view.

## Proposed Solutions

**Taken:** Prune `TileCache.cells` of entries no longer needed.

**Alternative:** Cap by a fixed entry count with LRU eviction, independent of viewport — simpler, but would evict cells a user is about to pan back to more aggressively than view-based pruning.

## Recommended Action

Keep the view-based pruning fix.

## Acceptance Criteria

- [x] `TileCache.cells` is pruned during panning
- [x] Memory no longer grows unbounded over an extended pan

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `TileCache.cells` is now pruned instead of growing unbounded while panning.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

