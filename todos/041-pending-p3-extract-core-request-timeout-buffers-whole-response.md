---
status: pending
priority: p3
issue_id: "041"
tags: [code-review, extract-core, performance]
dependencies: []
---

# extract-core: `withRequestTimeout` buffers each whole response

## Problem Statement

`withRequestTimeout` buffers each whole response and re-wraps it, creating extra copies under the default 12 concurrent reads. This adds memory pressure proportional to row-group size times concurrency, without actually bounding how long a stalled stream can run.

## Findings

- `withRequestTimeout`: buffers the entire response body before re-wrapping it, rather than enforcing a timeout on the stream as it arrives.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** A streaming stall timer that aborts on inactivity rather than a total-response timeout would avoid the extra buffering copy.

## Recommended Action

Implement a streaming stall timer in `withRequestTimeout` before current row-group sizes grow enough to make the extra copies matter in practice.

## Acceptance Criteria

- [ ] A streaming stall timer replaces the whole-response buffering
- [ ] Memory overhead under 12 concurrent reads measured before/after

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: needs a streaming stall timer; assessed as low impact at current row-group sizes, so not blocking release.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

