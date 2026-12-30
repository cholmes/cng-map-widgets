---
status: pending
priority: p3
issue_id: "096"
tags: [code-review, simplification, maplibre]
dependencies: []
---
# icebergAddProvider's no-control form and the copy-provenance sentences are duplicated

## Problem Statement
add-providers.js's icebergAddProvider no-control branch (~70 lines) is a near copy of urlAddProvider's form, and its only callers are unit tests. The copy-provenance wording lives twice (iceberg-model.js copyStatusOf vs renderers/iceberg.js copyNote) and can drift.

## Findings
- Simplicity review of PR #24, items 9 and 10. Also stac's tableFacts re-derives typeLabel (item 11); sharing it via iceberg-crs.js is cosmetic.

## Proposed Solutions
1. Extract a shared addProviderForm({label, placeholder, onSubmit}) or drop the no-control branch; one scope/coverage-to-sentence helper shared by note and status. Effort: M.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] One form builder or no fallback branch; one provenance-sentence helper
- [ ] npm test + examples verify pass

## Work Log
- 2026-12-30: filed from PR #24 simplicity review; deferred.
