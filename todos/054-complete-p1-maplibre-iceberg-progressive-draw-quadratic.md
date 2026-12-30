---
status: complete
priority: p1
issue_id: "054"
tags: [code-review, maplibre, performance, iceberg]
dependencies: []
---

# maplibre iceberg renderer: the progressive draw was quadratic in the features read

## Problem Statement

Both read paths in `renderers/iceberg.js` drew on every batch: `drawn.push(...batch); setData(drawn)`. Each `setData` hands MapLibre the WHOLE growing FeatureCollection, which it re-serializes and re-indexes, so the cost of a read was O(files x features) in the renderer rather than O(features) — a table of many small files spent more time re-indexing than reading.

## Findings

- Read path: `onFeatures` called `setData(drawn)` per batch (one batch per data file).
- Copy path: the `read` wrapper around the `CopySource` did the same per engine batch.
- The progressive draw exists so a long read does not look broken; one frame every so often serves that purpose exactly as well.

## Proposed Solutions

**Taken:** A `DRAW_THROTTLE_MS` (200 ms) timestamp check — `drawProgress(features)` draws only if that long has passed since the last draw; `lastDraw` is reset at the start of every read/fill so the first batch always draws. The final `setData` (the read's own result, and `redraw()` at the end of a fill) is never throttled, so nothing read is left undrawn. `onFeatures`/`onBatch` semantics and `state.progress`/`emit()` per batch are unchanged.

**Alternative:** A trailing-edge timer (`setTimeout`) so a long pause after a skipped batch still paints — rejected for now: it adds a timer to cancel on every teardown path for a frame the guaranteed final draw already covers, and this module is deliberately testable headless with no rAF/timer clock.

## Recommended Action

Keep the timestamp throttle. Revisit a trailing timer only if a real table shows a visible stall between the last skipped batch and the result.

## Acceptance Criteria

- [x] At most one mid-stream `setData` per throttle window
- [x] The result's own `setData` always runs, with every feature read
- [x] Batch callbacks and progress emission are unchanged
- [x] Test: five synchronous batches produce one mid-stream draw plus the result

## Work Log

### 2026-12-30 - PR #24 review fixes

Added `DRAW_THROTTLE_MS` + `drawProgress()` and used it on both paths. New test in `packages/maplibre/test/iceberg-renderer.test.js` counts draws by replacing the source's `setData`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
