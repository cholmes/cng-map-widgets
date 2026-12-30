---
status: pending
priority: p3
issue_id: "052"
tags: [code-review, docs, docs]
dependencies: []
---

# docs: several real exports are documented nowhere

## Problem Statement

`clear*Modules`, `loadPmtiles`, `DECK_REQUIRED_EXPORTS`, `TIMELINE_REQUIRED_EXPORTS`, `loadMinisearch`, and `sortScenes` are all exported from their packages but have no documentation anywhere, leaving a consumer to find them only by reading source.

## Findings

- `clear*Modules`, `loadPmtiles`, `DECK_REQUIRED_EXPORTS`, `TIMELINE_REQUIRED_EXPORTS`, `loadMinisearch`, `sortScenes`: all exported, none documented in any README or AGENTS.md.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Mark these exports as internal/undocumented-by-design in JSDoc instead of writing public docs — considered, but several (e.g. `loadPmtiles`) are genuinely useful to a consumer wiring up modules by hand.

## Recommended Action

Add a short documented-exports pass covering all six, in the relevant package README(s), in a follow-up doc PR.

## Acceptance Criteria

- [ ] All six exports documented in their package README
- [ ] AGENTS.md updated if any are relevant to the recipes

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: these six exports remain undocumented; flagged for a follow-up documentation pass.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

