---
status: pending
priority: p3
issue_id: "095"
tags: [code-review, simplification, spec, extract-core, stac]
dependencies: []
---
# Four bbox-of-GeoJSON walkers and four inline box-union reduces

## Problem Statement
spec's bboxOfGeometry (polygon-only), extract-core's bboxOfAnyGeometry, working-copy.js's private bboxOfGeoJson, and iceberg-table.js's geometryBbox all answer "the bbox of a geometry"; the min/min/max/max union reduce is inlined four times across iceberg-table.js and iceberg-copy.js.

## Findings
- Simplicity + architecture reviews of PR #24: geometryBbox is the most general (null-safe, GeometryCollection); it belongs in @cngeo/spec with the others collapsing onto it; an exported unionBoxes(boxes) serves the four reduces. Also working-copy.js walks each geometry twice during a fill (bboxOfGeoJson + countPositions) where one walk could return both.

## Proposed Solutions
1. Move the general walker to @cngeo/spec, re-export/delegate elsewhere; add unionBoxes. Effort: M. Risk: subtle behavior differences between the four — needs tests.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] One generic walker, one union helper; the other call sites delegate
- [ ] npm test passes

## Work Log
- 2026-12-30: filed from PR #24 review; deferred (no behavior change).
