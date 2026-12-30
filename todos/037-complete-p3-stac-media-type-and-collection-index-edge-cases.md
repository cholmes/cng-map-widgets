---
status: complete
priority: p3
issue_id: "037"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: media-type comparison, PMTiles round-trip, thumbnails, limit, and bbox edge cases

## Problem Statement

Five small-impact stac bugs: media types with parameters compared with `===` (so e.g. a differing `profile=` parameter broke equality); the render column could not round-trip a PMTiles layer with undeclared layers; the profile promised a thumbnail for JSON-encoded assets that have none; `limit: 0` was handled inconsistently; and `area.bbox` was ignored by `CatalogIndex.search`.

## Findings

- Media-type `===` comparison ignored parameters.
- PMTiles layer with undeclared layers did not round-trip through the render column.
- Thumbnail promised for JSON-encoded assets.
- `limit: 0` handled inconsistently.
- `CatalogIndex.search` ignored `area.bbox`.

## Proposed Solutions

**Taken:** Fix all five as one batch.

**Alternative:** Triage and fix only `area.bbox` (the most search-relevant) — rejected as the others were equally cheap once already in this area of the code.

## Recommended Action

Keep the combined fix.

## Acceptance Criteria

- [x] All five sub-issues have regression coverage

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with tests that failed first: fixed the media-type parameter comparison, the PMTiles undeclared-layers round-trip, the false thumbnail promise for JSON-encoded assets, inconsistent `limit: 0` handling, and `CatalogIndex.search` ignoring `area.bbox`.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

