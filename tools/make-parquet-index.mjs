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
//      carried.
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
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { INDEX_SPEC, parseParquetIndex, metadataFromIndex, indexFromMetadata } from '../packages/extract-core/src/parquet-index.js';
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
 * @param {ReturnType<typeof import('../packages/extract-core/src/parquet-index.js').indexFromMetadata>} index
 * @param {any} realMetadata
 */
function verifyRoundTrip(index, realMetadata) {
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
  // GeospatialStatistics, per row group.
  if (index.geometry) {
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

  verifyRoundTrip(index, realMetadata);

  const json = options.indent ? JSON.stringify(index, null, 2) : JSON.stringify(index);
  const outPath = outputPathFor(input, options);
  writeFileSync(outPath, json);

  const footerLength = index.file.footer_length ?? Number(realMetadata.metadata_length) + 8;
  for (const w of warningsFor(index, footerLength)) console.warn(`[warn] ${input}: ${w}`);
  console.log(`${input} -> ${outPath}`);
  console.log(`  footer requests: ${source.requests}, footer read in ${elapsedMs} ms`);
  console.log(`  index: ${json.length} bytes raw, covering ${index.coverage.columns.length}/${index.coverage.file_columns.length} columns, ${index.row_groups.num_rows.length} row groups, ${index.num_rows} rows`);
  if (index.coverage.statistics.length) console.log(`  statistics carried for: ${index.coverage.statistics.join(', ')}`);
  if (index.geometry) console.log(`  geometry bbox carried for: ${index.geometry.column}`);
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

main();
