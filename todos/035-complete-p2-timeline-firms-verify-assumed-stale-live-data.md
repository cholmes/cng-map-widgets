---
status: complete
priority: p2
issue_id: "035"
tags: [code-review, timeline, correctness]
dependencies: []
---

# test: `examples/timeline-firms/verify.mjs` assumed the rolling-week file is always current

## Problem Statement

The verify script for the FIRMS timeline example assumed the published rolling-week file is always the current one, and failed whenever live data happened to be stale at run time, rather than testing the actual behavior the example demonstrates.

## Findings

- `examples/timeline-firms/verify.mjs`: assertion coupled to live data freshness instead of to the ownership/precedence rule being demonstrated.

## Proposed Solutions

**Taken:** Rewrite the check to test the ownership rule directly; precedence confirmed correct once decoupled from data freshness.

**Alternative:** Mock the FIRMS source entirely for this test — rejected since the verify suite's stated purpose is to run against live published data.

## Recommended Action

Keep the ownership-rule-based assertion.

## Acceptance Criteria

- [x] Verify script no longer fails on stale (but otherwise valid) live data
- [x] Ownership/precedence rule is asserted directly

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `examples/timeline-firms/verify.mjs` now tests the ownership rule directly instead of assuming the rolling-week file is current, and confirmed precedence is correct.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

