---
status: pending
priority: p3
issue_id: "102"
tags: [code-review, docs]
dependencies: ["098"]
---
# PR #26's own description undercounts the baseline and prints a command that fails

## Problem Statement
Two documentation corrections in the PR body, both measured during review: the dangling-reference baseline is understated, and the typedoc command printed in the body does not run as written.

## Findings
- (a) The body says "161 dangling references at the start, 0 now". The real pre-fix baseline (commit `3a44424`, same checkJs config) is **161 TS2307 plus 39 TS2694 = 200**. All 200 are now zero, so the work is complete; the headline merely undercounts it.
- (b) The body's `npx typedoc --entryPointStrategy expand --entryPoints packages/*/src` exits 3 with "Unable to find any entry points": with no tsconfig in the repo, `allowJs` is off, so expanding those directories finds no `.ts` files. With `--tsconfig <a config with allowJs>` it works and produces exactly 1,178 pages, reproducing the claim to the digit.

## Proposed Solutions
1. Correct the PR body's count and command. Effort: S.
2. Better: let 098's committed tsconfig make the printed command true as written. Effort: S (depends on 098).

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] The PR body states 200 (161 + 39) as the baseline
- [ ] The documented typedoc command runs successfully as printed

## Work Log
- 2026-12-30: filed from PR #26 review; deferred.
