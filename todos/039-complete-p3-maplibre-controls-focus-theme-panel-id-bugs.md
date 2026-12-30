---
status: complete
priority: p3
issue_id: "039"
tags: [code-review, maplibre, a11y]
dependencies: []
---

# maplibre controls: Add-click focus loss, a false theme-override claim, and shared panel ids

## Problem Statement

Three small-impact control bugs: clicking Add threw keyboard focus to `<body>`; documentation claimed a theme-token override that did not actually work; and two panels of the same kind shared source/layer ids.

## Findings

- Clicking Add threw focus to `<body>`.
- Theme-token override claim was false.
- Two panels of one kind shared source/layer ids.

## Proposed Solutions

**Taken:** Fix Add-click focus with `aria-disabled` instead of removing focus; add `:where()` defaults for theme tokens and correct the docs; make source/layer ids per-instance.

**Alternative:** Document the shared-id limitation instead of fixing it — rejected since per-instance ids were a straightforward fix already needed for the other two panel bugs in this review (items 002, 003).

## Recommended Action

Keep the combined fix.

## Acceptance Criteria

- [x] Clicking Add no longer moves focus to `<body>`
- [x] Theme-token override now works as documented
- [x] Two panels of the same kind use distinct source/layer ids

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with tests that failed first: Add-click now uses `aria-disabled` instead of stealing focus; theme tokens now have `:where()` defaults with corrected docs; and source/layer ids are now per-instance.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

