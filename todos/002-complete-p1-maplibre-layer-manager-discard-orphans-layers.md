---
status: complete
priority: p1
issue_id: "002"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: layer-manager `_discard()` orphaned layers/sources on a slug collision

## Problem Statement

A slug-only "heir" test in `LayerManager._discard()` let a map layer or source be skipped for removal based on name alone, orphaning map layers/sources and leaking a timeline session when a layer was removed mid-load and re-added under the same slug.

## Findings

- `packages/maplibre/src/layer-manager.js`, `_discard()`: compared only the heir's slug, not its full set of map ids, so a partial match caused removal to be skipped.

## Proposed Solutions

**Taken:** Skip removal only when the heir claims every map id the outgoing layer owned, not just a matching slug.

**Alternative:** Always remove on discard and let the heir re-add from scratch, accepting a brief visual flicker in exchange for simpler logic.

## Recommended Action

Keep the full-id-set heir check; add a test that removes-and-readds a layer mid-load under the same slug.

## Acceptance Criteria

- [x] Heir check compares full map-id sets, not slug alone
- [x] Regression test for remove+re-add mid-load

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `_discard()` now skips removal only when the heir claims every map id the outgoing layer owned, closing the orphaned-layer and leaked-timeline-session bug.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

