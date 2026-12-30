---
status: complete
priority: p2
issue_id: "006"
tags: [code-review, extract-core, correctness]
dependencies: []
---

# extract-core: a declared time column the file lacks threw (and retried) on every read

## Problem Statement

A declared `timeColumn`/`timeInterval` that a given parquet file did not actually have made every read throw, and the throw was retried needlessly; separately, an INT64 time column in epoch-seconds was wrongly accepted as epoch-milliseconds.

## Findings

- Declared time metadata not reconciled against the file's real footer schema before use, causing a hard throw and futile retries.
- INT64 epoch-seconds columns misread as epoch-milliseconds, skewing every time-filtered estimate and read.

## Proposed Solutions

**Taken:** Reconcile declared time metadata against the real footer; drop a column that is not actually present with a `no-statistics` warning instead of throwing, and make schema-mismatch errors non-retryable.

**Alternative:** Require callers to pre-validate `table.timeColumn` against the file schema themselves before calling `estimate`/`download` — rejected as it pushes a footer-read the package already has to do onto every caller.

## Recommended Action

Keep the reconciliation-at-read-time fix; see also finding 044 (pending) for the remaining gap when a partition has mixed schemas across parts.

## Acceptance Criteria

- [x] Missing declared time column degrades to `no-statistics`, not a throw
- [x] Schema-mismatch errors are not retried

## Work Log

### 2026-11-30 - v0.4.0 pre-release review

Fixed on branch `release-0.4-review-fixes` with a test that failed first: declared time metadata is now reconciled against the real footer, a missing column drops with `no-statistics` instead of throwing, schema errors are no longer retried, and INT64 epoch-seconds is no longer accepted as milliseconds.

## Resources

- PR stack: #7 ([pull/7](https://github.com/cholmes/cng-map-widgets/pull/7)) … #12 ([pull/12](https://github.com/cholmes/cng-map-widgets/pull/12))

