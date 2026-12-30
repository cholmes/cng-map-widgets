---
status: pending
priority: p3
issue_id: "101"
tags: [code-review, simplification, maplibre, openlayers, raster-core]
dependencies: []
---
# Three singleton `types.js` files could live next to their one consumer

## Problem Statement
`maplibre/src/types.js` (33 lines), `openlayers/src/types.js` (34) and `raster-core/src/types.js` (24) each hold exactly one typedef with exactly one in-package consumer (`geocoder-control.js`, `geocoder-control.js`, `plan.js:317`), and each is roughly 70% header comment explaining why a `types.js` exists at all.

## Findings
- Declaring the typedef at the top of its single consumer and re-exporting from `index.js` gives the identical resolvability guarantee and removes three files.
- That is the pattern PR #26 itself uses twice: `timeline/src/index.js` re-exports `ChunkFormat` from `orchestrator.js`, and `extract-core/src/index.js` re-exports `CopySource` from `working-copy.js`.
- The four multi-type files (spec, extract-core, geocoder-core, upload-core) earn their separation; this is only about the three singletons.
- Counterargument to record: uniformity across packages has its own value, which is why this is p3 and not a fix.

## Proposed Solutions
1. Inline each singleton typedef into its consumer; re-export from the package `index.js`; delete the three files. Effort: S. Risk: low.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] The three typedefs still resolve from outside their packages
- [ ] npm test passes

## Work Log
- 2026-12-30: filed from PR #26 review; deferred.
