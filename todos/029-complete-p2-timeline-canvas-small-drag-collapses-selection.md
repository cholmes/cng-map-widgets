---
status: complete
priority: p2
issue_id: "029"
tags: [code-review, timeline, correctness]
dependencies: []
---

# timeline: a small body drag could collapse a selection wider than the view

## Problem Statement

In `packages/timeline/src/timeline-canvas.js`, dragging the selection body by a small amount could collapse a selection that was wider than the visible axis range, snapping it incorrectly.

## Findings

- `packages/timeline/src/timeline-canvas.js`: drag handling did not clamp to axis bounds, letting a wide selection collapse on a small drag.

## Proposed Solutions

**Taken:** Clamp the drag to the axis bounds.

**Alternative:** Disable body-dragging entirely for a selection wider than the view — rejected as it removes useful functionality rather than fixing the clamp.

## Recommended Action

Keep the axis-bounds clamp.

## Acceptance Criteria

- [x] A small body drag no longer collapses an out-of-view-wide selection

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `timeline-canvas.js` now clamps body drags to axis bounds, so a small drag no longer collapses a wider selection.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

