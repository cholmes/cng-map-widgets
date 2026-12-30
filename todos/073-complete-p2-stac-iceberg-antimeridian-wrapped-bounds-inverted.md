---
status: complete
priority: p2
issue_id: "073"
tags: [code-review, stac, iceberg, correctness, antimeridian]
dependencies: []
---

# stac/iceberg: an antimeridian-wrapped bound was inverted into its complement at three levels

## Problem Statement

Iceberg v3 and Parquet both define `lower.x > upper.x` (resp. `xmin > xmax`) as a bound that WRAPS THE ANTIMERIDIAN — a file or row group holding features at both 179°E and 179°W. All three pruning levels normalised it with `Math.min`/`Math.max`, which turns it into the box's complement: everything EXCEPT the data. A view of Fiji or Chukotka therefore pruned away exactly the files and groups that held the view, and reported `complete: true`. A wrapped view box (`w > e`, which is what a map hands over across the dateline) was mis-compared the same way at every level, including per-row.

## Findings

- `files()`: `[Math.min(lower[0], upper[0]), …, Math.max(lower[0], upper[0]), …]`.
- `rowRangesForBbox`: the `usable` test checked finiteness only, so a wrapped `GeospatialStatistics` box was compared as an ordinary one.
- `extent()`: unions the file boxes, so it inherited whichever complement they carried.
- `features()`: a wrapped VIEW bbox reached `boxesIntersect` and `bboxToCrs` untouched. For a lon/lat table (no transform at all) that is a flat wrong answer per file, per group and per row.

## Proposed Solutions

**Taken:** Conservative keep at every level, matching the file's other "cannot rule out → keep" rules.
- a wrapped manifest bound gives `bbox: null` (unprunable; latitude is still normalised, since it never wraps) — new exported `boundsToBox`;
- a wrapped row-group bbox is `usable: false`, so the group is kept;
- `extent()` can no longer see a wrapped bound, and says so in a comment;
- a wrapped VIEW bbox is widened to `[-180, s, 180, n]` by a new `unwrapViewBbox` in `iceberg-crs.js` before anything compares it — narrowed by latitude only, never wrongly. `outline()` carries a comment saying why it need not handle the wrap itself.

**Alternative:** Split a wrapped box into two and test both — more pruning, and correct; rejected for now because every box in this file is single and the two-box form would have to thread through `boxesIntersect`, `projectBox`, `bboxToCrs` and the row-level test. Worth doing if dateline-spanning tables turn out to be common.

## Recommended Action

Keep the conservative fix. Revisit the two-box split if a real table is measurably under-pruned across the dateline.

## Acceptance Criteria

- [x] A wrapped manifest bound keeps the file (`bbox: null`) and the features in view are drawn
- [x] A wrapped row-group bbox keeps the group
- [x] `extent()` never emits a complement
- [x] A `w > e` view prunes by latitude only
- [x] A test at each level

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js` and `iceberg-crs.js`. Tests: "files: a bound whose x wraps the antimeridian is kept unprunable, not inverted", "rowRangesForBbox: a row group whose x bound wraps the antimeridian is kept", "features: a view that crosses the antimeridian prunes by latitude, never by its complement", "unwrapViewBbox: …". The existing swapped-bounds test was rewritten as a latitude-only case, since x is no longer normalised.
