---
status: complete
priority: p2
issue_id: "026"
tags: [code-review, maplibre, performance]
dependencies: []
---

# maplibre: search controls destroyed and rebuilt the whole result list every batch

## Problem Statement

The search controls destroyed and rebuilt the entire result list DOM on every batch of results, losing focus, stale hover state, and page scroll position each time.

## Findings

- search controls: no reconciliation by result id between batches; the full list was torn down and recreated.

## Proposed Solutions

**Taken:** Reconcile the list by id, use delegated hover handling, and preserve the list's `scrollTop` across updates.

**Alternative:** Keep the destroy/rebuild approach but snapshot and restore scroll/focus/hover afterward — rejected as more fragile than true reconciliation and still re-creates every DOM node.

## Recommended Action

Keep the id-reconciled list.

## Acceptance Criteria

- [x] List updates reconcile by id instead of destroying/rebuilding
- [x] Scroll position and hover survive a batch update

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: search controls now reconcile the result list by id with delegated hover handling and preserved `scrollTop`, instead of destroying and rebuilding on every batch.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

