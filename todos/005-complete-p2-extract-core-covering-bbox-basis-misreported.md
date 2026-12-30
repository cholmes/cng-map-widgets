---
status: complete
priority: p2
issue_id: "005"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: an unusable covering misreported `basis: 'covering bbox'`

## Problem Statement

The prune/estimate path inferred a usable bbox covering from "any group named bbox", so an unusable covering still reported `basis: 'covering bbox'` and suppressed the `no-covering` warning the caller needed to see.

## Findings

- prune/estimate module: covering inference accepted any struct-like group literally named `bbox`, including ones whose shape made them unreadable (e.g. LIST-typed), and reported a false `basis`.

## Proposed Solutions

**Taken:** Add an `isPlainStruct` check so only an actually-usable struct covering is reported as the basis; report honestly otherwise.

**Alternative:** Keep the name-based inference but add a separate boolean flag for usability, leaving `basis` potentially misleading on its own.

## Recommended Action

Keep `isPlainStruct`-gated basis reporting; this is the same root cause class as finding 001, now fixed at both the planning and reporting layers.

## Acceptance Criteria

- [x] `basis` only reports `covering bbox` for a genuinely usable struct covering
- [x] `no-covering` warning fires for the LIST-typed case

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: added `isPlainStruct` to covering inference so an unusable covering no longer reports `basis: 'covering bbox'` or suppresses `no-covering`.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

