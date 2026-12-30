---
status: complete
priority: p2
issue_id: "027"
tags: [code-review, maplibre, performance]
dependencies: []
---

# maplibre: `layer-control.js` observed the whole map container, not just its panel

## Problem Statement

In `packages/maplibre/src/layer-control.js`, a `MutationObserver` watched the entire map container and re-scanned the layer panel on every DOM change anywhere in it, including changes unrelated to the panel.

## Findings

- `packages/maplibre/src/layer-control.js`: observer scope too broad, causing unnecessary re-scans.

## Proposed Solutions

**Taken:** Scope the observer to the panel itself.

**Alternative:** Keep the container-wide observer but filter mutations by target before reacting — rejected as strictly more work per mutation than simply narrowing the observed subtree.

## Recommended Action

Keep the panel-scoped observer; this is the same class of fix as finding 023.

## Acceptance Criteria

- [x] Observer scope is the panel, not the whole map container

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `layer-control.js`'s `MutationObserver` now observes the panel instead of the whole map container.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

