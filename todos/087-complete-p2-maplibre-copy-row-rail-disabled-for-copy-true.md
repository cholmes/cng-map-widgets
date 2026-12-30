---
status: complete
priority: p2
issue_id: "087"
tags: [code-review, maplibre, iceberg, performance]
dependencies: []
---

# maplibre iceberg renderer: `copy: true` turned the first-fill row rail off

## Problem Statement

`fillCopy` read the row rail as `copyOptions.maxRows ?? Infinity`. `copyOptionsFrom(true)` returns `{}`, so for `copy: true` — the common case, and what `IcebergControl` writes — the rail was `Infinity`: `firstDefinition()` then returned `{}` for every table, and a 58-million-row table that declares its row count was taken as a copy of the WHOLE table rather than of the view, spending both rails on an arbitrary first slice.

A second bug on the same line: `firstDefinition()` consulted `read.rowCount`, and `readOptionsFrom` never sets one, so `source.rowCount` was never read at all — only the open table's snapshot summary was.

## Findings

- `fillWorkingCopy` clamps to `COPY_MAX_ROWS` (500,000) regardless, so the copy was never unbounded in fact; what was wrong was the DECISION above it, which is what picks "whole table" over "this view".
- `readOptionsFrom` describes a read (limit, fields, geometryColumn, maxBytes) and has no row count; `state.rowCount` is where the spec's own `source.rowCount` lands.

## Proposed Solutions

**Taken:** A `rowRail()` helper: the spec's `maxRows` when given, else the engine's own `COPY_MAX_ROWS` (read off the lazily-loaded copy module, so no static import), else `Infinity`. `firstDefinition()` reads `state.rowCount` instead of `read.rowCount`.

**Alternative:** Import `COPY_MAX_ROWS` statically from `@cngeo/extract-core` — rejected: this package loads the engine lazily on purpose, and a static import would pull it onto every page.

**Alternative:** Hard-code 500,000 here — rejected: two copies of one number that must agree.

## Recommended Action

Keep `rowRail()`. If the engine's default changes, both the decision and the clamp follow it.

## Acceptance Criteria

- [x] `copy: true` on a table over the engine rail copies the VIEW, not the table
- [x] `copy: true` on a table under it still copies the whole table
- [x] `source.rowCount` is consulted

## Work Log

### 2026-12-30 - PR #24 review fixes

Added `rowRail()`, used it in `fillCopy` and `firstDefinition`, and switched to `state.rowCount`. New test in `iceberg-copy.test.js` drives both sides of the rail with `copy: true`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
