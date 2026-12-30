---
status: complete
priority: p2
issue_id: "083"
tags: [code-review, stac, iceberg, correctness]
dependencies: ["061"]
---

# stac: a dropped metadata file recognised by its CONTENTS lost its text

## Problem Statement

A 64-bit Iceberg snapshot id is a bare JSON number and `JSON.parse` rounds it (AGENTS.md pitfall 14), so `localIcebergSource` keeps the metadata file's raw **text** and `openIcebergTableWith` prefers it, parsing through icebird's BigInt-preserving `parseIcebergJson`. But `classifyLocalDrop`'s `chose: 'contents'` path — a `.json` that is table metadata under some other name — returned only the parsed `doc`, so `metadataText` stayed `null` and the rounded ids were what the table got: `current-snapshot-id` 7026158470797148354 became 7026158470797148000, and time travel asked for a snapshot that does not exist.

## Findings

- `packages/stac/src/iceberg-local.js` ~273 (the contents branch) and ~397–413 (`metadataText` only set on the by-name branch).
- Silent: the table opens, draws, and lists snapshots; only the pin is wrong.

## Proposed Solutions

**Taken:** `classifyLocalDrop` carries `text` beside `doc` on both contents branches (the shape test and the sibling classifier), and `localIcebergSource` seeds `metadataText` from `drop.text`.

**Alternative:** Re-read the file in `localIcebergSource`. Rejected: the text is already in hand.

## Acceptance Criteria

- [x] `source.metadataText` is the file's own bytes for a drop recognised by contents
- [x] Test uses an id past the safe integer range and shows `JSON.parse` losing it

## Work Log

### 2026-12-30 — PR #24 review fixes

Fixed alongside todo 061 (same function).
