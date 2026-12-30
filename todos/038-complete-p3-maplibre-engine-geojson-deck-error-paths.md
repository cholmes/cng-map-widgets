---
status: complete
priority: p3
issue_id: "038"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre engine: geojson error path, deck support check, and five other small bugs

## Problem Statement

Six small-impact engine bugs: a geojson `source.url` had no error path at all; `deckSupport()` was never consulted before using the deck overlay; `move()` with a non-number threw unhelpfully; `setDeckModules()` could be called a second time with unclear effect; `setTopLayers` did not respect owner order; and sprite/glyphs could be dropped silently.

## Findings

- geojson `source.url`: no error path (now fetched, reporting `LAYER_LOAD_FAILED`; added an optional renderer `cancel()` hook).
- `deckSupport()` never consulted (now gates with `LAYER_UNSUPPORTED` without WebGL2).
- `move()` with a non-number.
- A second `setDeckModules()` call.
- `setTopLayers` owner order.
- Sprite/glyphs dropped silently.

## Proposed Solutions

**Taken:** Fix all six as one batch, including a new optional renderer `cancel()` hook for the geojson fetch path.

**Alternative:** Land the `deckSupport()` gate alone as the highest-severity item and defer the rest — rejected given the batch was already touching this file.

## Recommended Action

Keep the combined fix.

## Acceptance Criteria

- [x] All six sub-issues have regression coverage
- [x] geojson `source.url` failures report `LAYER_LOAD_FAILED`

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with tests that failed first: geojson `source.url` is now fetched with a `LAYER_LOAD_FAILED` error path and an optional renderer `cancel()` hook; `deckSupport()` now gates with `LAYER_UNSUPPORTED` without WebGL2; and `move()`, `setDeckModules()`, `setTopLayers` owner order, and silent sprite/glyph drops were also fixed.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

