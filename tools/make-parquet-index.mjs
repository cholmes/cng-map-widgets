#!/usr/bin/env node
// Generator for cng-pqidx/1.0 (spec-draft/parquet-sidecar.md section 11): a
// small JSON index of a parquet footer's column-chunk byte ranges and
// per-row-group statistics, published beside a (usually large) parquet
// file so a client can plan a read without fetching its whole footer.
//
// Usage:
//
//   node tools/make-parquet-index.mjs <parquet file or https URL>... [options]
//
//     --columns a,b,c        Top-level columns to cover. Default: every column.
//     --columns-from <file>  One column name per line (overrides --columns).
//     --stats a,b            Columns to carry min/max/null_count for.
//                            Default: every numeric, temporal and boolean
//                            covered column (long strings and geometry excluded).
//     --geometry <col>       The column whose per-row-group bbox to carry.
//                            Default: the one column with native
//                            GeospatialStatistics, else none (with a warning).
//     --no-uncompressed      Omit total_uncompressed_size (smaller; a client's
//                            est.readBytes stays exact either way -- what
//                            degrades is est.outputBytes's model, which falls
//                            back to a format's generic per-row constant
//                            instead of the real per-row geometry figure).
//     --computed-stats a,b   Top-level columns to carry DATA-DERIVED min/max
//                            for, as the top-level "computed_statistics"
//                            block (spec-draft/parquet-sidecar.md §6.9,
//                            pqidx 1.1, additive). Unlike --stats (which
//                            only ever re-encodes the footer's OWN
//                            statistics), this reads every row of every
//                            named column, group by group, and computes the
//                            min/max itself -- for a column whose footer
//                            statistics are absent, coarse, or simply not
//                            trusted. Each name need not be one of
//                            --columns: it is read and summarized
//                            independently of the main covered-column list.
//     --computed-bbox <col>  A struct column ({xmin,ymin,xmax,ymax}) to
//                            compute a per-row-group ENCLOSING bbox for, by
//                            reading the column's own rows rather than
//                            relying on native footer GeospatialStatistics
//                            (which a plain numeric struct never has). Sets
//                            geometry.{column,bbox} with derived:"data", so
//                            a 1.1-aware reader can tell this bbox apart
//                            from a footer-native one. The column MUST also
//                            be named in --columns (or the default "every
//                            column"), because geometry.column must be a
//                            covered column (§6.7).
//     --out <path>           Default: <stem>.pqidx.json beside the input, or
//                            in $PWD for a URL. Requires exactly one input.
//     --indent               Pretty-print (for inspection; never for publication).
//     --check <path>         Validate an existing index against the real
//                            footer of the given source, instead of writing
//                            one. Exit 1 on failure. Requires exactly one input.
//     --help, -h
//
// Against a URL this reads only the tail and the footer (two range
// requests) -- it never downloads the file. Against a local path it reads
// the whole file (cheap: disk, not network).
//
// What is validated before writing (or before reporting --check as a pass),
// exiting non-zero on any failure:
//
//   1. Every requested --columns name exists in the footer's schema.
//   2. Every covered column's whole subtree is kept, and the pruned
//      schema's num_children counts are consistent (hyparquet's own
//      parquetSchema() does not throw on the output).
//   3. Every parallel array has exactly row_groups.num_rows.length entries,
//      and the sum of num_rows equals the footer's num_rows.
//   4. Round-trip: metadata rebuilt from the document just written/checked
//      plans the SAME [offset, offset+length) read range, for every row
//      group and every covered leaf, as the real footer -- AND carries the
//      SAME min_value/max_value/null_count for every leaf named in
//      coverage.statistics (Date vs ISO-string compared by epoch ms, as
//      prune.js's toEpochMs does), AND the same geometry.bbox per row
//      group as the footer's own GeospatialStatistics, when geometry is
//      carried. AND, when the index carries computed_statistics or a
//      data-derived geometry (derived:"data"), the SAME min/max/bbox a
//      fresh read of the real column data produces -- this half is NOT a
//      re-encoding of the footer (there is no footer statistic to compare
//      against), so it is re-derived from the DATA and compared instead
//      (spec-draft/parquet-sidecar.md §6.9): a value hand-edited after the
//      fact fails this check exactly as a corrupted footer-derived
//      statistic fails #4 above.
//   5. No chunk carries file_path (hyparquet refuses those outright) --
//      enforced by indexFromMetadata() itself.
//   6. file.byte_length matches the source's real size, and -- for a URL --
//      the Last-Modified seen while reading the footer matches what got
//      written into file.last_modified.
//
// And what is WARNED about without failing: no geometry bbox available (so
// every area query against this file becomes a full scan); a requested
// --stats column that ends up carrying no statistics at all; a document
// larger than 5% of the real footer.

