---
status: complete
priority: p2
issue_id: "071"
tags: [code-review, stac, iceberg, correctness, performance]
dependencies: []
---

# stac/iceberg: a footer that failed to read pulled the whole data file with nothing charged

## Problem Statement

The `catch {}` around the footer read fell back to `ranges = [[0, file.rows]]` — the whole file — and charged nothing to `maxBytes`. A transient footer failure on the Portolan testbed's 554 MB `unosat-pakistan-flood-2025` therefore recreated exactly the crash the byte budget exists to prevent (measured before the budget existed: 416 MB over 179 s, then a dead tab).

## Findings

- Nothing in the fallback path touched `bytesPlanned` or `budgetStopped`, so the loop's own budget check could never fire for such a file.
- The manifest always publishes `file_size_in_bytes`, so there is a real number to charge; `files()` already surfaces it as `bytes`.

## Proposed Solutions

**Taken:** On footer failure, charge the manifest's declared file size against the budget before reading blind. If that would exceed `maxBytes` and something has already been planned, set `budgetStopped` and stop rather than open the file. The first file is still always allowed, so a table of one enormous unreadable file still draws something.

**Alternative:** Refuse the file outright — rejected: a file whose footer cannot be read is still readable, and refusing it loses data the old path did return.

## Recommended Action

Keep the fix.

## Acceptance Criteria

- [x] A footer failure charges the declared size and honours `budgetStopped`
- [x] The first such file is still opened, however big
- [x] The existing "a footer that cannot be read falls back to reading the file" test still holds

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js`. Test: "features: a file whose footer cannot be read is charged its declared size".
