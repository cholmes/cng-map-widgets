---
status: pending
priority: p3
issue_id: "044"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: declared time columns are reconciled against the first part only

## Problem Statement

Finding 006's reconciliation of declared time metadata against the real footer schema only checks the first part of a dataset. A mixed-schema partition set still fails whenever a later part lacks the declared time column, though that failure is now non-retryable and names the column.

## Findings

- Time-column reconciliation (see finding 006) checks only the first part's footer, not every part in a hive/partitioned dataset.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Reconcile against every part's footer up front at plan time — more correct, but adds a footer read per part before any data read begins, which is a real latency cost for large partition sets.

## Recommended Action

Decide whether to pay the per-part footer-read cost at plan time, or accept a late, per-part failure (now at least non-retryable and well-named) as the long-term behavior.

## Acceptance Criteria

- [ ] Decision made on full-partition-set reconciliation vs. late per-part failure
- [ ] Behavior documented either way in the package README

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: the first-part-only reconciliation remains; a mixed-schema partition set still fails at that part's read, though the failure is now non-retryable and names the column.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

