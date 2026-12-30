---
status: complete
priority: p3
issue_id: "080"
tags: [code-review, stac, iceberg, correctness]
dependencies: []
---

# stac/iceberg: `current-snapshot-id: -1` reached `BigInt('-1')` instead of reading as an empty table

## Problem Statement

The Iceberg spec writes `current-snapshot-id: -1` for a v1 table that has no snapshot at all. `currentSnapshotId` stringified it as `'-1'`, and since every read resolves to that value when no snapshot is pinned, `_loadManifests` reached `BigInt('-1')` and asked the manifests for a snapshot that cannot exist.

## Findings

- `resolveSnapshotId(-1)` was already safe (its `/^\d+$/` test rejects it and falls back) — but it falls back TO `currentSnapshotId`, which was the broken value.
- An empty table is a normal state for a catalog being built, which is the same situation `ICEBERG_READ_FAILED`'s 404 message exists for.

## Proposed Solutions

**Taken:** `currentSnapshotId` returns null for anything that is not a string of digits, which covers `-1` and any other sentinel a writer invents.

**Alternative:** Special-case `-1` — rejected: the digits test is the rule the rest of the class already uses for a snapshot id.

## Recommended Action

Keep.

## Acceptance Criteria

- [x] A v1 table with `-1` reports `currentSnapshotId: null`, no snapshots and `rowCount: null`
- [x] `files()` and `features()` return empty rather than throwing
- [x] Test

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`. Test: "a v1 table whose current-snapshot-id is -1 reads as an empty table, not a crash".
