---
status: complete
priority: p2
issue_id: "091"
tags: [code-review, maplibre, iceberg]
dependencies: []
---

# maplibre iceberg model: drop() had no supersede guard, so a slow catalog walk landed on top of it

## Problem Statement

`resolve()` has an `AbortController` and re-checks after every await; `drop()` had neither. It wrote `state.tables`/`selected`/`status` unconditionally, so a catalog walk still running when a folder was dropped resolved afterwards and replaced the dropped table with tables from a URL nobody had asked about any more. Two drops raced each other the same way, and the loser's opened table was dropped on the floor unclosed.

## Findings

- A drop and a resolve answer the same question — "what tables is the panel offering?" — so they must supersede each other, not just themselves.
- `drop()` delegates to `resolve()` for a dragged link and for a dropped STAC document; that call legitimately takes the state over from the drop's own controller.

## Proposed Solutions

**Taken:** One `resolving` controller for both, claimed through `startWork()` and tested through `stale(controller)` (aborted, destroyed, or no longer the current one) after every await in both methods. A superseded drop closes the table it had already opened.

**Alternative:** A second `dropping` controller — rejected: two controllers cannot express "whichever started last wins" without cross-aborting anyway, which is one controller with extra steps.

## Recommended Action

Keep the single controller.

## Acceptance Criteria

- [x] A drop supersedes a resolve in flight, which then writes nothing
- [x] A drop superseded by another drop writes nothing and closes what it opened
- [x] Existing drop tests (link, STAC document, folder, unusable) unchanged and passing

## Work Log

### 2026-12-30 - PR #24 review fixes

Added `startWork()`/`stale()` and used them in both `resolve()` and `drop()`; two new tests in `iceberg-model.test.js`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
