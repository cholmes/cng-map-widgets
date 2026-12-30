---
status: complete
priority: p3
issue_id: "079"
tags: [code-review, stac, iceberg, memory]
dependencies: []
---

# stac/iceberg: `close()` left the resolver holding every manifest's bytes, and `_closed` was never read

## Problem Statement

`close()` cleared `_manifests` and `_transforms`, but `instrumentedResolver` closed over its own `sources`/`slices` maps — each holding a whole decoded `.avro` manifest — which nothing could reach. A closed table therefore kept pinning every manifest it had read. `this._closed` was written and never read by anything, so it documented an intention the class did not have.

## Findings

- A manifest file is cached WHOLE (the avro-deflate patch reads it in full), so this is real retention, not a few KB.
- The caches are also what the manifest TTL and the footer memo need to be able to invalidate (see 078, 081).

## Proposed Solutions

**Taken:** The caches are constructed outside `instrumentedResolver` and handed in, so the table holds them as `_caches` and `close()` clears them along with the manifests, the footers and the transforms. `_closed` is now exposed as a `closed` getter, and the doc comment states plainly that a read after `close()` still works and simply pays again.

**Alternative:** Refuse reads after `close()` — rejected: `IcebergControl` and the copy path both re-read a table a panel has closed and reopened, and turning that into an error is a behaviour change nothing asked for.

## Recommended Action

Keep.

## Acceptance Criteria

- [x] `close()` clears the resolver's caches and the footer memo
- [x] `closed` is readable
- [x] A read after `close()` works and re-fetches

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`.
