---
status: complete
priority: p2
issue_id: "012"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: a GeoTIFF without `profile=cloud-optimized` was reported unsupported

## Problem Statement

In `packages/stac/src/layers-from-collection.js`, a GeoTIFF asset lacking an explicit `profile=cloud-optimized` media-type parameter was reported as unsupported even when it used the same renderable predicate as scenes did.

## Findings

- `packages/stac/src/layers-from-collection.js`: support predicate required the `cloud-optimized` parameter literally, diverging from the scenes predicate.

## Proposed Solutions

**Taken:** Use the same predicate as scenes for GeoTIFF support, independent of the `profile` parameter.

**Alternative:** Keep requiring `profile=cloud-optimized` but add a fallback probe of the file's own structure — rejected as unnecessary extra network cost when the scenes predicate already covers the case correctly.

## Recommended Action

Keep the unified predicate; see finding 037 for a related media-type-comparison fix in the same area.

## Acceptance Criteria

- [x] GeoTIFF without `profile=cloud-optimized` is reported supported, matching scenes

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `layers-from-collection.js` now applies the same support predicate as scenes, so a GeoTIFF without the `cloud-optimized` profile parameter is no longer wrongly reported unsupported.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

