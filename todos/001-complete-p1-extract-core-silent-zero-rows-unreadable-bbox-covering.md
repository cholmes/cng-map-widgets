---
status: complete
priority: p1
issue_id: "001"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: unreadable bbox covering silently returns zero rows

## Problem Statement

In `packages/extract-core/src/engine-hyparquet.js`, `requireBBox` combined with an `Area` filter, `dropGeometry`, and an unreadable (LIST-typed) bbox covering returned zero rows with no error or warning, instead of falling back to reading geometry.

## Findings

- `packages/extract-core/src/engine-hyparquet.js`, `requireBBox`: a LIST-typed bbox covering column could not be read, and the plan proceeded as if it had been, silently dropping every row.

## Proposed Solutions

**Taken:** Downgrade an unusable covering to `none` at plan time, so the engine falls back to reading geometry instead of trusting a covering it cannot read.

**Alternative:** Throw a plan-time error naming the unreadable covering column, forcing the caller to handle it explicitly rather than silently degrading.

## Recommended Action

Keep the plan-time downgrade; add regression coverage for other non-struct covering shapes (e.g. nested LIST-of-LIST) to the same test file.

## Acceptance Criteria

- [x] Unusable covering downgraded to `none` before `requireBBox` runs
- [x] Regression test covers the LIST-typed bbox case

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: downgraded the unusable (LIST-typed) bbox covering to `none` at plan time so geometry is read instead of zero rows being returned silently.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

