---
status: complete
priority: p2
issue_id: "075"
tags: [code-review, stac, iceberg, crs]
dependencies: []
---

# stac/iceberg-crs: a shared EPSG lookup carried the first caller's AbortSignal

## Problem Statement

`lookupCrsDefinition` memoises one in-flight promise per EPSG code and hands it to every caller, but the fetch inside it was bound to the FIRST caller's `signal`. Two layers in the same projected CRS share that promise, so cancelling one (a removed layer, a superseded `openUrl`) aborted the lookup the other was awaiting — surfacing as `ICEBERG_CRS_UNSUPPORTED` on a table that is perfectly drawable, and not remembered, so the next attempt could succeed and make it look intermittent.

## Findings

- The failure is not remembered (`definitions.delete` on rejection), which is what made it look like a flaky network rather than a cancellation.
- The lookup is one small text file, once per code, for the life of the page.

## Proposed Solutions

**Taken:** The shared fetch carries no signal at all, documented in place. Cancellation is still honoured everywhere else on the read path.

**Alternative:** Reference-count the waiters and only abort when the last one leaves — correct, and more machinery than one `.proj4` file is worth.

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A cancelled caller cannot fail a live caller's lookup
- [x] One fetch per code, carrying no signal

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-crs.js`. Test: "lookupCrsDefinition: a shared lookup is not bound to one caller's signal".
