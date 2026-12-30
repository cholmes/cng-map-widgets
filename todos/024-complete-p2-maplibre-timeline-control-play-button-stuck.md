---
status: complete
priority: p2
issue_id: "024"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: the Play button stayed "Pause"/pressed after its layer was removed

## Problem Statement

In `packages/maplibre/src/timeline-control.js`, removing the layer a timeline was driving left the Play button showing "Pause"/pressed and the transport controls enabled, with nothing actually playing.

## Findings

- `packages/maplibre/src/timeline-control.js`: no listener reset the transport UI state when the backing layer was removed.

## Proposed Solutions

**Taken:** Reset the transport UI (button label/pressed state, enabled state) when the layer is removed.

**Alternative:** Hide the whole timeline control when its layer is removed — rejected as more disruptive than resetting it to a correct idle state.

## Recommended Action

Keep the reset-on-removal fix.

## Acceptance Criteria

- [x] Play button returns to "Play"/unpressed when its layer is removed
- [x] Transport controls disable appropriately

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `timeline-control.js` now resets the Play button and transport state when its layer is removed.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

