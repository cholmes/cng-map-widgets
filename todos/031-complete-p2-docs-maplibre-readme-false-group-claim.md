---
status: complete
priority: p2
issue_id: "031"
tags: [code-review, maplibre, docs]
dependencies: []
---

# docs: `packages/maplibre/README.md` falsely claimed scenes render "in the collection's group"

## Problem Statement

`packages/maplibre/README.md` claimed scenes are added "in the collection's group", but nothing in the maplibre engine actually reads `LayerSpec.group`.

## Findings

- `packages/maplibre/README.md`: claim about `LayerSpec.group` grouping behavior did not match the implementation.

## Proposed Solutions

**Taken:** Remove the false claim and annotate the `group` field's actual (unused) status.

**Alternative:** Implement the claimed grouping behavior instead of removing the claim — larger scope than a pre-release doc-accuracy pass; left as a possible future feature.

## Recommended Action

Keep the doc correction; revisit implementing grouping as a separate feature request if wanted.

## Acceptance Criteria

- [x] README no longer claims unimplemented grouping behavior
- [x] `LayerSpec.group` field annotated as currently unused

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes`: removed the false claim that scenes render in the collection's group from `packages/maplibre/README.md` and annotated the `group` field as currently unread.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

