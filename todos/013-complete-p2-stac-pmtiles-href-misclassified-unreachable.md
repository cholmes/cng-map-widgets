---
status: complete
priority: p2
issue_id: "013"
tags: [code-review, stac, correctness]
dependencies: []
---

# stac: a `pmtiles://https://…` href was classified unreachable

## Problem Statement

An asset href of the form `pmtiles://https://…` was classified as unreachable because the reachability check did not know about the `pmtiles://` prefix wrapping an otherwise-valid URL.

## Findings

- reachability classification: `pmtiles://` prefix not stripped before checking the underlying URL.

## Proposed Solutions

**Taken:** Strip the `pmtiles://` prefix before classifying reachability.

**Alternative:** Add `pmtiles:` as a known-good scheme in the classifier without stripping — rejected since the actual transport is still http(s) and downstream code needs the stripped URL anyway.

## Recommended Action

Keep the prefix-stripping fix.

## Acceptance Criteria

- [x] `pmtiles://https://…` hrefs classify as reachable when the underlying URL is

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: the `pmtiles://` prefix is now stripped before reachability classification.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

