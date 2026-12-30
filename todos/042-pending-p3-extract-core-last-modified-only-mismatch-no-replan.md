---
status: pending
priority: p3
issue_id: "042"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: a `Last-Modified`-only mismatch declares a file rewritten with no re-plan path

## Problem Statement

When only the `Last-Modified` header differs between a cached plan and a live fetch, extract-core declares the file rewritten, but `download()` has no one-shot re-plan path to recover — it has no way to simply re-plan and continue.

## Findings

- Version-skew detection treats a `Last-Modified`-only mismatch as a rewrite.
- `download()` lacks a one-shot re-plan path for this case.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Ignore `Last-Modified`-only mismatches entirely (treat only an ETag or size change as a real rewrite) — rejected until confirmed safe against a real host's caching behavior.

## Recommended Action

Confirm against a live host whether `Last-Modified`-only drift happens without a real rewrite before deciding whether to add the re-plan path or loosen the mismatch check.

## Acceptance Criteria

- [ ] Behavior confirmed against at least one live host
- [ ] A one-shot re-plan path added or the mismatch check loosened

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: the behavior is unconfirmed against any live host, so no fix was made pending that confirmation.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

