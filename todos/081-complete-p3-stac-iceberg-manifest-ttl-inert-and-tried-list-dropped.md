---
status: complete
priority: p3
issue_id: "081"
tags: [code-review, stac, iceberg, performance]
dependencies: []
---

# stac/iceberg: the manifest TTL could never reveal a new commit, `snapshots` rebuilt per call, and the REST branch dropped `tried`

## Problem Statement

Three small gaps found in the same pass.

1. `_loadManifests` expires its decoded manifests after `CACHE_TTL_MS` (2 minutes) and re-decodes them — from the resolver's PERMANENT slice cache. The same bytes can never show a new commit, so the TTL bought a re-decode and nothing else, while its comment claimed "a commit must not stay hidden".
2. The `snapshots` getter mapped, sorted and allocated on every call, over metadata that cannot change; a panel reads it on every render and `rowCount()`/`features()` read it per call.
3. `walkIcebergRest`'s `ICEBERG_METADATA_NOT_FOUND` carried `context: { url, status }` and no `tried`, so the list `resolveIcebergInput` had already built — the config document and the table-root attempts that led there — was dropped. AGENTS.md promises `context.tried` on that code.

## Findings

- Only the manifest files need dropping with the TTL; a data file's footer is immutable and should survive it (078).
- `walkIcebergRest` is a public function in its own right, so it cannot know what was tried before it was called.

## Proposed Solutions

**Taken:**
1. A TTL expiry now also drops the resolver's cached `.avro` sources and slices (`_dropManifestCaches`), so the re-read is a real re-read and the comment is true.
2. `snapshots` is built once into `_snapshotList`.
3. A `withTried(tried, work)` wrapper in `iceberg-input.js` adds the resolution's own list to an `ICEBERG_METADATA_NOT_FOUND` that carries none, at both REST call sites.

**Alternative for 1:** Drop the TTL entirely and say a new commit needs a re-`open()` — defensible, and rejected because the TTL is cheap once it actually works.

## Recommended Action

Keep all three.

## Acceptance Criteria

- [x] An expired manifest cache re-fetches the avro bytes, not just re-decodes them
- [x] `snapshots` is built once
- [x] A REST catalog whose namespaces cannot be read reports `context.tried` including the config document

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js` and `packages/stac/src/iceberg-input.js`. Assertions added to "a REST catalog whose namespaces cannot be read says so, naming the status".
