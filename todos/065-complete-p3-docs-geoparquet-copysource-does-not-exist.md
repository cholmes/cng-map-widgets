---
status: complete
priority: p3
issue_id: "065"
tags: [code-review, docs, extract-core]
dependencies: []
---

# extract-core: a comment claimed a GeoParquet CopySource that does not ship

## Problem Statement

`packages/extract-core/src/index.js` ~83–85 said a format fills a working copy by providing a `CopySource`, "on the GeoParquet path that is `queryRows`' existing `onRows`" — as a statement of fact. No such implementor exists; a reader goes looking for it.

## Findings

- One `CopySource` ships: `@cngeo/stac`'s `icebergCopySource`.

## Proposed Solutions

**Taken:** Reword to say one ships today, and that a GeoParquet source would be built over the `onRows` seam — there is no such implementor yet.

## Acceptance Criteria

- [x] The comment states what exists and what is intended, separately

## Work Log

### 2026-12-30 — PR #24 review fixes

Comment only; no behaviour change.
