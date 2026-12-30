---
status: complete
priority: p2
issue_id: "056"
tags: [code-review, maplibre, iceberg, leak]
dependencies: []
---

# maplibre: a dropped Iceberg table was never released from the renderer's global map

## Problem Statement

`provideIcebergTable(ref, table)` returns a disposer, and the only production caller — `iceberg-model.js`'s `add()` — discarded it. Removing a dropped-table layer therefore left the open `IcebergTable` in the renderer's module-global `PROVIDED` map for the life of the page, holding its reader and its `File` handles. A table that was offered by a drop and never added was never closed at all.

## Findings

- `add()` called `provideIcebergTable(spec.source.ref, entry.table)` and threw the return value away.
- The renderer deliberately never closes a table it did not open (`if (!localRef) table?.close?.()`): the page owns a dropped table, so releasing it is the model's job.
- `state.tables` (which holds a dropped `entry.table`) is replaced on the next resolve or drop and cleared after a successful add, with nothing closing the tables that were in it.

## Proposed Solutions

**Taken:** The model holds `{ forget, table }` per layer id in a `provided` map. `syncLayers()` already detects a layer that has left the manager's list; that is where `releaseProvided(id)` runs — it calls the disposer and closes the table. `discardUnaddedTables()` closes offered-but-never-added tables when `state.tables` is replaced (resolve, drop) or cleared (a successful add) and on `destroy()`. `destroy()` deliberately leaves `provided` alone: a control removed from the map does not take its layers off it, and those layers are still drawing from their tables.

**Alternative:** Release only from the model's own `remove(layerId)` — rejected: the layer panel's own remove button goes through `manager.remove` directly and would still leak.

**Alternative:** Have the renderer close a provided table on `remove()` — rejected: it would close a table the page may be drawing elsewhere, which is the documented reason it does not.

## Recommended Action

Keep the model-side ownership. A host calling `provideIcebergTable` itself must keep the disposer, which the README now says.

## Acceptance Criteria

- [x] Removing a dropped layer forgets the table and closes it
- [x] A dropped table that is offered and never added is closed when the panel moves on, and on `destroy()`
- [x] An add that fails forgets the table but leaves it open for a retry
- [x] Tests cover all three

## Work Log

### 2026-12-30 - PR #24 review fixes

Added `provided`/`releaseProvided`/`discardUnaddedTables` to `iceberg-model.js`, wired into `syncLayers`, `add`, `resolve`, `drop` and `destroy`. Three new tests in `iceberg-model.test.js`; README now states that the disposer is the caller's to keep.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
