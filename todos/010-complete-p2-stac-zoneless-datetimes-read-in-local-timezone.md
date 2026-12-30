---
status: complete
priority: p2
issue_id: "010"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: zone-less query date-times were read in the viewer's local time zone

## Problem Statement

In the imagery-search and catalog-index modules, a date-time with no explicit zone in a search query was interpreted in the viewer's local time zone, so two users in different zones got different scenes for the same typed query.

## Findings

- imagery-search / catalog-index: zone-less date-times parsed with implicit local-zone semantics instead of UTC.

## Proposed Solutions

**Taken:** Read zone-less query date-times as UTC.

**Alternative:** Require callers to always supply an explicit zone and reject zone-less input — rejected as a breaking API change for existing query strings.

## Recommended Action

Keep the UTC-read fix; note the related `isoTime` duplication (with differing fallbacks) tracked in finding 049.

## Acceptance Criteria

- [x] Zone-less date-times parsed as UTC
- [x] Same query returns the same scenes regardless of viewer time zone

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: zone-less query date-times are now read as UTC instead of the viewer's local zone.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

