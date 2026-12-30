# Local icebird patches

Local patches for defects in [icebird](https://github.com/hyparam/icebird)
and the libraries it uses. They are here, rather than upstream, because the
icebird maintainers do not plan to fix these defects.

Ported from
[portolan-browser](https://github.com/portolan-sdi/portolan-browser)'s
`src/utils/icebirdPatches/` (ISC), PR
[portolan-sdi/portolan-browser#150](https://github.com/portolan-sdi/portolan-browser/pull/150),
with the reasoning kept: the defects are the same and the analysis was
already done.

Each patch wraps the icebird **resolver** — the object icebird reads every
file of a table through. `index.js` applies them in order.
`../iceberg-table.js` gets its resolver from `patchedResolver()` in
`index.js` and from nowhere else, and no other module imports a patch. The
whole folder is meant to be deletable.

## Patches

| Patch | Module | Upstream code | Issue | Symptom without the patch |
| --- | --- | --- | --- | --- |
| `rebase-location` | `rebase-location.js` | icebird `urlResolver` | [hyparam/icebird#67](https://github.com/hyparam/icebird/issues/67) | A table whose files are named `s3://…` on a host that is not Amazon S3 fails to load: the browser sends the reads to `<bucket>.s3.amazonaws.com`. A `gs://` or `s3a://` path is not a URL a browser can fetch at all. |
| `short-reads` | `short-reads.js` | hyparquet | None filed | A range read a network hop cuts short fails with "Invalid typed array length" or a similar parse error, far from the cause. |
| `avro-deflate` | `avro-deflate.js` | hyparquet-compressors 1.1.3 `gunzip` | [hyparam/hyparquet-compressors#4](https://github.com/hyparam/hyparquet-compressors/issues/4) | A table whose manifests use the Avro `deflate` codec fails with "offset is out of bounds". Apache Iceberg Go writes such blocks, and so does DuckDB's `COPY … FORMAT iceberg`. |

The order in `ICEBIRD_PATCHES` is the wrap order, innermost first.
`rebase-location` must be innermost, because the other patches see the paths
icebird asks for. `avro-deflate` must be outermost, because it reads each
`.avro` file in full through the other patches.

## What is verified, and what cannot be

- **`avro-deflate` is load-bearing and verified.** Without it, every
  iceberg-go and DuckDB table tried so far fails at its first manifest with
  `RangeError: offset is out of bounds` from
  `hyparquet-compressors/src/gzip.js` (measured 2026-12-03 against the
  [Iceberg geospatial test
  fixtures](https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json)).
  It also ignores the length hint icebird passes on, because a manifest list
  can state a `manifest_length` shorter than the real file, and a truncated
  file breaks the inflate.
- **`rebase-location` is a no-op against those fixtures**, which publish
  `https://` locations, so they cannot show whether it is still needed. It is
  kept for writers that record `s3://`. Read the linked issue, and test
  against a catalog whose tables record `s3://` locations on a host that is
  not Amazon S3.
- **`short-reads` cannot be proven from a table at all**: whether it fires
  depends on the network, not on the data. Remove it only when hyparquet
  checks the length of each range read itself.

## Check whether a patch is still needed

Do this after every bump of `icebird` (and so of hyparquet and
hyparquet-compressors, which it pins).

1. Run the unit tests, which exercise each patch directly against bytes built
   in the test rather than against a table:

   ```sh
   node --test packages/stac/test/icebird-patches.test.js
   ```

2. Read a live table with the patch removed from `ICEBIRD_PATCHES` — the only
   way to find out whether the upstream defect is gone:

   ```sh
   node docs/verify-snippets.mjs iceberg
   python3 serve.py 8123 &  node examples/iceberg-viewer/verify.mjs 8123
   ```

   A patch that is no longer needed leaves both green with its entry deleted.
   `avro-deflate` removed will instead fail at the first manifest, with the
   message in the table above.

## Remove a patch

1. Confirm the upstream fix is in the installed version: read the linked
   issue, then run the checks above with the patch's entry deleted.
2. Delete the entry for the patch from `ICEBIRD_PATCHES` in `index.js`.
3. Delete its import, and its re-exports, from `index.js`.
4. Delete the patch module.
5. Delete its tests from `packages/stac/test/icebird-patches.test.js`.
6. Delete its row from the table in this file, and its bullet from "What is
   verified".
7. Run `npm test` and the two checks above.

If you remove `rebase-location`, also remove `locationPrefix` and the two
`rebase.from = locationPrefix(metadata)` lines in `../iceberg-table.js`
(`openIcebergTable` and `openIcebergTableWith`). When no patches remain,
delete this folder and pass the resolver to icebird directly in both.
