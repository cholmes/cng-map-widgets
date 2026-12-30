---
status: complete
priority: p1
issue_id: "068"
tags: [code-review, stac, iceberg, correctness]
dependencies: []
---

# stac/iceberg: a pre-v3 table's truncated WKB bounds were decoded as float64 coordinates

## Problem Statement

`IcebergTable.files()` decoded each manifest entry's `lower_bounds`/`upper_bounds` with `decodeGeoBound` for ANY primary geometry column, including a pre-v3 table's `binary` column that `schema()` only guessed was WKB (`encoding: 'wkb'`). Iceberg truncates a binary column's bounds as BYTES, so those 16 bytes are the head of a WKB blob, not two little-endian float64s. Decoding them yields denormals near zero, which silently produced a wrong answer three ways: every file's `bbox` landed at 0/0; `features({ bbox })` pruned every file away and reported `complete: true` with no features; and `extent()` framed the map on the Gulf of Guinea.

## Findings

- `files()` guarded only on `geometry?.id == null`, never on `geometry.encoding`.
- `extent()` reduces the same boxes, so it inherited the same garbage.
- The conservative path for an unreadable bound already existed: `decodeGeoBound` returns null and the file is kept, unprunable.

## Proposed Solutions

**Taken:** Decode manifest geo bounds only when `geometry.encoding === 'native'` (a real v3 geo type). A WKB-guessed column reports `bbox: null`, which the existing "cannot rule out → keep" rules handle everywhere downstream.

**Alternative:** Sniff the bound bytes for a WKB header and skip them — rejected: a truncated bound can be any prefix, and a heuristic that is right most of the time is exactly the failure mode here.

## Recommended Action

Keep the fix. If Iceberg ever defines geometry bounds for a binary column, gate on that declaration rather than on the guess.

## Acceptance Criteria

- [x] A pre-v3 WKB column reports `bbox: null` per file and `extent() === null`
- [x] A native v3 geo type is unchanged
- [x] Regression test with a stubbed v2 table whose bounds are WKB bytes

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js` (`files()`, new exported `boundsToBox`). Test: "files: a pre-v3 WKB column publishes no usable bounds, and none are invented".
