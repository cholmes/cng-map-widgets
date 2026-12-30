---
status: complete
priority: p3
issue_id: "058"
tags: [code-review, maplibre, iceberg, cleanup]
dependencies: []
---

# maplibre iceberg: four pieces of dead code and duplication

## Problem Statement

Four small cleanups in the Iceberg panel and model, each verified by grep before removal:

1. `iceberg-control.js`: `active.note ?? (active.error ? '' : '')` — both branches are `''`.
2. `iceberg-model.js`: `reader()` was a pass-through around `loadIcebergReader()`.
3. `iceberg-model.js`: `state.adding` was written in `add()` and read by nothing — the control does not render it; only a test's base-state snapshot named it.
4. `icebergSpecFromTable`: the local and URL branches duplicated ~10 source-spread lines and called `copyOf(options)` twice per branch.

## Findings

- `grep -rn "\badding\b" packages/maplibre/src packages/maplibre/test examples/iceberg-viewer` found `state.adding` only in the model's own writes and in `iceberg-model.test.js`'s `baseState` literal.
- `copyOf` builds a fresh object, so calling it twice per branch produced two objects per spec and a second chance for them to disagree.

## Proposed Solutions

**Taken:** `active.note ?? ''`; `loadIcebergReader()` inlined at both call sites; `state.adding` removed and the test's snapshot updated; one `shared` source-options object built once (with `copyOf` called once) and spread by both branches.

**Alternative:** Keep `state.adding` and render it in the panel as a busy state — rejected: the panel already has `_setBusy`, driven by the control's own await, and a second busy flag on the model is a second source of truth.

## Recommended Action

Keep the cleanups.

## Acceptance Criteria

- [x] All four removed/merged
- [x] `icebergSpecFromTable` still produces identical specs for both branches (existing tests unchanged and passing)

## Work Log

### 2026-12-30 - PR #24 review fixes

Applied all four; updated `baseState` in `iceberg-model.test.js`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
