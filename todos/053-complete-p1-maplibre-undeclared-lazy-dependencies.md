---
status: complete
priority: p1
issue_id: "053"
tags: [code-review, maplibre, architecture, release]
dependencies: []
---

# maplibre: the two packages it lazily imports were not declared dependencies

## Problem Statement

`packages/maplibre/package.json` declared only `@cngeo/spec` and `@cngeo/timeline`, but `src/iceberg-loader.js` does `import('@cngeo/stac')` (the Iceberg reader) and `import('@cngeo/extract-core')` (the working-copy engine). An installed `@cngeo/maplibre` therefore had no way of resolving either, and an `iceberg` layer failed at the first add with `ICEBERG_READER_UNAVAILABLE` on a correctly installed package.

## Findings

- `loadIcebergReader()` imports `@cngeo/stac` by bare specifier; `loadCopyEngine()` imports `@cngeo/extract-core` by bare specifier. Neither was in `dependencies`.
- The failure is deferred to layer-add time, so no install or test step caught it: in this repo the workspace resolves both regardless.

## Proposed Solutions

**Taken:** Declare both at `0.5.0`, matching the pinned style of the existing `@cngeo/timeline` entry.

**Alternative:** Make them `peerDependencies` so a host chooses the version — rejected: every other cross-package import here is a pinned exact dependency, and the lazy-load seams (`setIcebergModules`, `setCopyEngineModules`) already exist for a host that wants to supply its own.

## Recommended Action

Keep the declared dependencies; the injection seams remain the way to avoid the download.

## Acceptance Criteria

- [x] `@cngeo/stac` and `@cngeo/extract-core` are declared dependencies at `0.5.0`
- [x] `npm test` passes

## Work Log

### 2026-12-30 - PR #24 review fixes

Added both to `dependencies`, in the same exact-version style as `@cngeo/timeline`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
