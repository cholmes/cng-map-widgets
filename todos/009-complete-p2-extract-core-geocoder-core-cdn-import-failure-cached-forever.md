---
status: complete
priority: p2
issue_id: "009"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core / geocoder-core: a failed hyparquet CDN import was cached for the page's life

## Problem Statement

In both packages' `src/cdn.js`, a failed dynamic import of hyparquet from the CDN was memoized, so one transient network failure permanently broke hyparquet loading for the rest of the page session.

## Findings

- `packages/extract-core/src/cdn.js` and `packages/geocoder-core/src/cdn.js`: a rejected import promise was cached exactly like a resolved one.

## Proposed Solutions

**Taken:** Reset the cached promise on failure and reject with a retryable `NETWORK` error so a caller (or the user, via retry) can try again.

**Alternative:** Retry the import automatically with backoff inside `cdn.js` itself — rejected as it hides the failure from the caller and adds hidden latency to every caller's first failed load.

## Recommended Action

Keep the reset-on-failure fix; this is the same loader-seam duplication flagged architecturally in finding 049.

## Acceptance Criteria

- [x] A failed CDN import is not cached
- [x] Failure rejects with retryable `NETWORK`

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: both packages' `cdn.js` now reset the cached promise on failure and reject with a retryable `NETWORK` error instead of caching the failure for the page's life.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

