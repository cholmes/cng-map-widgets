---
status: complete
priority: p2
issue_id: "034"
tags: [code-review, extract-core, release]
dependencies: []
---

# release: `extract-core`'s `package.json` claimed `sideEffects: false` despite top-level registration

## Problem Statement

`packages/extract-core/package.json` declared `sideEffects: false`, but `src/index.js` performs top-level format/engine registration side effects, meaning a bundler could tree-shake away registrations it should not.

## Findings

- `packages/extract-core/package.json`: `sideEffects: false` conflicts with `src/index.js`'s top-level registration calls.

## Proposed Solutions

**Taken:** Set `sideEffects: ["./src/index.js"]` to mark that one file as side-effectful while still allowing tree-shaking elsewhere.

**Alternative:** Set `sideEffects: true` package-wide — rejected as unnecessarily conservative, disabling tree-shaking for files that have none.

## Recommended Action

Keep the scoped `sideEffects` fix.

## Acceptance Criteria

- [x] `sideEffects` correctly names `./src/index.js`
- [x] A bundler cannot drop the format/engine registrations

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes`: changed `packages/extract-core/package.json`'s `sideEffects` from `false` to `["./src/index.js"]` so a bundler cannot drop the top-level registration side effects.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

