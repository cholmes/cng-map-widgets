---
status: complete
priority: p3
issue_id: "064"
tags: [code-review, stac, iceberg, working-copy]
dependencies: []
---

# stac: one unapplicable condition switched every other condition off

## Problem Statement

`readIntoCopy` (`packages/stac/src/iceberg-copy.js`) had `const where = outside.length ? [] : compiled.where`: as soon as ONE condition named a column the source's projection excludes, every predicate was dropped and the copy filled with everything. `queryCopy` for the same situation does the opposite and matches nothing. Either extreme is wrong; a copy asked for "id contains row-1 AND size_rank >= 1" held all five rows.

## Findings

- `packages/stac/src/iceberg-copy.js` ~241–246.
- The copy was still reported `complete: false` with the column named in `unapplied`, so the claim was honest — the rows were just far wider than the definition.

## Proposed Solutions

**Taken:** Drop only the predicates naming a missing column (`namesMissingColumn`, which also walks an `and`/`or` group's `args` and a covering-struct path's `bbox.xmin` form) and keep applying the rest; the dropped ones are still reported in `unapplied` with `complete: false` and the reason.

**Alternative:** Refuse the read with COPY_INVALID. Rejected: a copy that holds something useful and says what it could not apply is more use than no copy.

## Acceptance Criteria

- [x] An applicable condition still filters when an unapplicable one is present
- [x] The copy is still incomplete and names the column it could not apply
- [x] Test in `packages/stac/test/iceberg-copy.test.js`

## Work Log

### 2026-12-30 — PR #24 review fixes

Replaced the all-or-nothing line; the existing single-unapplicable-condition test still passes unchanged.
