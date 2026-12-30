---
status: complete
priority: p2
issue_id: "060"
tags: [code-review, spec, iceberg, validation]
dependencies: []
---

# spec: an iceberg LayerSpec's `source.copy` was never validated

## Problem Statement

`SOURCE_CHECKS.iceberg` in `packages/spec/src/layer.js` checked `url`/`ref`/`snapshotId`/`geometryColumn`/`fields`/`maxFeatures`/`maxBytes`/`followView` — but not `copy`, which the renderer consumes and AGENTS.md recipe 10 documents as `true | { budget, maxRows }`. A spec saying `copy: 'yes-please'` passed validation, and the layer then took the ordinary re-read path with no complaint anywhere.

## Findings

- `packages/spec/src/layer.js`, `SOURCE_CHECKS.iceberg`: no `copy` branch at all.
- The value is truthy to a reader, so nothing downstream raises; the only symptom is a working copy that silently is not there.

## Proposed Solutions

**Taken:** A `copy` branch accepting `true`, `false`/absent, or an object whose optional `budget` and `maxRows` are positive whole numbers; anything else is `LAYER_INVALID` with `context.field` of `source.copy` / `source.copy.budget` / `source.copy.maxRows`, matching the sibling checks.

**Alternative:** Coerce a bad value to `false`. Rejected: silently discarding what the spec asked for is the defect, not the cure.

## Recommended Action

Keep the whole-number rule (`Number.isInteger` also refuses `Infinity`, which cannot survive a JSON round trip).

## Acceptance Criteria

- [x] `copy: true`, `copy: false`, absent, and `{ budget, maxRows }` all validate
- [x] A string, an array, a zero/fractional/infinite rail are each refused, naming the field
- [x] Cases added to `packages/spec/test/layer.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes

Added the branch and six test cases; `npm test` green.
