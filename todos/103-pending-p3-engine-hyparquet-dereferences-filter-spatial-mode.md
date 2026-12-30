---
status: pending
priority: p3
issue_id: "103"
tags: [code-review, extract-core, correctness]
dependencies: []
---
# `engine-hyparquet.js` dereferences `filter.spatial.mode` without optional chaining

## Problem Statement
`packages/extract-core/src/engine-hyparquet.js:291-292` reads `filter.spatial.mode` directly when an `area` is passed, while every other site in the package uses `spatial?.mode`. A filter with an area and no `spatial` key throws a TypeError there.

## Findings
- `FilterSpec.spatial` is genuinely optional: AGENTS.md's recipes omit the block and document that it defaults to `'intersects'` downstream.
- Pre-existing and outside PR #26's comment-only scope.
- Not reached by current tests or snippets — itself worth noting, since the optional-block shape is documented as supported.

## Proposed Solutions
1. One `?.` plus a test that passes an area with no `spatial`. Effort: S. Risk: low — but verify reachability first (a caller may normalize the filter before the engine sees it).

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] Reachability confirmed or ruled out
- [ ] If reachable: fixed, with a test passing an area and no `spatial`

## Work Log
- 2026-12-30: filed from PR #26 review; deferred.
