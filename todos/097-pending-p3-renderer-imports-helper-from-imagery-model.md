---
status: pending
priority: p3
issue_id: "097"
tags: [code-review, architecture, maplibre]
dependencies: []
---
# renderers/iceberg.js imports areaFromBounds from the imagery-search model

## Problem Statement
areaFromBounds is a pure bbox-to-Area helper living in imagery-search-model.js; the iceberg renderer importing it creates a confusing edge in the module graph.

## Findings
- Architecture review of PR #24 (P3): it belongs beside fit-bounds.js's bboxesOf, or in @cngeo/spec next to buildArea.

## Proposed Solutions
1. Move it to a shared module in @cngeo/maplibre; keep a re-export where it was. Effort: S.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] No cross-widget model import from the iceberg renderer

## Work Log
- 2026-12-30: filed from PR #24 architecture review; deferred.
