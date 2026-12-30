---
status: complete
priority: p3
issue_id: "078"
tags: [code-review, stac, iceberg, performance]
dependencies: []
---

# stac/iceberg: every `features()` call re-fetched each selected file's parquet footer

## Problem Statement

Nothing cached a data file's footer. A follow-view pan re-read it for every selected file on every read — twice over, in fact, because `readParquetMetadata` is called here AND icebird's `readDataFile` re-reads the tail itself on each call. On a table of 18 files that is tens of requests and hundreds of KB per pan, for bytes that cannot change.

## Findings

- A data file's path names ONE written file: its footer is immutable for the life of the table.
- The resolver cached whole `.avro`/`.json` files and nothing else, so neither read was held.
- `icebird-patches/short-reads.js` retries a read that came back short of what was asked. A slice cache that answered the retry with the same short bytes would make the retry pointless — a hazard created by caching, so it has to be handled on this side.

## Proposed Solutions

**Taken:** Two caches, both dropped by `close()`.
- `_footerOf(dataFile)` memoises the footer per file path for the table's life;
- the resolver additionally holds the TAIL of any non-`.avro`/`.json` file (the last 1 MiB, `TAIL_CACHE_BYTES`), keyed by path AND range so it outlives the reader, which covers icebird's own re-read. Only files BIGGER than the window qualify, so a small file's data pages are never mistaken for its footer. Data-page ranges are never cached.
- A SHORT read is never held, so `short-reads.js` re-fetches on every retry.
- Footer bytes are still counted in `stats` on the first read, as before.

**Alternative:** Cache the footer only and leave icebird's re-read alone — half the saving, and the half that is harder to see.

## Recommended Action

Keep. If memory on a wide table becomes a concern, bound the tail cache by entry count.

## Acceptance Criteria

- [x] A second `features()` over the same files re-uses the footers
- [x] `close()` drops them and the next read pays again
- [x] A short read is never served from cache
- [x] The first read's request and byte counts are unchanged

## Work Log

### 2026-12-30 - PR #24 review fixes

Fixed in `packages/stac/src/iceberg-table.js` (`instrumentedResolver`, `_footerOf`). Test: "close(): the manifests, the footers and the resolver's own bytes all go". Verified against the live fixtures with `node docs/verify-snippets.mjs iceberg`: request and byte counts unchanged (the fixture files are under the tail window).
