---
status: complete
priority: p3
issue_id: "090"
tags: [code-review, maplibre, iceberg]
dependencies: []
---

# maplibre iceberg renderer: setSort accepted with no copy, progress blanked by a stale read, coverage 'partial' unsaid

## Problem Statement

Three small renderer fixes, each one a thing a reader is told wrongly:

1. `setSort` was accepted on a layer with no working copy — it recorded `state.sort`, the panel showed a sort, and nothing applied it. `setConditions` and `updateCopy` both refuse there, and AGENTS.md states the rule for `setConditions`/`setSort` together.
2. `load()` assigned `state.progress = null` BEFORE the staleness check, so a superseded read blanked the live read's own running count on its way out.
3. `copyNote` said nothing about `coverage: 'partial'`, while the model's `copyStatusOf` has always said "the view reaches past what was read" — so the layer panel's note and the Iceberg panel's sentence disagreed about the same layer.

## Findings

- The iceberg-viewer demo guards its own `setSort` with `if (!session?.state?.copy) return`, so the new refusal changes nothing there.
- `copyStatusOf` appends its partial clause for every scope, so the note now does too; the two sentences agree by construction.

## Proposed Solutions

**Taken:** The same `COPY_INVALID` refusal `setConditions` raises; `state.progress = null` moved after the stale check; a `past` clause appended to every `copyNote` branch when coverage is `'partial'`.

**Alternative (1):** Record the sort and apply it when a copy later arrives — rejected: a layer with no `source.copy` never gets one, so this would be a permanent silent no-op.

## Recommended Action

Keep all three.

## Acceptance Criteria

- [x] `setSort` on a copy-less layer throws `COPY_INVALID` and records nothing
- [x] A superseded read does not blank the live read's progress
- [x] `copyNote` mentions a partial view; `inside` is unchanged
- [x] README states the `setConditions`/`setSort` refusal

## Work Log

### 2026-12-30 - PR #24 review fixes

Applied all three; tests added to `iceberg-copy.test.js` for the refusal and the note.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
