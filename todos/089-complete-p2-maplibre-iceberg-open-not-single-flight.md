---
status: complete
priority: p2
issue_id: "089"
tags: [code-review, maplibre, iceberg, leak]
dependencies: []
---

# maplibre iceberg renderer: two tables opened for one layer, and one leaked on removal

## Problem Statement

`open()` guarded only on `if (table) return table`, and `table` stays null for the whole of the first `openIcebergTable`. So any second read that started during a slow open — a `moveend`, a snapshot change, a `refresh()` — opened a SECOND table, and only the last one assigned was ever closed. And a `cancel()`/`remove()` during the open closed a `table` that was still null, while the open resolved afterwards into a dead closure and kept its reader open for ever.

## Findings

- `teardown()` cannot close what has not been assigned yet; only the open itself can.
- The local (`{ local: true, ref }`) branch has the same liveness hole, though no table of its own to close — the page owns it.

## Proposed Solutions

**Taken:** One shared in-flight promise (`opening`), returned to every caller and cleared in `finally`; `openTable()` checks `destroyed` before assigning and closes what it opened (raising `CANCELLED`, which both read paths already swallow) when the renderer died meanwhile.

**Alternative:** Assign `table` before awaiting its snapshots/schema — rejected: there is nothing to assign until `openIcebergTable` resolves.

## Recommended Action

Keep the shared promise.

## Acceptance Criteria

- [x] A read that starts during the first open shares that open
- [x] A layer removed during the open closes the table that arrives afterwards
- [x] Existing open-failure tests still pass

## Work Log

### 2026-12-30 - PR #24 review fixes

Split `open()` (single-flight) from `openTable()` (the work, with the liveness checks). Two new tests in `iceberg-renderer.test.js` drive a gated `openIcebergTable`.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
