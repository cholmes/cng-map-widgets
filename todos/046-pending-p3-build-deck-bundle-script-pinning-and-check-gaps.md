---
status: pending
priority: p3
issue_id: "046"
tags: [code-review, build-tooling, release]
dependencies: []
---

# build: `build-deck-bundle.mjs` has version-pinning and check gaps

## Problem Statement

`tools/build-deck-bundle.mjs` bakes a `lerc` version into a CDN URL that actually comes from an unpinned transitive dependency range; its metafile paths are relative to the invoking cwd rather than the script; and its `--check` mode does not verify `APPROX_BYTES` against the real output.

## Findings

- `lerc` version in the generated CDN URL sourced from an unpinned transitive range.
- Metafile paths relative to cwd, not the script location.
- `--check` does not verify `APPROX_BYTES`.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Pin `lerc` directly as a declared dependency instead of relying on the transitive range — would fix the version issue, but any change to this script risks altering the committed bundle hash the release process depends on, which the review treated as too risky to touch right before a release.

## Recommended Action

Make these fixes in a dedicated follow-up immediately after a release (not right before one), verifying the bundle hash is unchanged or deliberately re-committing it.

## Acceptance Criteria

- [ ] `lerc` version pinned explicitly
- [ ] Metafile paths resolved relative to the script
- [ ] `--check` verifies `APPROX_BYTES`

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: any change here risks altering the committed bundle hash at release time, so the fix was postponed to a dedicated post-release follow-up.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

