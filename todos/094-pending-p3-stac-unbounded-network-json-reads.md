---
status: pending
priority: p3
issue_id: "094"
tags: [code-review, security, stac]
dependencies: []
---
# Network metadata.json / REST answers are read whole with no size cap

## Problem Statement
iceberg-table.js and iceberg-input.js fetchJson read response.json() with no size check; the dropped-file path has MAX_LOCAL_BYTES but the network path has nothing, so a hostile host can serve a multi-GB "metadata.json" (client-side DoS of the user's own tab only).

## Findings
- Security review of PR #24: same severity class as the avro items that were fixed; the asymmetry with MAX_LOCAL_BYTES is undocumented.

## Proposed Solutions
1. Check Content-Length / read via a capped stream before parsing (cap ~64 MiB). Effort: S.
2. Accept as-is with a comment explaining the asymmetry. Effort: S.

## Recommended Action
(triage)

## Acceptance Criteria
- [ ] Either a cap or an explanatory comment at both fetch sites

## Work Log
- 2026-12-30: filed from PR #24 security review; accepted-for-now.
