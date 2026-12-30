---
status: pending
priority: p2
issue_id: "099"
tags: [code-review, packaging]
dependencies: []
---
# `@cngeo/extract-core` is a devDependency of three format packages whose published annotations name it

## Problem Statement
format-extras, format-flatgeobuf and format-shapefile gained `@cngeo/extract-core` as a devDependency so `import('@cngeo/extract-core').FormatPlugin` resolves (format-gpkg set the precedent). But all four publish `"files": ["src", …]`, so the annotation ships to npm, where a consumer installs no devDeps and the reference dangles again for them.

## Findings
- The relationship is plugin-to-host, which `peerDependencies` (optionally `peerDependenciesMeta.optional`) describes — and which these same packages already use for the identical shape (`maplibre` → `maplibre-gl`, `openlayers` → `ol`).
- Internally odd too: each declares `@cngeo/spec` as a real dependency while the host it plugs into is dev-only.
- Practical impact small: nobody installs a format plugin without the host.
- Nit: format-flatgeobuf lists `flatgeobuf` before the `@cngeo/*` entry where its two siblings put `@cngeo/*` first.

## Proposed Solutions
1. Move `@cngeo/extract-core` to `peerDependencies` (+ `peerDependenciesMeta.optional`) in all four format packages; normalize key ordering. Effort: S. Risk: low.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] The published annotation resolves for a consumer who installs no devDeps
- [ ] All four format packages declare the host the same way

## Work Log
- 2026-12-30: filed from PR #26 review; deferred.
