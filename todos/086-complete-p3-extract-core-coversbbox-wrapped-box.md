---
status: complete
priority: p3
issue_id: "086"
tags: [code-review, extract-core, working-copy, antimeridian]
dependencies: []
---

# extract-core: a wrapped question box was answered against unsigned comparisons

## Problem Statement

`coversBbox` compares the question box with `bboxIntersectsAny` and `bboxContains`, both of which assume the unsigned form (`w <= e`) that `Area.bboxes` keeps. `Area.bbox` keeps the SIGNED, antimeridian-wrapping form (AGENTS.md pitfall 6), and `a[0] <= b[2] && a[2] >= b[0]` is simply false for one — so a box spanning the Pacific over a copy of Fiji came back OUTSIDE, which is as much of a promise ("this copy holds none of those rows") as INSIDE is.

## Findings

- `packages/extract-core/src/working-copy.js` ~573–579.
- `coversArea` was never affected: it folds per-box answers over `area.bboxes`, which are already split.

## Proposed Solutions

**Taken:** Split a wrapped box at ±180 and fold the two answers the way `coversArea` does — both INSIDE is INSIDE, both OUTSIDE is OUTSIDE, anything else PARTIAL. A wrapped box can then still earn INSIDE against a copy of the whole table, which is correct, and never earns it on a half the copy does not hold.

**Alternative:** Refuse a signed box. Rejected: callers hand `Area.bbox` in, and a coverage question is not the place to fail.

## Acceptance Criteria

- [x] A wrapped box over a complete unbounded copy is INSIDE
- [x] A wrapped box half outside a bounded copy is PARTIAL, not OUTSIDE
- [x] A wrapped box nowhere near the copy is still OUTSIDE
- [x] Test in `packages/extract-core/test/working-copy.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes
