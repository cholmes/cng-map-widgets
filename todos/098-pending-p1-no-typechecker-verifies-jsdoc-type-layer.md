---
status: pending
priority: p1
issue_id: "098"
tags: [code-review, tooling, ci]
dependencies: []
---
# No typechecker verifies the 1,100-line JSDoc type layer

## Problem Statement
There is no tsconfig.json/jsconfig.json in the repo and no `check:types` script (root scripts: test, serve, build:deck, check:deck, verify:docs), so nothing in `npm test` or CI checks that PR #26's ~200 JSDoc references actually resolve. The next annotation retarget can silently point at nothing again — the exact failure the PR was written to fix.

## Findings
- Not hypothetical: the review found typedefs that contradicted their own runtime on day one (spec's `BboxCovering` vs `spec/src/conditions.js`; `GeometryReader.read`'s key vs `upload.js:232`), caught only by reading.
- Measured with an ad-hoc allowJs+checkJs config: resolvability errors 0, total TS errors 466 (mostly TS2339/TS2345, out of scope).

## Proposed Solutions
1. Commit `tsconfig.types.json` (allowJs, checkJs, noEmit, `paths` for the 13 `@cngeo/*` names) plus `npm run check:types` that fails on TS2307/TS2694/TS2305 only. Filtering to those three resolvability codes is what makes it adoptable today — the other 466 errors must not gate CI. Effort: S. Risk: low.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] A committed tsconfig resolves every `@cngeo/*` import used in annotations
- [ ] `npm run check:types` exits non-zero on a dangling type reference and zero today
- [ ] Wired into CI without gating on TS2339/TS2345

## Work Log
- 2026-12-30: filed from PR #26 review; deferred.
