---
status: complete
priority: p2
issue_id: "072"
tags: [code-review, stac, iceberg, correctness]
dependencies: []
---

# stac/iceberg-asset: a 64-bit snapshot id already rounded by `JSON.parse` was accepted as a pin

## Problem Statement

`snapshotIdOf` accepted any `Number.isInteger(value)`, which is true of a 64-bit snapshot id that `JSON.parse` has already rounded (`7026158470797148354` → `7026158470797148000`, AGENTS.md pitfall 14). Stringifying that puts a fabricated id on the LayerSpec; `resolveSnapshotId` cannot find it, so it quietly reads the CURRENT snapshot while the layer, the panel and the saved stack all claim a pin.

## Findings

- A STAC collection document is fetched and parsed with ordinary `JSON.parse`, so `iceberg:current_snapshot_id` written as a bare JSON number is rounded before this function ever sees it. The rounding is silent and the result is a plausible integer.
- The honest answer already exists: `null` means "no pin", which reads the current snapshot and says nothing false.

## Proposed Solutions

**Taken:** Require `Number.isSafeInteger(value) && value >= 0` for a number (and `>= 0n` for a BigInt). Anything else is null — the same current snapshot, reached honestly.

**Alternative:** Round-trip the collection document through icebird's `parseIcebergJson` — rejected here: `iceberg-asset.js` deliberately fetches nothing and imports no reader, because `layersFromCollection` runs it over thousands of collections. Publishers should write the id as a STRING, which this already accepts in full.

## Recommended Action

Keep the fix. Raise the string form with the Portolan STAC Iceberg extension so publishers stop writing bare numbers.

## Acceptance Criteria

- [x] An unsafe integer yields `null`, not a fabricated id
- [x] A negative number yields `null`
- [x] A BigInt past the safe range is still carried in full
- [x] Test table in `iceberg-asset.test.js` covers all three

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-asset.js`; three cases added to the existing table-driven test.
