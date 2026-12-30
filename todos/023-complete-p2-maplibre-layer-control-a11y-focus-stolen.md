---
status: complete
priority: p2
issue_id: "023"
tags: [code-review, maplibre, a11y]
dependencies: []
---

# maplibre: keyboard focus was stolen for 800 ms after a keyboard move

## Problem Statement

In `packages/maplibre/src/layer-control-a11y.js`, a MutationObserver on the whole map container reacted to DOM changes from a keyboard-driven layer move and stole focus for roughly 800 ms.

## Findings

- `packages/maplibre/src/layer-control-a11y.js`: observer scope was the entire map container, reacting to unrelated DOM churn and re-grabbing focus.

## Proposed Solutions

**Taken:** Fix the focus-stealing behavior (narrowed observer scope, consistent with finding 027's panel-scoped observer fix).

**Alternative:** Debounce the focus re-grab instead of narrowing scope — rejected as it masks the symptom rather than removing the overly broad observer.

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A keyboard move no longer steals focus for ~800 ms

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `layer-control-a11y.js` no longer steals keyboard focus for 800 ms after a keyboard-driven layer move.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