import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { INDEX_SPEC, parseParquetIndex, metadataFromIndex, indexFromMetadata, jsonableStat } from '../packages/extract-core/src/parquet-index.js';
import { remoteByteLength } from '../packages/extract-core/src/parquet-io.js';
import { toEpochMs } from '../packages/extract-core/src/prune.js';

const GENERATOR = 'cng-make-parquet-index/0.1.0';

function usage() {
  console.error('Usage: node tools/make-parquet-index.mjs <parquet file or https URL>... [options]');
  console.error('See the header of this file, or spec-draft/parquet-sidecar.md section 11, for the full option list.');
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const positional = [];
  const options = { uncompressed: true, indent: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--columns') options.columns = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--columns-from') options.columns = readFileSync(argv[++i], 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--stats') options.stats = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--geometry') options.geometryColumn = argv[++i];
    else if (arg === '--computed-stats') options.computedStats = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--computed-bbox') options.computedBbox = argv[++i];
    else if (arg === '--no-uncompressed') options.uncompressed = false;
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--indent') options.indent = true;
    else if (arg === '--check') options.check = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else if (arg.startsWith('--')) {
      console.error(`Unknown option: ${arg}`);
      usage();
      process.exit(1);
    } else positional.push(arg);
  }
  return { inputs: positional, options };
}

/** @param {string} input */
function isUrl(input) {
  return /^https?:\/\//.test(input);
}

/**
 * An AsyncBuffer for `input` (local path or https URL), plus how many
 * requests it took and the `Last-Modified` header seen (URL only).
 * @param {string} input
 */
async function openSource(input) {
  if (!isUrl(input)) {
    const { size } = statSync(input);
    const file = await hyparquet.asyncBufferFromFile(input);
    return { file, byteLength: size, requests: 0, lastModified: null, href: basename(input) };
  }
  let requests = 0;
  let lastModified = null;
  const countingFetch = async (url, init) => {
    requests += 1;
    const res = await fetch(url, init);
    lastModified = res.headers.get('last-modified') ?? lastModified;
    return res;
  };
  const byteLength = await remoteByteLength(input, fetch);
  requests += 1;
  const file = await hyparquet.asyncBufferFromUrl({ url: input, byteLength, fetch: countingFetch, requestInit: { cache: 'no-store' } });
  return { file, byteLength, get requests() { return requests; }, get lastModified() { return lastModified; }, href: input };
}

/** Where to write the index for `input`, honouring `--out`. @param {string} input @param {{ out?: string }} options */
function outputPathFor(input, options) {
  if (options.out) return options.out;
  if (isUrl(input)) {
    const stem = basename(new URL(input).pathname).replace(/\.parquet$/, '');
    return join(process.cwd(), `${stem}.pqidx.json`);
  }
  const stem = basename(input).replace(/\.parquet$/, '');
  return join(dirname(input), `${stem}.pqidx.json`);
}

/**
 * Validations 2-4 of the header comment: schema consistency, parallel-array
 * lengths + row-count sum, and the byte-exact round-trip against the real
 * metadata just read. Throws (never warns) on any failure.
 * Exported (task 18) so `tools/gazetteer-conformance.mjs` can run the exact
 * same round-trip comparison against a PUBLISHER's declared sidecar,
 * rather than a second, possibly-diverging reimplementation of it.
 * @param {ReturnType<typeof import('../packages/extract-core/src/parquet-index.js').indexFromMetadata>} index
 * @param {any} realMetadata
 */
