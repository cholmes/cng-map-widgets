---
status: complete
priority: p3
issue_id: "062"
tags: [code-review, stac, iceberg, robustness]
dependencies: []
---

# stac: the avro-deflate patch trusted a hostile file's own numbers

## Problem Statement

`avroDeflateToNull` (`packages/stac/src/icebird-patches/avro-deflate.js`) read each block's `records` and `size` as zig-zag varints out of the file and used them unchecked: a negative `size` walks the offset **backward**, which is an endless loop appending an endless list of blocks, and a size past the end of the buffer gives a block that is not there. Separately, each block was inflated through `DecompressionStream` with no limit, so a few kilobytes of zeros could inflate to gigabytes held in memory.

## Findings

- ~121–142: no range test on `records` / `size` / `offset + size + SYNC_LENGTH`.
- `inflateRaw`: `Response.arrayBuffer()` over the whole decompressed stream, unbounded.
- ~112: `header.push(...key)` spread where the sibling value-write deliberately uses a push loop to avoid a stack overflow on a large array.

## Proposed Solutions

**Taken:** Throw on `records < 0`, `size < 0`, or `offset + size + SYNC_LENGTH > bytes.length`; cap the cumulative inflated bytes of one file at `MAX_INFLATED_BYTES` (64 MiB, exported) counted chunk by chunk as the stream is read, so the limit stops the decoder rather than being noticed after it has allocated; push the key in a loop too.

**Alternative:** A per-block cap. Rejected: a file with many blocks evades it.

## Recommended Action

None. The cap is ~30× the largest manifest measured here, so a real table never sees it.

## Acceptance Criteria

- [x] Negative size, negative records, and an overshooting size are each refused
- [x] A deflate bomb is stopped and the message names the limit
- [x] Well-formed files are still rewritten byte-exactly (existing tests unchanged)

## Work Log

### 2026-12-30 — PR #24 review fixes

Three guards, a shared inflate budget, the key push loop, and two hostile-byte tests in `packages/stac/test/icebird-patches.test.js`.
