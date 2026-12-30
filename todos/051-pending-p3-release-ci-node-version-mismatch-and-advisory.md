---
status: pending
priority: p3
issue_id: "051"
tags: [code-review, release, release]
dependencies: []
---

# release: CI Node version mismatch, a missing screenshot generator, and an unpatched peer-dependency advisory

## Problem Statement

`test.yml` runs on Node 22 while `release.yml` runs on Node 24, risking a release-time surprise that CI never caught; `examples/layers-demo/screenshot.png` has no generator script, so it cannot be regenerated reproducibly; and `maplibre-gl`, a peer dependency, carries an upstream security advisory with no fix currently available.

## Findings

- `test.yml` uses Node 22; `release.yml` uses Node 24.
- `examples/layers-demo/screenshot.png` has no generator script.
- `maplibre-gl` peer dependency has an open upstream advisory, no fix available yet.

## Proposed Solutions

**Taken:** Not fixed in this review; deferred.

**Alternative:** Pin both workflows to the same Node version immediately — the obvious fix for the version mismatch, not yet made; the advisory has no available fix regardless of action taken here.

## Recommended Action

Align `test.yml` and `release.yml` on one Node version; add a generator script for the demo screenshot; track the `maplibre-gl` advisory for a fix release upstream.

## Acceptance Criteria

- [ ] CI and release workflows use the same Node version
- [ ] Screenshot has a generator script
- [ ] `maplibre-gl` advisory tracked for an upstream fix

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Deferred from the 0.4.0 pre-release review: none of the three (Node version mismatch, missing screenshot generator, unpatched peer advisory) were fixed in this pass; the advisory in particular has no upstream fix to apply yet.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