export function verifyRoundTrip(index, realMetadata) {
  // #2: the pruned schema is internally consistent -- hyparquet's own
  // parquetSchema() walks num_children and throws if it is not.
  hyparquet.parquetSchema({ schema: index.schema });

  // #3: parallel arrays, and the row-count sum.
  const n = index.row_groups.num_rows.length;
  const sum = index.row_groups.num_rows.reduce((a, b) => a + b, 0);
  if (sum !== Number(realMetadata.num_rows)) {
    throw new Error(`row_groups.num_rows sums to ${sum}, but the footer says num_rows is ${Number(realMetadata.num_rows)}`);
  }
  for (const col of index.columns) {
    for (const field of ['offset', 'length']) {
      if (!Array.isArray(col[field]) || col[field].length !== n) throw new Error(`columns[] entry "${col.path}": ${field} has the wrong length`);
    }
  }

  // #4: round-trip -- rebuild metadata from the document just built and
  // compare every covered leaf's read range to the real footer's, in every
  // row group. This is the check that makes a wrong offset impossible to
  // publish (parseParquetIndex() re-validates structure on the way in).
  const rebuilt = metadataFromIndex(parseParquetIndex(JSON.parse(JSON.stringify(index))));
  for (let g = 0; g < n; g++) {
    const real = new Map(realMetadata.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
    const got = new Map(rebuilt.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
    for (const [path, r] of real) {
      if (!index.coverage.columns.some((name) => path === name || path.startsWith(`${name}.`))) continue; // not covered: nothing to check
      const g2 = got.get(path);
      if (!g2) throw new Error(`row group ${g}, leaf "${path}": covered but missing from the rebuilt metadata`);
      const realStart = r.dictionary_page_offset ?? r.data_page_offset;
      const gotStart = g2.dictionary_page_offset ?? g2.data_page_offset;
      if (gotStart !== realStart) throw new Error(`row group ${g}, leaf "${path}": read-range START ${gotStart} !== footer's ${realStart}`);
      const realEnd = realStart + r.total_compressed_size;
      const gotEnd = gotStart + g2.total_compressed_size;
      if (gotEnd !== realEnd) throw new Error(`row group ${g}, leaf "${path}": read-range END ${gotEnd} !== footer's ${realEnd}`);
    }
  }

  // #4b (finding 6): the STATISTICS this index claims to carry, compared
  // against the real footer's, for every leaf whose top-level column is
  // named in `coverage.statistics`. A statistic revived from JSON is not
  // always the SAME JS TYPE as hyparquet's own parse hands back for the
  // real footer -- a timestamp round-trips as an ISO string here but as a
  // `Date` from the real footer (`indexFromMetadata`'s `jsonableStat`) --
  // so values are compared via `toEpochMs` (the exact equivalence
  // `prune.js` itself relies on for the same reason) wherever either side
  // can be read as a time, and by `===` otherwise.
  const statEqual = (a, b) => {
    if (a === undefined || a === null || b === undefined || b === null) return (a ?? null) === (b ?? null);
    const ta = toEpochMs(a);
    const tb = toEpochMs(b);
    if (ta !== null && tb !== null) return ta === tb;
    return a === b;
  };
  const statsColumns = new Set(index.coverage.statistics ?? []);
  for (let g = 0; g < n; g++) {
    const real = new Map(realMetadata.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
    const got = new Map(rebuilt.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
    for (const [path, r] of real) {
      if (!statsColumns.has(path.split('.')[0])) continue;
      const g2 = got.get(path);
      if (!g2) continue; // not covered: nothing to compare, same as #4
      if (!statEqual(r.statistics?.min_value, g2.statistics?.min_value)) {
        throw new Error(`row group ${g}, leaf "${path}": min_value ${JSON.stringify(g2.statistics?.min_value)} !== footer's ${JSON.stringify(r.statistics?.min_value)}`);
      }
      if (!statEqual(r.statistics?.max_value, g2.statistics?.max_value)) {
        throw new Error(`row group ${g}, leaf "${path}": max_value ${JSON.stringify(g2.statistics?.max_value)} !== footer's ${JSON.stringify(r.statistics?.max_value)}`);
      }
      const realNull = r.statistics?.null_count === undefined ? undefined : Number(r.statistics.null_count);
      const gotNull = g2.statistics?.null_count === undefined ? undefined : Number(g2.statistics.null_count);
      if (realNull !== gotNull) {
        throw new Error(`row group ${g}, leaf "${path}": null_count ${gotNull} !== footer's ${realNull}`);
      }
    }
  }

  // #4c (finding 6): `geometry.bbox` against the real footer's native
  // GeospatialStatistics, per row group. Skipped for a task-12
  // data-derived geometry (`derived: "data"`): that bbox was never meant
  // to match the footer's native statistics (the whole reason
  // `--computed-bbox` exists is for a column -- a plain numeric struct --
  // that has none at all). `verifyComputedStatistics` is the audit for
  // that case, re-reading the real DATA instead; see the caller.
  if (index.geometry && index.geometry.derived !== 'data') {
    for (let g = 0; g < n; g++) {
      const real = new Map(realMetadata.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
      const realGeo = real.get(index.geometry.column)?.geospatial_statistics?.bbox;
      const realBbox = realGeo ? [realGeo.xmin, realGeo.ymin, realGeo.xmax, realGeo.ymax] : null;
      const gotBbox = index.geometry.bbox[g] ?? null;
      const bboxEqual =
        (realBbox === null && gotBbox === null) ||
        (Array.isArray(realBbox) && Array.isArray(gotBbox) && realBbox.length === 4 && realBbox.every((v, i) => v === gotBbox[i]));
      if (!bboxEqual) {
        throw new Error(`row group ${g}: geometry.bbox ${JSON.stringify(gotBbox)} !== footer's GeospatialStatistics ${JSON.stringify(realBbox)}`);
      }
    }
  }
}

/**
 * Task 12: read `statsColumns` (and, if given, `bboxColumn`) from the REAL
 * file, group by group, and compute the per-row-group min/max (and, for
 * `bboxColumn`, the per-row-group enclosing box) directly from the row
 * DATA -- never from footer statistics, which is the whole point of
 * `computed_statistics` (spec-draft/parquet-sidecar.md §6.9: this block is
 * the one part of a pqidx document that is NOT a re-encoding of the
 * footer, and is instead audited against the data by `--check`). Projected
 * per group (only the named columns, only that group's rows), so this
 * costs one extra read per row group, not a second pass over the whole
 * file -- the same shape `openSource`'s caller already reads the footer
 * with.
 *
 * Every value is coerced `bigint -> Number` before comparison (pitfall 5):
 * an INT64 column (`population`, plausibly) decodes from hyparquet as a
 * `BigInt`, and `<`/`>` on a mix of `BigInt` and `Number` throws.
 *
 * @param {import('hyparquet').AsyncBuffer} file
 * @param {any} metadata a REAL hyparquet `FileMetaData` (not an index-rebuilt one)
 * @param {{ statsColumns: string[], bboxColumn: string|null, groupIndices?: number[] }} opts
 *   `groupIndices` (task 18), when given, computes only those ABSOLUTE row
 *   groups instead of every one -- `tools/gazetteer-conformance.mjs`'s "sample
 *   <= 10 groups" check, which has no business re-reading a 5.6M-row
 *   catalog's every group just to spot-check a publisher's declaration.
 *   Omitted (the default), this reads every group, exactly as before this
 *   parameter existed -- `generate()`/`check()` never pass it.
 * @returns {Promise<{ statistics: Record<string, { min: (number|null)[], max: (number|null)[] }>, bbox: (number[]|null)[], groupIndices: number[] }>}
 *   `statistics[col].min/max` and `bbox` are PARALLEL to the returned
 *   `groupIndices`, not to the file's absolute group numbering, whenever a
 *   sample narrower than "every group" was requested: position `pos`
 *   describes absolute group `groupIndices[pos]`.
 */
async function computeDataDerivedStats(file, metadata, { statsColumns, bboxColumn, groupIndices }) {
  const n = metadata.row_groups.length;
  const indices = groupIndices ?? Array.from({ length: n }, (_, i) => i);
  // Cumulative row offsets, computed regardless of which groups are
  // actually sampled -- a row group's start depends on every group before
  // it, not just the ones this call was asked to read.
  const groupStarts = [0];
  for (const rg of metadata.row_groups) groupStarts.push(groupStarts[groupStarts.length - 1] + Number(rg.num_rows));

  /** @type {Record<string, { min: (number|null)[], max: (number|null)[] }>} */
  const statistics = {};
  for (const col of statsColumns) statistics[col] = { min: [], max: [] };
  /** @type {(number[]|null)[]} */
  const bbox = [];

  const columnsToRead = [...new Set([...statsColumns, ...(bboxColumn ? [bboxColumn] : [])])];
  const coerce = (v) => (typeof v === 'bigint' ? Number(v) : v);
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);

  for (const g of indices) {
    const rowStart = groupStarts[g];
    const rowEnd = groupStarts[g + 1];
    const rows = columnsToRead.length
      ? await hyparquet.parquetReadObjects({ file, metadata, columns: columnsToRead, rowStart, rowEnd, compressors, utf8: false })
      : [];

    for (const col of statsColumns) {
      let min = null;
      let max = null;
      for (const row of rows) {
        const v = coerce(row[col]);
        if (!finite(v)) continue; // absent, null, or not numeric: contributes nothing to this group's bound
        if (min === null || v < min) min = v;
        if (max === null || v > max) max = v;
      }
      statistics[col].min.push(min);
      statistics[col].max.push(max);
    }

    if (bboxColumn) {
      let xmin = null;
      let ymin = null;
      let xmax = null;
      let ymax = null;
      for (const row of rows) {
        const b = row[bboxColumn];
        if (!b) continue;
        const vx0 = coerce(b.xmin);
        const vy0 = coerce(b.ymin);
        const vx1 = coerce(b.xmax);
        const vy1 = coerce(b.ymax);
        if (!finite(vx0) || !finite(vy0) || !finite(vx1) || !finite(vy1)) continue;
        xmin = xmin === null ? vx0 : Math.min(xmin, vx0);
        ymin = ymin === null ? vy0 : Math.min(ymin, vy0);
        xmax = xmax === null ? vx1 : Math.max(xmax, vx1);
        ymax = ymax === null ? vy1 : Math.max(ymax, vy1);
      }
      bbox.push(xmin === null ? null : [xmin, ymin, xmax, ymax]);
    }
  }
  return { statistics, bbox, groupIndices: indices };
}

/**
 * #4d (task 12): when the index carries `computed_statistics` and/or a
 * data-derived `geometry` (`geometry.derived === 'data'`), re-read the
 * named column(s) from the real file, recompute what `generate()` would
 * have written, and compare. This is the one audit the footer-only
 * round-trip in `verifyRoundTrip` above cannot do: a computed statistic
 * has no footer counterpart to check against, so it is checked against
 * the DATA instead -- which is also what makes a doctored value (a max
 * quietly hand-edited after the fact) impossible to publish silently.
 *
 * Re-parses `index` first so this works identically whether it is called
 * with the snake_case document `generate()` just built (`computed_statistics`)
 * or the camelCase `index.computedStatistics` `parseParquetIndex` already
 * produced for `check()` -- both carry the original snake_case key, so a
 * fresh parse always finds it.
 * Exported (task 18), with an added `options.sampleGroups`, so
 * `tools/gazetteer-conformance.mjs` can run this same data-vs-claim audit
 * against a PUBLISHER's declaration, bounded to a small sample rather than
 * the full re-read `--check`/`generate()` do (sensible for a build step
 * that already has the real bytes in hand; not sensible for a conformance
 * tool spot-checking someone else's multi-hundred-MB catalog).
 * @param {any} index
 * @param {import('hyparquet').AsyncBuffer} file
 * @param {any} realMetadata
 * @param {{ sampleGroups?: number[] }} [options] `sampleGroups`, when given, limits the
 *   re-derivation (and so the comparison) to those ABSOLUTE row-group indices instead of
 *   every group. Omitted (the default, what `generate()`/`check()` pass), every group is
 *   checked -- unchanged from before this parameter existed.
 */
export async function verifyComputedStatistics(index, file, realMetadata, options = {}) {
  const parsed = parseParquetIndex(JSON.parse(JSON.stringify(index)));
  const statsColumns = parsed.computedStatistics ? Object.keys(parsed.computedStatistics) : [];
  const bboxColumn = parsed.geometry?.derived === 'data' ? parsed.geometry.column : null;
  if (statsColumns.length === 0 && !bboxColumn) return;

  const fresh = await computeDataDerivedStats(file, realMetadata, { statsColumns, bboxColumn, groupIndices: options.sampleGroups });
  const indices = fresh.groupIndices; // position -> absolute row-group index (identity when no sample was requested)

  for (const col of statsColumns) {
    const claimed = parsed.computedStatistics[col];
    const got = fresh.statistics[col];
    for (let pos = 0; pos < got.min.length; pos++) {
      const g = indices[pos];
      if ((claimed.min[g] ?? null) !== (got.min[pos] ?? null)) {
        throw new Error(`computed_statistics["${col}"].min[${g}] is ${JSON.stringify(claimed.min[g])}, but the real data gives ${JSON.stringify(got.min[pos])}`);
      }
      if ((claimed.max[g] ?? null) !== (got.max[pos] ?? null)) {
        throw new Error(`computed_statistics["${col}"].max[${g}] is ${JSON.stringify(claimed.max[g])}, but the real data gives ${JSON.stringify(got.max[pos])}`);
      }
    }
  }

  if (bboxColumn) {
    for (let pos = 0; pos < fresh.bbox.length; pos++) {
      const g = indices[pos];
      const claimed = parsed.geometry.bbox[g] ?? null;
      const got = fresh.bbox[pos] ?? null;
      const equal =
        (claimed === null && got === null) ||
        (Array.isArray(claimed) && Array.isArray(got) && claimed.length === 4 && claimed.every((v, i) => v === got[i]));
      if (!equal) {
        throw new Error(`geometry.bbox[${g}] (derived:"data") is ${JSON.stringify(claimed)}, but the real data gives ${JSON.stringify(got)}`);
      }
    }
  }
}

/**
 * Warnings that do not fail the build. `footerLength` is the real
 * parquet footer's byte length (thrift metadata + the 8-byte trailer) --
 * NOT the parquet file's own byte length, which is three to four orders
 * of magnitude bigger and would make the "5% of the footer" check
 * meaningless.
 * @returns {string[]}
 */
function warningsFor(index, footerLength) {
  const warnings = [];
  if (!index.geometry) warnings.push('no geometry bbox available: every area query against this file will be a full scan');
  const rawLength = JSON.stringify(index).length;
  if (rawLength > footerLength * 0.05) {
    warnings.push(`the index is ${rawLength} bytes, more than 5% of the real footer (${footerLength}) it replaces -- the column list may be wide enough that the footer is the better deal`);
  }
  return warnings;
}

async function generate(input, options) {
  const t0 = Date.now();
  const source = await openSource(input);
  const realMetadata = await hyparquet.parquetMetadataAsync(source.file, { initialFetchSize: 65_536, geoparquet: false });
  const elapsedMs = Date.now() - t0;

  const index = indexFromMetadata(realMetadata, {
    file: { href: source.href, byteLength: source.byteLength, lastModified: source.lastModified ?? undefined },
    columns: options.columns,
    stats: options.stats,
    geometryColumn: options.geometryColumn,
    uncompressed: options.uncompressed,
    generated: new Date().toISOString(),
    generator: GENERATOR,
  });

  // Task 12: computed_statistics / a data-derived geometry bbox -- read
  // directly from the column data, never from footer statistics (§6.9).
  if (options.computedStats?.length || options.computedBbox) {
    const requested = [...(options.computedStats ?? []), ...(options.computedBbox ? [options.computedBbox] : [])];
    const notInFooter = requested.filter((name) => !index.coverage.file_columns.includes(name));
    if (notInFooter.length) {
      throw new Error(`--computed-stats/--computed-bbox column(s) not in the footer's schema: ${notInFooter.join(', ')}`);
    }
    if (options.computedBbox && !index.coverage.columns.includes(options.computedBbox)) {
      throw new Error(`--computed-bbox ${options.computedBbox} must also be named in --columns (geometry.column must be a covered column, §6.7)`);
    }

    const computed = await computeDataDerivedStats(source.file, realMetadata, {
      statsColumns: options.computedStats ?? [],
      bboxColumn: options.computedBbox ?? null,
    });

    if (options.computedStats?.length) {
      index.computed_statistics = Object.fromEntries(
        Object.entries(computed.statistics).map(([col, { min, max }]) => [col, { min: min.map(jsonableStat), max: max.map(jsonableStat) }]),
      );
    }
    if (options.computedBbox) {
      index.geometry = { column: options.computedBbox, bbox: computed.bbox, derived: 'data' };
      index.coverage.geometry_statistics = [options.computedBbox];
    }
  }

  verifyRoundTrip(index, realMetadata);
  await verifyComputedStatistics(index, source.file, realMetadata);

  const json = options.indent ? JSON.stringify(index, null, 2) : JSON.stringify(index);
  const outPath = outputPathFor(input, options);
  writeFileSync(outPath, json);

  const footerLength = index.file.footer_length ?? Number(realMetadata.metadata_length) + 8;
  for (const w of warningsFor(index, footerLength)) console.warn(`[warn] ${input}: ${w}`);
  console.log(`${input} -> ${outPath}`);
  console.log(`  footer requests: ${source.requests}, footer read in ${elapsedMs} ms`);
  console.log(`  index: ${json.length} bytes raw, covering ${index.coverage.columns.length}/${index.coverage.file_columns.length} columns, ${index.row_groups.num_rows.length} row groups, ${index.num_rows} rows`);
  if (index.coverage.statistics.length) console.log(`  statistics carried for: ${index.coverage.statistics.join(', ')}`);
  if (index.geometry) console.log(`  geometry bbox carried for: ${index.geometry.column}${index.geometry.derived === 'data' ? ' (computed from data)' : ''}`);
  if (index.computed_statistics) console.log(`  computed_statistics carried for: ${Object.keys(index.computed_statistics).join(', ')}`);
  return outPath;
}

async function check(input, options) {
  const indexPath = resolve(options.check);
  const doc = JSON.parse(readFileSync(indexPath, 'utf8'));
  const index = parseParquetIndex(doc); // throws on anything structurally wrong (§9.4)
  if (index.spec !== INDEX_SPEC) throw new Error(`unexpected spec ${index.spec}`); // parseParquetIndex already enforces this; stated for clarity

  const source = await openSource(input);
  const realMetadata = await hyparquet.parquetMetadataAsync(source.file, { initialFetchSize: 65_536, geoparquet: false });

  // #6: the binding. byte_length always; Last-Modified only when the
  // source is a URL that returned one.
  if (index.file.byte_length !== source.byteLength) {
    throw new Error(`file.byte_length is ${index.file.byte_length}, but ${input} is ${source.byteLength} bytes`);
  }
  if (source.lastModified && index.file.last_modified && index.file.last_modified !== source.lastModified) {
    throw new Error(`file.last_modified is ${JSON.stringify(index.file.last_modified)}, but the source now reports ${JSON.stringify(source.lastModified)}`);
  }

  verifyRoundTrip(index, realMetadata);
  await verifyComputedStatistics(index, source.file, realMetadata);

  const footerLength = index.file.footer_length ?? Number(realMetadata.metadata_length) + 8;
  for (const w of warningsFor(index, footerLength)) console.warn(`[warn] ${indexPath}: ${w}`);
  console.log(`${indexPath} checks out against ${input}`);
  return true;
}

async function main() {
  const { inputs, options } = parseArgs(process.argv.slice(2));
  if (inputs.length === 0) {
    usage();
    process.exit(1);
  }
  if ((options.out || options.check) && inputs.length !== 1) {
    console.error('--out and --check require exactly one input.');
    process.exit(1);
  }
  try {
    if (options.check) {
      await check(inputs[0], options);
    } else {
      for (const input of inputs) await generate(input, options);
    }
  } catch (cause) {
    console.error(`[fail] ${cause.message}`);
    process.exit(1);
  }
}

// Task 18: `verifyRoundTrip`/`verifyComputedStatistics` are now exported
// for `tools/gazetteer-conformance.mjs` to import and reuse -- which means
// this file can be `import`ed without running as a CLI. Only run `main()`
// when this file is the one actually invoked (`node tools/make-parquet-index.mjs …`),
// never when another script imports it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
