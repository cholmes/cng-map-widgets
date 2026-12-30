---
status: complete
priority: p2
issue_id: "019"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: a stale `beforeId` could reach the deck overlay after `setStyle`

## Problem Statement

In `packages/maplibre/src/layer-manager.js`, `_syncDeck` could pass a `beforeId` left over from before a `setStyle()` call, one that no longer existed in the new style, to the deck overlay.

## Findings

- `packages/maplibre/src/layer-manager.js`, `_syncDeck`: `beforeId` not re-validated against the current style after `setStyle`.

## Proposed Solutions

**Taken:** Validate `beforeId` with `getLayer` before passing it to the deck overlay.

**Alternative:** Clear `beforeId` unconditionally on every `setStyle` and let the manager recompute it from scratch — rejected as more invasive than the targeted validation.

## Recommended Action

Keep the `getLayer`-validated fix.

## Acceptance Criteria

- [x] `beforeId` is validated with `getLayer` before use
- [x] No stale `beforeId` reaches the deck overlay after `setStyle`

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `_syncDeck` now validates `beforeId` with `getLayer` before passing it on, so a stale id from before `setStyle` can no longer reach the deck overlay.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

