---
status: complete
priority: p2
issue_id: "016"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: `remove()` during a style wait never let `add()`'s `settled()` resolve

## Problem Statement

In `packages/maplibre/src/layer-manager.js`, calling `remove()` while `add()` was waiting on a style load never settled that `add()`, so anything awaiting `settled()` hung indefinitely.

## Findings

- `packages/maplibre/src/layer-manager.js`: the style-wait path had no cancellation hook for a concurrent `remove()`.

## Proposed Solutions

**Taken:** Settle the pending `add()` (and thus `settled()`) when a `remove()` arrives during the style wait.

**Alternative:** Make `remove()` block until any in-flight `add()` for the same id finishes — rejected as it inverts the intended fast-cancel behavior of `remove()`.

## Recommended Action

Keep the settle-on-remove fix.

## Acceptance Criteria

- [x] `remove()` during a style wait settles the matching `add()`
- [x] `settled()` no longer hangs in this case

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: a `remove()` arriving during a style wait now settles the pending `add()`, so `settled()` no longer hangs.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

