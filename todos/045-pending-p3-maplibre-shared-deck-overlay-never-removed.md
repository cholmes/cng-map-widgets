---
status: pending
priority: p3
issue_id: "045"
tags: [code-review, maplibre, architecture]
dependencies: []
---

# maplibre: the shared deck overlay is never removed when the last deck layer goes

## Problem Statement

The shared deck.gl overlay used by maplibre's deck-backed layers is created lazily but never torn down when the last deck-backed layer is removed, leaving an idle overlay attached to the map.

## Findings

- No code path removes the shared deck overlay once its last consuming layer is gone.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Tear down the overlay eagerly on last-layer removal and recreate lazily on next use — straightforward, but touches overlay lifecycle code shared by every deck-backed layer, which the review judged a lifecycle risk to change late pre-release.

## Recommended Action

Implement eager teardown with recreate-on-next-use in a follow-up, outside the 0.4.0 release window, with its own test coverage for the recreate path.

## Acceptance Criteria

- [ ] Shared deck overlay is removed when the last deck layer is removed
- [ ] Overlay recreates correctly on the next deck layer add

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: assessed as low impact with real lifecycle risk if changed under release pressure, so left for a dedicated follow-up.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

