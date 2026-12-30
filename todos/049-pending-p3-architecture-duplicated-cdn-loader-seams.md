---
status: pending
priority: p3
issue_id: "049"
tags: [code-review, extract-core, architecture]
dependencies: []
---

# architecture: five hand-written CDN loader seams, silent-overwrite registries, and duplicated `isoTime`

## Problem Statement

Five hand-written CDN loader seams across packages (see finding 009) could share one factory instead of being duplicated; `registerLayerRenderer`/`registerChunkFormat` overwrite a prior registration silently with no listing export to detect it; and `isoTime` is still duplicated in two stac files with different fallback behavior.

## Findings

- Five separate hand-written CDN loader implementations with no shared factory.
- `registerLayerRenderer`/`registerChunkFormat` silently overwrite an existing registration; no export lists current registrations.
- `isoTime` duplicated in two stac files with differing fallbacks.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Fix only the `isoTime` duplication now (smallest, most isolated) and leave the loader-factory and registry-overwrite issues for a larger refactor — considered, but the review chose to defer all three together as one architectural cleanup.

## Recommended Action

Plan a dedicated cleanup PR: one CDN loader factory, a listing export plus a warn-on-overwrite for `register*`, and a single shared `isoTime` implementation.

## Acceptance Criteria

- [ ] One shared CDN loader factory replaces the five seams
- [ ] `register*` warns on overwrite and exposes a listing
- [ ] `isoTime` exists in one place only

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: flagged as architectural cleanup opportunities (duplicated CDN loaders, silent-overwrite registries, duplicated `isoTime`), not bugs, so left for a dedicated follow-up.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

