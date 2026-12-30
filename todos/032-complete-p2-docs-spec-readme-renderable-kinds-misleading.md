---
status: complete
priority: p2
issue_id: "032"
tags: [code-review, spec, docs]
dependencies: []
---

# docs: `packages/spec/README.md` described `RENDERABLE_KINDS` misleadingly

## Problem Statement

`packages/spec/README.md` described `RENDERABLE_KINDS` as "kinds a map can draw", even though `scenes` is included and has no shipped renderer.

## Findings

- `packages/spec/README.md`: `RENDERABLE_KINDS` description implied every listed kind has a working renderer, which is false for `scenes`.

## Proposed Solutions

**Taken:** Reword the description to be accurate about what `RENDERABLE_KINDS` actually represents.

**Alternative:** Remove `scenes` from `RENDERABLE_KINDS` until a renderer ships — rejected as a behavioral change outside the scope of a doc-accuracy fix.

## Recommended Action

Keep the reworded description.

## Acceptance Criteria

- [x] `RENDERABLE_KINDS` description no longer implies every kind has a shipped renderer

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes`: reworded `RENDERABLE_KINDS`'s description in `packages/spec/README.md` so it no longer implies `scenes` has a shipped renderer.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

