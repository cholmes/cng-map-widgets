---
status: complete
priority: p2
issue_id: "021"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: pmtiles/layer-control loaders rejected with uncoded errors

## Problem Statement

The pmtiles and layer-control loaders rejected with plain, uncoded errors on failure, giving callers nothing to branch on the way `isCngError` expects.

## Findings

- pmtiles/layer-control loaders: rejections were not `CngError` instances, with no `code` for a caller to switch on.

## Proposed Solutions

**Taken:** Wrap loader failures as `CngError` with code `NETWORK`.

**Alternative:** Introduce a loader-specific error code instead of reusing `NETWORK` — rejected as unnecessary taxonomy growth for what is, in every observed case, a network-origin failure.

## Recommended Action

Keep the `CngError`/`NETWORK` wrapping.

## Acceptance Criteria

- [x] Loader failures reject as `CngError` with code `NETWORK`

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: pmtiles/layer-control loaders now reject with `CngError` (`NETWORK`) instead of an uncoded error.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

