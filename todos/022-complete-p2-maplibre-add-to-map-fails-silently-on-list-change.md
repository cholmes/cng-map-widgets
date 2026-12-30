---
status: complete
priority: p2
issue_id: "022"
tags: [code-review, maplibre, correctness]
dependencies: []
---

# maplibre: "Add to map" failed silently when the result list changed mid-add

## Problem Statement

In the catalog and imagery search controls, clicking "Add to map" and having the result list change (e.g. a new search superseding it) before the add finished caused the add to fail with no feedback to the user.

## Findings

- catalog/imagery controls: a result that became orphaned mid-add produced no user-visible outcome.

## Proposed Solutions

**Taken:** Show an orphan note in the status line naming the item's title when this happens.

**Alternative:** Cancel the add outright when the list changes — rejected because the add may still be valid and worth completing even if the list has moved on.

## Recommended Action

Keep the orphan-note fix.

## Acceptance Criteria

- [x] An orphaned mid-add surfaces a status-line note naming the item

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: catalog/imagery controls now show an orphan note in the status line with the item's title instead of failing silently.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

