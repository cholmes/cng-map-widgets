---
status: pending
priority: p3
issue_id: "050"
tags: [code-review, maplibre, architecture]
dependencies: []
---

# maplibre: the per-instance panel-id fix and a TimelineControl lifecycle gap lack automated coverage

## Problem Statement

The per-instance id-suffix path added for finding 039's two-panel fix, and the narrowed layer-panel observer from finding 027, have no automated check; separately, `TimelineControl.onRemove` leaves a layer it added behind in the manager, by design documented as the host's responsibility to remove.

## Findings

- No automated test for the per-instance panel-id suffix path.
- No automated test for the narrowed layer-panel observer scope.
- `TimelineControl.onRemove` does not remove a layer it added; this is documented as the host's responsibility, not a bug.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Have `onRemove` remove its own added layer automatically — rejected as a behavior change; the current documented contract (host owns removal) was judged acceptable, just under-tested.

## Recommended Action

Add automated tests for the panel-id suffix path and the observer scope; leave the `onRemove` contract as documented unless a host actually needs it to change.

## Acceptance Criteria

- [ ] Automated test added for per-instance panel ids
- [ ] Automated test added for the narrowed observer scope

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: the panel-id and observer fixes from this review have no automated check yet, and `TimelineControl.onRemove`'s layer-retention behavior remains as documented (the host's responsibility), so no change was made.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

