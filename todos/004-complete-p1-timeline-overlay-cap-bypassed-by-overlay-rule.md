---
status: complete
priority: p1
issue_id: "004"
tags: [code-review, timeline, correctness]
dependencies: []
---

# timeline: the overlay `cap` was bypassed by the overlay rule

## Problem Statement

In `packages/timeline/src/chunks.js`, `overlaysOf`/`forView` had a rule that let overlay chunks bypass the configured `cap`, measured opening 367 chunks for a cap of 3.

## Findings

- `packages/timeline/src/chunks.js`, `overlaysOf`/`forView`: the overlay-selection rule did not respect `cap`, so every overlay chunk in view opened regardless of the limit.

## Proposed Solutions

**Taken:** Open at most `cap` overlays, chosen nearest the view's middle; draw an unloaded overlay's buckets from the container instead of opening it.

**Alternative:** Keep opening all overlays but defer their network reads, trading correctness of the cap for simplicity of the selection logic — rejected as it still grows unboundedly in memory.

## Recommended Action

Keep the capped, middle-nearest selection; add a regression test asserting open-chunk count never exceeds `cap` for a dense overlay set.

## Acceptance Criteria

- [x] Open overlay count never exceeds `cap`
- [x] Unloaded overlay buckets render from the container

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `overlaysOf`/`forView` now open at most `cap` overlays nearest the view's middle, and draw an unloaded overlay's buckets from the container, closing the 367-chunks-for-cap-3 bug.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

