---
status: pending
priority: p2
issue_id: 052
tags: [code-review, extract-core, release, flaky]
dependencies: []
---

# The Last-Modified skew bound is too tight for CDN replica skew

## Problem Statement

`MAX_MTIME_SKEW_MS` in `packages/extract-core/src/parquet-io.js:528` is
2000 ms. That bound was calibrated on a single observation (a 1-second
spread across GitHub Pages replicas of
`registry.portolan-sdi.org/v0.1/collections.parquet`, measured 2026-12-31).
On 2027-01-01 the same file served a **3-second** spread, which exceeds the
bound, so `mtimeSaysRewritten()` reports a rewrite for a file nobody
touched and the read fails with `DATASET_UNRESOLVED`.

This fails `verify:docs` recipe 8 roughly half the time, which blocks the
release workflow, since `verify:docs` gates the publish step.

## Findings

Ten range reads of the file, 2027-01-01 16:30Z:

    5x  last-modified: Fri, 01 Jan 2027 12:55:10 GMT  etag "6b37a22e-3df8bc9"
    5x  last-modified: Fri, 01 Jan 2027 12:55:07 GMT  etag "6b37a22b-3df8bc9"

- `content-range` total is `64981961` on every reply: the replicas are
  byte-identical. The etag differs only because nginx derives it from
  mtime+size, and the size half (`3df8bc9`) matches.
- Both mtimes predate the failing run by ~3.5 hours, so no deploy was in
  flight. This is replica stamping, not a rewrite.
- Earlier evidence (2026-12-31) showed the deploy job itself running
  12:30:19 -> 12:30:28, about 9 seconds, which is the scale the skew can
  reach. 2000 ms was never a principled bound.

## Proposed Solutions

### A. Widen the bound to deploy-duration scale (60s)
- Pros: one-line change; covers observed skew with room; still catches a
  regeneration minutes later, which is the realistic rewrite case.
- Cons: a same-size rewrite inside 60s goes undetected on the index path.
- Effort: Small. Risk: Low.

### B. Treat mtime as a rewrite signal only when the size also moved
- Pros: no magic number; `resized` already covers the common case.
- Cons: gives up the one case mtime uniquely guards -- a same-size
  regeneration read at old offsets, which is what the docstring at :550
  says the check is for. Not acceptable on the index path.
- Effort: Small. Risk: Medium.

### C. Compare the size half of the etag instead of the mtime
- Pros: directly tests "is this the same bytes", which is the real question.
- Cons: etag format is server-specific; nginx's mtime-size shape is not a
  contract and S3 etags mean something else entirely.
- Effort: Medium. Risk: Medium.

## Recommended Action

(Triage) -- A is the pragmatic fix; C is the honest one if the etag shape
can be narrowed to servers known to use it.

## Technical Details

- `packages/extract-core/src/parquet-io.js:528` (`MAX_MTIME_SKEW_MS`),
  `:539` (`mtimeSaysRewritten`), `:595` (the `rewritten` decision).
- Test: `packages/extract-core/test/stalled-and-stale.test.js` has
  "a one-second Last-Modified skew across replicas is not a rewrite".
  Whatever bound is chosen needs a case at the new edge.

## Acceptance Criteria

- [ ] `verify:docs` recipe 8 passes on repeated runs without a code change
      between them.
- [ ] A test covers a skew at the new bound and one just past it.
- [ ] The bound's value is justified in a comment by something measured,
      not by a single observation.

## Work Log

- 2027-01-01: Found during the 0.6.0 release. Run 53165497799 failed
  `verify:docs` 84/85 on recipe 8 with "changed after it was planned".
  Characterized as replica skew (above). NOT fixed in 0.6.0:
  `@cngeo/extract-core@0.6.0` was already on the registry by the time this
  surfaced, so a fix here cannot ship in that version and would have left
  the repo diverging from what npm holds. Deferred to 0.6.1.

## Resources

- Failing run: https://github.com/cholmes/cng-map-widgets/actions/runs/53165497799
- The 2000 ms bound was added in the 0.6.0 release PR (#36).
