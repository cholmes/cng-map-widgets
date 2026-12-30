---
status: complete
priority: p2
issue_id: "066"
tags: [code-review, docs, iceberg]
dependencies: []
---

# docs: "maxBytes: Infinity turns it off" was true of one path out of three

## Problem Statement

AGENTS.md pitfall 18 ended "`maxBytes: Infinity` turns it off", with no qualification. It is true of `table.features({ maxBytes: Infinity })` and of nothing else: `validateLayerSpec` refuses a non-finite `source.maxBytes` (rightly — `Infinity` does not survive a JSON round trip), and `createIcebergModel`/`IcebergControl` gate the option behind `Number.isFinite`, so a non-finite value is dropped without a word and the default budget applies.

## Findings

- `packages/spec/src/layer.js` `SOURCE_CHECKS.iceberg`: `Number.isFinite(n)` or `LAYER_INVALID`.
- `packages/maplibre/src/iceberg-model.js` lines 73 and 103: `...(Number.isFinite(options.maxBytes) ? { maxBytes } : {})`.

## Proposed Solutions

**Taken:** Say the off switch is the reader call only, name both places that refuse or drop it, and point at a very large finite number as the workaround on those paths. The validator is deliberately left alone.

**Alternative:** Let the spec carry `null` for "no budget". Possible later; it is an API change, not a docs fix.

## Acceptance Criteria

- [x] AGENTS.md pitfall 18 names the one path where `Infinity` works
- [x] The spec validator is unchanged

## Work Log

### 2026-12-30 — PR #24 review fixes

Docs only.
