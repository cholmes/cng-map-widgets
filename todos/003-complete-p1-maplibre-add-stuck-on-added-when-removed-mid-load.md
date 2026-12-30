---
status: complete
priority: p1
issue_id: "003"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: a layer removed from the panel mid-load stuck its card on "Added"

## Problem Statement

In `imagery-search-model.js` and `catalog-search-model.js`, calling `add()` and then removing the layer from the panel before the load finished left the card showing "Added" with nothing actually on the map.

## Findings

- `packages/maplibre/src/imagery-search-model.js` and `src/catalog-search-model.js`, `add()`: the id was only registered after the await resolved, so a removal during the await raced the registration and left stale UI state.

## Proposed Solutions

**Taken:** Register the id before the `await`, then confirm the layer still exists with `manager.get` after the await resolves.

**Alternative:** Debounce/disable the remove action while an add is in flight for that id, preventing the race rather than detecting it after the fact.

## Recommended Action

Keep the register-before-await plus post-await confirmation pattern; apply the same shape to any other model with an async add path.

## Acceptance Criteria

- [x] Id registered before the async add begins
- [x] `manager.get` confirms existence after await before marking "Added"

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: both models now register the id before the await and confirm with `manager.get` afterward, so a mid-load removal no longer leaves the card stuck on "Added".

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

