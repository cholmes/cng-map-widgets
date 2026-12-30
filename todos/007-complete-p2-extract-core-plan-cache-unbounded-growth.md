---
status: complete
priority: p2
issue_id: "007"
tags: [code-review, extract-core, performance]
dependencies: []
---

# extract-core: `plan-cache.js` grew unbounded (decoded footers ~8 MB each)

## Problem Statement

The plan cache in `packages/extract-core/src/plan-cache.js` had no eviction policy, so decoded footers (roughly 8 MB each) accumulated for the life of the page.

## Findings

- `packages/extract-core/src/plan-cache.js`: no `maxEntries`, no LRU, no protection against evicting an in-flight load.

## Proposed Solutions

**Taken:** Add `maxEntries: 64` with LRU eviction, and never evict an entry that has an in-flight load.

**Alternative:** Switch to a size-based (byte) budget instead of an entry-count cap — more precise, but needs each entry's decoded size tracked, which the footer objects do not currently expose cheaply.

## Recommended Action

Keep the 64-entry LRU cap; revisit a byte-based budget only if 64 entries proves wrong in practice for very large catalogs.

## Acceptance Criteria

- [x] Cache capped at 64 entries with LRU eviction
- [x] An in-flight load is never evicted

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: added `maxEntries: 64` with LRU eviction to `plan-cache.js`, with in-flight loads protected from eviction.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

