---
status: complete
priority: p2
issue_id: "015"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: relative hrefs in the item table were never resolved

## Problem Statement

In `packages/stac/src/imagery-search.js`, a relative asset href stored in the item table was used as-is, never resolved against a base URL, so it would fail to load.

## Findings

- `packages/stac/src/imagery-search.js`: relative hrefs read straight from the item table without resolution.

## Proposed Solutions

**Taken:** Resolve relative hrefs against the item table URL, falling back to the collection URL.

**Alternative:** Require the item table to always publish absolute hrefs — rejected as it would require changing the published catalog format rather than the consuming code.

## Recommended Action

Keep the resolve-at-read fix.

## Acceptance Criteria

- [x] Relative hrefs resolve against the item table or collection URL

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: relative hrefs in `imagery-search.js` are now resolved against the item table URL, falling back to the collection URL.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

