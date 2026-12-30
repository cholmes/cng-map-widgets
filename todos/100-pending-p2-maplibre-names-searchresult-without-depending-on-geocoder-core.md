---
status: pending
priority: p2
issue_id: "100"
tags: [code-review, maplibre, packaging]
dependencies: []
---
# `@cngeo/maplibre` names geocoder-core's `SearchResult` but depends on that package nowhere

## Problem Statement
`packages/maplibre/src/geocoder-control.js:579` annotates `@param {import('@cngeo/geocoder-core').SearchResult[]} results`, and `packages/maplibre/package.json` declares `@cngeo/geocoder-core` in neither dependencies nor devDependencies. It resolves today only because the monorepo's workspace layout puts the package on disk.

## Findings
- Same gap PR #26 closed for `FormatPlugin` in the three format packages, left open here.
- The package deliberately does not depend on geocoder-core: `types.js`'s `GeocoderControlOptions` uses structural shapes for `geocoder` and `renderItem` so a host can supply its own Geocoder-shaped instance.
- Check whether `@cngeo/openlayers` names the type too; if so it has the same gap.

## Proposed Solutions
1. Add `@cngeo/geocoder-core` as a devDependency/peerDependency, consistent with whatever 099 settles. Effort: S.
2. Drop the annotation to a structural shape, matching what `types.js` already does for the other two options. Effort: S. Risk: slightly weaker typing at that one call site.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] No annotation in `@cngeo/maplibre` (or `@cngeo/openlayers`) names a package the manifest does not declare
- [ ] Decision is consistent with 099's resolution

## Work Log
- 2026-12-30: filed from PR #26 review; deferred.
