---
status: complete
priority: p2
issue_id: "011"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: `structFields` mis-parsed an asset type with no space, breaking Add to map

## Problem Statement

In `packages/stac/src/imagery-profile.js`, `structFields` parsing of a type string like `struct<visual:string>` (no space after the comma/colon) yielded an asset name of `visual:string` instead of `visual`, which broke "Add to map" for the whole collection.

## Findings

- `packages/stac/src/imagery-profile.js`, `structFields`: parser assumed whitespace that is not guaranteed present in the type string.

## Proposed Solutions

**Taken:** Fix the `structFields` parser to handle the no-space form correctly.

**Alternative:** Normalize the type string by inserting whitespace before parsing — functionally equivalent but adds an extra string pass; the direct parser fix was simpler.

## Recommended Action

Keep the parser fix; add a fixture with a no-space struct type to the profile test suite.

## Acceptance Criteria

- [x] `struct<visual:string>` (no space) parses to asset name `visual`
- [x] Add to map works for a collection with this asset shape

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `structFields` now parses `struct<visual:string>` correctly, restoring Add to map for affected collections.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

