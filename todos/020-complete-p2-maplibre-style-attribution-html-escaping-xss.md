---
status: complete
priority: p2
issue_id: "020"
tags: [code-review, maplibre, security]
dependencies: []
---

# maplibre: a published style's own attribution HTML bypassed escaping

## Problem Statement

In `packages/maplibre/src/layer-attribution.js`, `creditSources` passed a published style's own `attribution` field straight through to MapLibre's attribution control as HTML, so unescaped markup in a third-party style definition reached the DOM unsanitized.

## Findings

- `packages/maplibre/src/layer-attribution.js`, `creditSources`: a style's `attribution` HTML was not sanitized before reaching MapLibre's attribution control.

## Proposed Solutions

**Taken:** Sanitize style attribution down to plain text plus http(s) links before handing it to the attribution control.

**Alternative:** Render attribution via `textContent` only, dropping links entirely — rejected since several published styles legitimately rely on a clickable attribution link.

## Recommended Action

Keep the sanitize-to-text-plus-links fix; this was a real XSS vector via any third-party style URL a user could point the widget at.

## Acceptance Criteria

- [x] Style attribution HTML is sanitized before reaching the attribution control
- [x] http(s) links in attribution still render as clickable links

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: `creditSources` now sanitizes a style's own attribution HTML to text plus http(s) links before it reaches MapLibre's attribution control, closing an XSS vector via third-party styles.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

