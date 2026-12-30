---
status: complete
priority: p3
issue_id: "040"
tags: [code-review, timeline, correctness]
dependencies: []
---

# timeline: BigInt, empty ramp, destroy lifecycle, and five other small bugs

## Problem Statement

Seven small-impact timeline bugs: a BigInt bucket count threw; `setRamp([])` threw on paint; the canvas stayed live after `destroy()`; `overflowDays` went stale; `playback.toggle()` needed to be called with `this` bound; a non-ISO date was read in the local zone; and a lost `pointerup` left the canvas stuck mid-gesture.

## Findings

- BigInt bucket count threw.
- `setRamp([])` threw on paint.
- Canvas remained live after `destroy()`.
- Stale `overflowDays`.
- `playback.toggle()` required `this` binding.
- Non-ISO date read in local zone (now `TIMELINE_INVALID`).
- Lost `pointerup` left the canvas mid-gesture.

## Proposed Solutions

**Taken:** Fix all seven as one batch, including raising `TIMELINE_INVALID` for a non-ISO date instead of silently misreading it in the local zone.

**Alternative:** Treat the non-ISO date case as out of scope (require ISO input) rather than raising `TIMELINE_INVALID` — rejected since silently misreading in the local zone was worse than an explicit, catchable error.

## Recommended Action

Keep the combined fix.

## Acceptance Criteria

- [x] All seven sub-issues have regression coverage
- [x] A non-ISO date raises `TIMELINE_INVALID`

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with tests that failed first: fixed the BigInt bucket-count throw, `setRamp([])` paint throw, canvas staying live after `destroy()`, stale `overflowDays`, `playback.toggle()`'s `this` requirement, a non-ISO date now raising `TIMELINE_INVALID` instead of local-zone misread, and a lost `pointerup` leaving the canvas mid-gesture.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

