---
status: pending
priority: p3
issue_id: "047"
tags: [code-review, timeline, performance]
dependencies: []
---

# timeline: `setSelection` has no drag throttle and misses `devicePixelRatio` changes

## Problem Statement

`setSelection` runs roughly every 10 ms per pointer move against a dataset of 9,521 chunks with no throttling, and the canvas does not notice a `devicePixelRatio` change unless a resize also happens.

## Findings

- `setSelection`: no drag throttle, recomputing against all 9,521 chunks on every pointer-move tick.
- Canvas: `devicePixelRatio` changes (e.g. moving a window between displays) are not detected without an accompanying resize.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Throttle `setSelection` to animation-frame cadence and add a dedicated `devicePixelRatio` change listener — the straightforward fix, not yet implemented.

## Recommended Action

Add drag throttling and a `devicePixelRatio` listener in a follow-up; measure actual frame impact at 9,521+ chunks first to size the throttle interval.

## Acceptance Criteria

- [ ] `setSelection` throttled during drag
- [ ] `devicePixelRatio` changes detected independent of resize

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: noted as a performance gap (~10 ms per pointer move on 9,521 chunks) but not fixed in this pass.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

