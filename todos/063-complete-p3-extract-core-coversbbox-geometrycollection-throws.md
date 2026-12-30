---
status: complete
priority: p3
issue_id: "063"
tags: [code-review, extract-core, working-copy, correctness]
dependencies: []
---

# extract-core: a GeometryCollection filter geometry threw out of coversBbox

## Problem Statement

`coversBbox` tests a copy's outline twice: `geometriesIntersect` for the notch case and `boxInsideGeometry` for the inside promise. Both walk rings off `geometry.coordinates`, which a `GeometryCollection` does not have — `[undefined]` then `for (const ring of undefined)`. `pointInGeometry` happily answers for a collection, so the corner test passed and the vertex scan threw. A filter geometry is entitled to be a collection, and this is reachable through the public `coversBbox`.

## Findings

- `packages/extract-core/src/working-copy.js` `boxInsideGeometry` ~638–645, and (found while fixing) the `geometriesIntersect` call above it, which throws first.

## Proposed Solutions

**Taken:** One `isPolygonal` test. A filter geometry that is not a Polygon or MultiPolygon skips both outline tests; the box answer then comes from the area's boxes alone, which is PARTIAL where the outline would have decided — the conservative reading of both tests. OUTSIDE by bbox still needs no outline.

**Alternative:** Flatten a collection into its polygon members. More code, and the right answer for a collection of mixed types is still conservative.

## Recommended Action

If a collection filter geometry turns out to be common, flatten it rather than degrade.

## Acceptance Criteria

- [x] A GeometryCollection area answers PARTIAL / OUTSIDE instead of throwing
- [x] Test in `packages/extract-core/test/working-copy.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes

Guarded both tests; the reported one alone would still have thrown a line earlier.
