---
status: complete
priority: p2
issue_id: "028"
tags: [code-review, maplibre, a11y]
dependencies: []
---

# maplibre: every "Add to map" button had the same accessible name

## Problem Statement

In the search controls, every result's Add button was labeled "Add to map" with no distinguishing accessible name, so a screen-reader user could not tell which result a given button would add.

## Findings

- search controls: Add buttons lacked a per-item accessible name.

## Proposed Solutions

**Taken:** Give each Add button an `aria-label` that includes the item's title.

**Alternative:** Add a visually-hidden title span inside each button instead of `aria-label` — functionally similar; `aria-label` was simpler given the existing button markup.

## Recommended Action

Keep the `aria-label` fix.

## Acceptance Criteria

- [x] Each Add button has a unique, title-including accessible name

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: search controls now give each Add button an `aria-label` including the item's title, instead of a generic "Add to map" name on every button.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

