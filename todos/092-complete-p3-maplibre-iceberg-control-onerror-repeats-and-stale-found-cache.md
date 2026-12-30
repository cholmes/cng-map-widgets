---
status: complete
priority: p3
issue_id: "092"
tags: [code-review, maplibre, iceberg, a11y]
dependencies: []
---

# IcebergControl: onError fired on every render, and onRemove left the found-list cache set

## Problem Statement

Two panel-lifecycle bugs:

1. `_render()` called `this._options.onError?.(state.error)` whenever the state still carried an error — and the panel re-renders on every model emit, so one failure was reported to the host again on every `moveend`, every ticked box and every snapshot change.
2. `onRemove()` tore down the DOM but left `_foundKey` and `_boxes` set. A control re-added with a SHARED model (the `model` option) renders into a fresh, empty list, and a `_foundKey` matching the state's tables made the rebuild skip: "N tables found" over an empty list, every checkbox detached.

## Findings

- `_foundKey` is reset by `_render()` when there is nothing to show (`if (!showFound) this._foundKey = null`), which is exactly why it survives a removal taken while a list IS showing.
- Both are only reachable in a browser; the panel has no unit-test DOM in this package by design (see the header of `iceberg-control.test.js`), so these are pinned by `examples/iceberg-viewer/verify.mjs` rather than by a unit test.

## Proposed Solutions

**Taken:** A `_reportedError` field — `onError` fires only on a transition — and `onRemove()` resets `_foundKey`, `_boxes` and `_reportedError`. All three are initialized in the constructor.

**Alternative:** Debounce `onError` — rejected: the host wants one call per error, not one per interval.

## Recommended Action

Keep both. Add a browser check for the re-add-with-shared-model case if that arrangement is ever used by an example.

## Acceptance Criteria

- [x] `onError` fires once per error, not once per render
- [x] `onRemove` leaves no found-list cache behind
- [ ] Browser check for the shared-model re-add (not written: no example uses it yet)

## Work Log

### 2026-12-30 - PR #24 review fixes

Applied both in `iceberg-control.js`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
