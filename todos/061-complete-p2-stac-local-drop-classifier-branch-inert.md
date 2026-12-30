---
status: complete
priority: p2
issue_id: "061"
tags: [code-review, stac, iceberg, dead-code]
dependencies: []
---

# stac: classifyLocalDrop's classifier branch compared a string to `.kind`

## Problem Statement

`classifyLocalDrop` (`packages/stac/src/iceberg-local.js`) consulted its sibling `classifyIcebergDocument`, which returns a plain **string** (`'table' | 'collection' | 'catalog' | 'rest-config' | null`), but tested `seen?.kind === 'table'` and friends. Every branch was therefore unreachable and the regex fallback below did all the work — so a document only the classifier recognises (a STAC 1.0 collection with no `type` and no `links`; an Iceberg REST config) was reported as "neither Iceberg table metadata nor a STAC document".

## Findings

- `packages/stac/src/iceberg-local.js` ~279–289 (before the fix): `seen?.kind` on a string is always `undefined`.
- `packages/stac/src/iceberg-input.js` `classifyIcebergDocument`: returns the bare string.

## Proposed Solutions

**Taken:** Compare the strings. `'table'` → `metadata-file`; `'collection'`/`'catalog'` → `stac` with `stac: seen`; `'rest-config'` → `unknown` with a reason saying a REST catalog has to be opened by its URL, because a dropped copy carries no endpoint to walk from. The regex fallback is kept for the classifier being absent, throwing, or returning `null`.

**Alternative:** Delete the branch and keep only the shape test. Rejected: it is the only thing that recognises a STAC 1.0 collection with no `type`.

## Recommended Action

None outstanding.

## Acceptance Criteria

- [x] The classifier path decides a case the regex fallback gets wrong (no `type`, no `links`)
- [x] A REST config is reported as unknown, with a reason naming what is missing
- [x] Tests in `packages/stac/test/iceberg-local.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes

Fixed with two tests, one of which fails on the regex fallback alone.
