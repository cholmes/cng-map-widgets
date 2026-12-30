---
status: pending
priority: p3
issue_id: "048"
tags: [code-review, extract-core, architecture]
dependencies: []
---

# architecture: four different option names bound four different timeouts

## Problem Statement

The codebase uses four separate option names — `timeoutMs`, `openTimeoutMs`, `requestTimeoutMs`, and `loadTimeoutMs` — each bounding a different thing (a document fetch, a chunk open, one HTTP request, a whole plan load), which is confusing but also not a simple rename since renaming any of them after 0.4.0 would be a breaking change.

## Findings

- Four timeout option names in use, each with a distinct meaning, with no naming convention tying them together.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred as a decision, not an oversight.

**Alternative:** Unify under one option object (e.g. `timeouts: { fetch, open, request, load }`) — cleaner, but is itself a breaking change and needs its own deprecation path.

## Recommended Action

Decide the naming/unification approach before 0.5.0, since any change here is breaking and should not be done piecemeal after 0.4.0 ships.

## Acceptance Criteria

- [ ] Naming/unification decision recorded before 0.5.0 planning
- [ ] Migration path drafted if a change is chosen

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: this is a decision to make, not a bug — the four names bound genuinely different things, and renaming after 0.4.0 would be breaking, so it needs a decision before 0.5.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

