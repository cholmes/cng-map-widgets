---
status: pending
priority: p3
issue_id: "043"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: `queryRows` reports `truncated: true` when exactly `limit` rows exist

## Problem Statement

`queryRows` reports `truncated: true` whenever exactly `limit` rows exist, even when there is no actual next row beyond the limit — overstating truncation in the boundary case.

## Findings

- `queryRows`: `truncated` flag set to `true` purely from reaching `limit`, not from confirming a row exists beyond it.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Fetch one extra row past `limit` to confirm truncation before reporting it — more accurate, but needs an engine-level signal this package does not currently have.

## Recommended Action

Add the engine signal needed to distinguish "exactly limit rows" from "more than limit rows" before changing `truncated`'s semantics.

## Acceptance Criteria

- [ ] Engine exposes a signal for rows beyond `limit`
- [ ] `truncated` is accurate at the exact-limit boundary

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: the current behavior is consistent with `download()`'s own truncation semantics, and fixing it needs an engine signal not yet available.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

