---
status: complete
priority: p2
issue_id: "033"
tags: [code-review, docs, docs]
dependencies: []
---

# docs: CONTRIBUTING.md, README, and index.html had several accuracy gaps

## Problem Statement

`CONTRIBUTING.md` pointed contributors at only the `agents` verify group for AGENTS.md recipes; the README and `index.html` claimed every package is on npm; and the headless timeline model had no documentation at all.

## Findings

- `CONTRIBUTING.md`: named only the `agents` verify group, omitting other relevant groups.
- README / `index.html`: claimed npm availability for packages not yet published.
- Headless timeline model: entirely undocumented.

## Proposed Solutions

**Taken:** Correct all three gaps in the same pass.

**Alternative:** Split into three separate doc PRs — rejected as unnecessary overhead for a single pre-release accuracy pass.

## Recommended Action

Keep the combined fix.

## Acceptance Criteria

- [x] CONTRIBUTING.md names the correct verify groups
- [x] README/index.html no longer claim npm availability that does not exist
- [x] Headless timeline model has basic documentation

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes`: corrected CONTRIBUTING.md's verify-group guidance, removed the false npm-availability claim from README/index.html, and added documentation for the headless timeline model.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

