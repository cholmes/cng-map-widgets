---
status: complete
priority: p2
issue_id: "025"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: the imagery filter form rebuilt under the typist on `warm()`

## Problem Statement

In `packages/maplibre/src/imagery-search-control.js`, the filter form was unconditionally rebuilt whenever `warm()` settled the profile, which could happen while a user was mid-keystroke, losing their input and focus.

## Findings

- `packages/maplibre/src/imagery-search-control.js`: form rebuild triggered on every profile settlement, not just a real change.

## Proposed Solutions

**Taken:** Rebuild the form only on a real change to the profile, and restore focus afterward.

**Alternative:** Debounce the rebuild instead of gating it on real change — rejected since it still eventually clobbers input, just later.

## Recommended Action

Keep the change-gated rebuild with focus restoration.

## Acceptance Criteria

- [x] Form rebuilds only when the profile actually changes
- [x] Focus is restored after a rebuild

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: the filter form now rebuilds only on a real profile change, with focus restored, instead of rebuilding under the typist on every `warm()` settlement.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

