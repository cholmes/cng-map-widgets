#!/usr/bin/env node
// Gazetteer conformance checker (github.com/cholmes/cng-map-widgets, issue #1).
//
// A JSON Schema can check that a STAC Collection declares the right
// `gazetteer:*` fields. It cannot check the thing that actually makes the
// format work: that `name_norm` ascends byte-wise on its UTF-8 encoding, and
// that it was produced by the declared normalization. This tool checks that,
// against the real parquet data of a live catalog -- not just its metadata.
//
// Usage: node tools/gazetteer-conformance.mjs <url> [options]
// See tools/README.md.
//
// Accepts two document shapes (the catalogs are mid-migration, issue #1):
//  - a legacy manifest: top-level `spec` === 'cnmw-index/1.0' | 'cng-index/1.0'
//  - a STAC Collection: `type` === 'Collection' with an asset whose `roles`
//    include 'gazetteer-index'
//
// Technical notes this file depends on (see AGENTS.md "Pitfalls" #1 and #5):
//  - hyparquet needs `geoparquet: false` on the metadata call and `utf8: false`
//    on every read call to return raw strings/bytes instead of mangling them.
//  - `parquetMetadataAsync(file, opts)` -- the second argument is ALWAYS an
//    options object; a bare number is silently ignored.
//  - parquet INT64 (row counts) decodes as BigInt; coerce with Number().

import { normalizeName, parseParquetIndex, indexCovers } from '@cngeo/spec';
import { CONTRACT_COLUMNS } from '@cngeo/geocoder-core';
// `verifyRoundTrip`/`verifyComputedStatistics` are the SAME comparisons
// `make-parquet-index.mjs --check` runs against a sidecar it is validating
// before publication -- task 18 reuses them rather than reimplementing a
// second, possibly-diverging byte-offset/statistics comparison here. That
// file guards its own `main()` so importing it does not run its CLI.
import { verifyRoundTrip, verifyComputedStatistics } from './make-parquet-index.mjs';

let hyparquet;
let compressors;
try {
  hyparquet = await import('hyparquet');
  ({ compressors } = await import('hyparquet-compressors'));
} catch (cause) {
  console.error('This tool needs hyparquet and hyparquet-compressors to read parquet files.');
  console.error('They are not in package.json, but are resolvable transitively in this repo today.');
  console.error('If this now fails, install them explicitly:\n\n  npm i -D hyparquet hyparquet-compressors\n');
  console.error(`(import failed: ${cause.message})`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// CLI

function usage() {
  console.error('Usage: node tools/gazetteer-conformance.mjs <url> [options]');
  console.error();
  console.error('  <url>              A STAC Collection or legacy index.json manifest URL.');
  console.error();
  console.error('Options:');
  console.error('  --max-groups=<n>   Max row groups to sample for the sort/normalization');
  console.error('                     checks (default 300). Groups beyond this are evenly');
  console.error('                     subsampled across the file, not skipped from one end.');
  console.error('  --edge-rows=<n>    Rows read from the start and end of each sampled row');
  console.error('                     group (default 5).');
  console.error('  --concurrency=<n>  Parallel range requests (default 12).');
}

function parseArgs(argv) {
  const positional = [];
  const options = { maxGroups: 300, edgeRows: 5, concurrency: 12 };
  for (const arg of argv) {
    const m = /^--(max-groups|edge-rows|concurrency)=(\d+)$/.exec(arg);
    if (m) {
      const key = { 'max-groups': 'maxGroups', 'edge-rows': 'edgeRows', concurrency: 'concurrency' }[m[1]];
      options[key] = Number(m[2]);
    } else if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else {
      positional.push(arg);
    }
  }
  return { url: positional[0], options };
}

const { url, options } = parseArgs(process.argv.slice(2));
if (!url) {
  usage();
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Reporting

const results = [];
function report(status, message) {
  results.push({ status, message });
  console.log(`[${status}] ${message}`);
}

// ---------------------------------------------------------------------------
// Byte-wise UTF-8 comparison -- NOT JS default string comparison, NOT
// localeCompare. The sort guarantee is defined on the UTF-8 bytes.
function byteCompare(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function toNumber(v) {
  return typeof v === 'bigint' ? Number(v) : v;
}

/** Evenly spaced sample of `cap` indices out of `[0, total)`, always
 * including the first and last. Returns every index when total <= cap. */
function pickSampleIndices(total, cap) {
  if (total <= cap) return Array.from({ length: total }, (_, i) => i);
  if (cap <= 1) return [0];
  const picked = new Set();
  for (let i = 0; i < cap; i++) {
    picked.add(Math.round((i * (total - 1)) / (cap - 1)));
  }
  return [...picked].sort((a, b) => a - b);
}

/**
 * Walk a flat parquet `schema` array (thrift `SchemaElement[]`, `schema[0]`
 * the synthetic root) and return only its direct children, each flagged as
 * a struct (`num_children > 0`) or a leaf. A struct's children are flattened
 * inline immediately after it in the wire format, so a naive `.map(name)`
 * would list a struct's leaves as if they were top-level columns too.
 */
function topLevelSchemaColumns(schema) {
  function subtreeSize(index) {
    const numChildren = schema[index].num_children ?? 0;
    let size = 1;
    let seen = 0;
    while (seen < numChildren) {
      size += subtreeSize(index + size);
      seen += 1;
    }
    return size;
  }
  const out = [];
  let i = 1; // schema[0] is the synthetic root
  while (i < schema.length) {
    const el = schema[i];
    out.push({ name: el.name, isStruct: (el.num_children ?? 0) > 0 });
    i += subtreeSize(i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Fetch the document and detect its shape.

let doc;
try {
  const res = await fetch(url);
  if (!res.ok) {
    report('FAIL', `Could not fetch ${url}: HTTP ${res.status}`);
    process.exit(1);
  }
  doc = await res.json();
} catch (cause) {
  report('FAIL', `Could not fetch or parse ${url} as JSON: ${cause.message}`);
  process.exit(1);
}

const LEGACY_SPECS = new Set(['cnmw-index/1.0', 'cng-index/1.0']);
const shape = LEGACY_SPECS.has(doc.spec) ? 'legacy' : doc.type === 'Collection' && doc.assets ? 'stac' : 'unknown';

/** @type {{ parquetUrl: string, featureIdColumn: string, declaredRowGroups: number|undefined, declaredRowCount: number|undefined, sourceIsDefaultable: boolean }} */
let resolved;

if (shape === 'legacy') {
  const idx = doc.index;
  if (!idx || typeof idx.url !== 'string') {
    report('FAIL', `Structure: legacy manifest (spec "${doc.spec}") has no "index.url".`);
    process.exit(1);
  }
  report('PASS', `Structure: legacy manifest (spec "${doc.spec}"), index.url = "${idx.url}".`);
  resolved = {
    parquetUrl: new URL(idx.url, url).toString(),
    featureIdColumn: idx.feature_id_column ?? 'feature_id',
    declaredRowGroups: idx.row_groups,
    declaredRowCount: doc.rows,
    sourceIsDefaultable: typeof doc.source === 'string',
    assetKey: undefined, // legacy manifests have no STAC asset keys; the planning-sidecar lookup below is keyed differently for this shape.
  };
} else if (shape === 'stac') {
  const entries = Object.entries(doc.assets ?? {}).filter(([, asset]) => Array.isArray(asset.roles) && asset.roles.includes('gazetteer-index'));
  const primary = entries.find(([, asset]) => !asset.roles.includes('prominent')) ?? entries[0];
  if (!primary) {
    report('FAIL', 'Structure: STAC Collection has no asset with roles containing "gazetteer-index".');
    process.exit(1);
  }
  const [assetKey, asset] = primary;
  if (!asset.href) {
    report('FAIL', `Structure: asset "${assetKey}" (roles: ${JSON.stringify(asset.roles)}) has no "href".`);
    process.exit(1);
  }
  report('PASS', `Structure: STAC Collection, gazetteer-index asset "${assetKey}", href = "${asset.href}".`);
  resolved = {
    parquetUrl: new URL(asset.href, url).toString(),
    featureIdColumn: asset['gazetteer:feature_id_column'] ?? 'feature_id',
    declaredRowGroups: asset['gazetteer:row_groups'],
    declaredRowCount: asset['table:row_count'],
    sourceIsDefaultable: false, // no manifest-level default-source concept in the STAC shape
    assetKey, // task 18: what a declared planning sidecar's `cng:indexes` must name to bind to THIS asset.
  };
} else {
  report(
    'FAIL',
    'Structure: document is neither a recognized legacy manifest (top-level "spec" of ' +
      '"cnmw-index/1.0" or "cng-index/1.0") nor a STAC Collection ("type": "Collection" with "assets"). ' +
      `Got spec=${JSON.stringify(doc.spec)}, type=${JSON.stringify(doc.type)}.`
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 2 & 3 & 6. Open the parquet file, read its footer, check columns and
// declared counts.

let file;
let metadata;
try {
  file = await hyparquet.asyncBufferFromUrl({ url: resolved.parquetUrl, requestInit: { cache: 'no-store' } });
  metadata = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 65_536, geoparquet: false });
} catch (cause) {
  report('FAIL', `Could not read parquet footer at ${resolved.parquetUrl}: ${cause.message}`);
  process.exit(1);
}

const topLevel = topLevelSchemaColumns(metadata.schema);
const topLevelNames = new Set(topLevel.map((c) => c.name));

// --- Check 2: required columns ---
const REQUIRED = ['name', 'name_norm', 'level', 'bbox', resolved.featureIdColumn];
const missingRequired = [];
for (const col of REQUIRED) {
  if (col === 'bbox') continue; // handled specially below (struct or flat)
  if (!topLevelNames.has(col)) missingRequired.push(col);
}
const bboxStruct = topLevel.find((c) => c.name === 'bbox' && c.isStruct);
const flatBboxCols = ['xmin', 'ymin', 'xmax', 'ymax'];
const hasFlatBbox = flatBboxCols.every((c) => topLevelNames.has(c));
if (bboxStruct) {
  report('PASS', 'Required columns: "bbox" found as a STRUCT column (xmin/ymin/xmax/ymax children).' + (hasFlatBbox ? ' (Flat xmin/ymin/xmax/ymax top-level columns also present, redundantly.)' : ''));
} else if (hasFlatBbox) {
  report('PASS', 'Required columns: "bbox" found as four flat top-level columns (xmin, ymin, xmax, ymax).');
} else {
  missingRequired.push('bbox (neither a struct column nor flat xmin/ymin/xmax/ymax columns)');
}
if (missingRequired.length === 0) {
  report('PASS', `Required columns present: name, name_norm, level, bbox, ${resolved.featureIdColumn} (feature-id column).`);
} else {
  report('FAIL', `Required columns missing: ${missingRequired.join(', ')}.`);
}

// --- Check 3: recommended columns ---
const RECOMMENDED = ['country', 'country_name', 'parent_name', 'area_km2', 'source'];
const missingRecommended = RECOMMENDED.filter((c) => !topLevelNames.has(c));
for (const col of missingRecommended) {
  if (col === 'source' && resolved.sourceIsDefaultable) {
    report('WARN', `Recommended column "source" is absent from the parquet, but the manifest's top-level "source" field defaults it for every row (allowed per the manifest contract).`);
  } else {
    report('WARN', `Recommended column "${col}" is absent.`);
  }
}
if (missingRecommended.length === 0) report('PASS', `All recommended columns present: ${RECOMMENDED.join(', ')}.`);

// --- Check 6: declared counts vs the footer ---
const actualRowGroups = metadata.row_groups.length;
if (resolved.declaredRowGroups === undefined) {
  report('WARN', `Row-group count not declared; footer reports ${actualRowGroups} row groups.`);
} else if (Number(resolved.declaredRowGroups) === actualRowGroups) {
  report('PASS', `Declared row-group count (${resolved.declaredRowGroups}) matches the footer (${actualRowGroups}).`);
} else {
  report('FAIL', `Declared row-group count (${resolved.declaredRowGroups}) does NOT match the footer (${actualRowGroups}).`);
}

const actualRowCount = metadata.row_groups.reduce((sum, rg) => sum + Number(rg.num_rows), 0);
if (resolved.declaredRowCount === undefined) {
  report('WARN', `Row count not declared; footer reports ${actualRowCount} rows.`);
} else if (Number(resolved.declaredRowCount) === actualRowCount) {
  report('PASS', `Declared row count (${resolved.declaredRowCount}) matches the footer (${actualRowCount}).`);
} else {
  report('FAIL', `Declared row count (${resolved.declaredRowCount}) does NOT match the footer (${actualRowCount}).`);
}

// ---------------------------------------------------------------------------
// 4 & 5. Read actual rows: the sort guarantee, and the normalization
// round-trip. Both reuse the same sampled reads -- sampling intelligently
// (not reading all N million rows) is the whole point on a 409 MB / 9.4M-row
// index.

const rowGroupBounds = (() => {
  const bounds = [];
  let start = 0;
  for (const rg of metadata.row_groups) {
    const n = Number(rg.num_rows);
    bounds.push({ start, end: start + n, numRows: n });
    start += n;
  }
  return bounds;
})();

const sampledGroupIdx = pickSampleIndices(rowGroupBounds.length, options.maxGroups);

/** @type {{ idx: number, pos: 'first'|'last'|'whole', rowStart: number, rowEnd: number }[]} */
const reads = [];
for (const idx of sampledGroupIdx) {
  const b = rowGroupBounds[idx];
  if (b.numRows <= options.edgeRows * 2) {
    reads.push({ idx, pos: 'whole', rowStart: b.start, rowEnd: b.end });
  } else {
    reads.push({ idx, pos: 'first', rowStart: b.start, rowEnd: b.start + options.edgeRows });
    reads.push({ idx, pos: 'last', rowStart: b.end - options.edgeRows, rowEnd: b.end });
  }
}

const perGroup = new Map(); // idx -> { first: [{row, absIndex}], last: [...] }
let cursor = 0;
let readErrors = 0;
async function worker() {
  for (;;) {
    const i = cursor++;
    if (i >= reads.length) return;
    const r = reads[i];
    let rows;
    try {
      rows = await hyparquet.parquetReadObjects({
        file,
        metadata,
        columns: ['name', 'name_norm'],
        rowStart: r.rowStart,
        rowEnd: r.rowEnd,
        utf8: false,
        compressors,
      });
    } catch (cause) {
      readErrors += 1;
      console.error(`  (row read failed for group ${r.idx} [${r.rowStart}, ${r.rowEnd}): ${cause.message})`);
      continue;
    }
    const withIdx = rows.map((row, j) => ({ row, absIndex: r.rowStart + j }));
    let entry = perGroup.get(r.idx);
    if (!entry) {
      entry = {};
      perGroup.set(r.idx, entry);
    }
    if (r.pos === 'whole') {
      entry.first = withIdx;
      entry.last = withIdx;
    } else {
      entry[r.pos] = withIdx;
    }
  }
}
const workerCount = Math.max(1, Math.min(options.concurrency, reads.length));
await Promise.all(Array.from({ length: workerCount }, worker));

// --- Check 4: THE SORT GUARANTEE ---
// Decode name_norm bytes to UTF-8, decoded as BYTE_ARRAY (no utf8:false
// mangling since utf8:false was passed), so Node's native UTF-8 decode of
// those bytes equals byte order for comparison purposes via Buffer.compare
// below -- we re-encode the decoded string back to UTF-8 bytes for the
// comparison itself, so the comparison is genuinely byte-wise, not a
// default JS string compare.
let totalRowsChecked = 0;
let firstViolation = null;
let prevValue = null;
let prevAbsIndex = null;

for (const idx of sampledGroupIdx) {
  const entry = perGroup.get(idx);
  if (!entry) continue; // read failed; already logged
  const blocks = entry.first === entry.last ? [entry.first] : [entry.first, entry.last];
  for (const block of blocks) {
    for (const { row, absIndex } of block) {
      const value = row.name_norm;
      if (typeof value !== 'string') continue;
      totalRowsChecked += 1;
      if (prevValue !== null && !firstViolation && byteCompare(prevValue, value) > 0) {
        firstViolation = { prevAbsIndex, prevValue, absIndex, value };
      }
      prevValue = value;
      prevAbsIndex = absIndex;
    }
  }
}

if (firstViolation) {
  report(
    'FAIL',
    `Sort guarantee: name_norm does NOT ascend byte-wise. First violation between sampled row ${firstViolation.prevAbsIndex} ` +
      `(${JSON.stringify(firstViolation.prevValue)}) and sampled row ${firstViolation.absIndex} (${JSON.stringify(firstViolation.value)}).`
  );
} else {
  report(
    'PASS',
    `Sort guarantee: name_norm ascends byte-wise (Buffer.compare on UTF-8 bytes) across ${totalRowsChecked} sampled rows ` +
      `from ${sampledGroupIdx.length} of ${rowGroupBounds.length} row groups ` +
      `(${sampledGroupIdx.length < rowGroupBounds.length ? 'a sample: first/last ' + options.edgeRows + ' rows of each sampled group, evenly spaced across the file, plus the boundary between each consecutive sampled group' : 'every row group boundary, first/last ' + options.edgeRows + ' rows each'}).`
  );
}

// --- Check 5: normalization round-trip ---
const mismatches = [];
let normalizedChecked = 0;
for (const idx of sampledGroupIdx) {
  const entry = perGroup.get(idx);
  if (!entry) continue;
  const seen = new Set();
  const blocks = entry.first === entry.last ? [entry.first] : [entry.first, entry.last];
  for (const block of blocks) {
    for (const { row, absIndex } of block) {
      if (seen.has(absIndex)) continue; // dedupe the 'whole' case
      seen.add(absIndex);
      if (typeof row.name !== 'string' || typeof row.name_norm !== 'string') continue;
      normalizedChecked += 1;
      const computed = normalizeName(row.name);
      if (computed !== row.name_norm) {
        mismatches.push({ absIndex, name: row.name, stored: row.name_norm, computed });
      }
    }
  }
}

if (mismatches.length > 0) {
  report('FAIL', `Normalization round-trip: ${mismatches.length} of ${normalizedChecked} sampled rows have normalizeName(name) !== stored name_norm.`);
  for (const m of mismatches.slice(0, 10)) {
    console.log(`       row ${m.absIndex}: name=${JSON.stringify(m.name)} stored=${JSON.stringify(m.stored)} computed=${JSON.stringify(m.computed)}`);
  }
  if (mismatches.length > 10) console.log(`       ... and ${mismatches.length - 10} more.`);
} else {
  report('PASS', `Normalization round-trip: normalizeName(name) === stored name_norm for all ${normalizedChecked} sampled rows.`);
}

if (readErrors > 0) {
  report('WARN', `${readErrors} row-group range read(s) failed and were skipped; the sample above is smaller than requested.`);
}

// ---------------------------------------------------------------------------
// 7. The planning sidecar (`cng-pqidx/1.0`, spec-draft/parquet-sidecar.md),
// and -- when it carries one -- its `computed_statistics`/data-derived
// geometry bbox (pqidx 1.1, §6.9), IF declared. Optional everywhere: a
// catalog that declares neither is still a conformant gazetteer, so
// absence is WARN, never FAIL. What is checked is exactly what the real
// Geocoder requires before it will plan from one (index-loader.js's
// `planFromSidecar`): it parses, it covers the contract columns the file
// actually has, it carries name_norm statistics to binary-search, and a
// round-trip of it reproduces the real footer -- the same comparison
// `make-parquet-index.mjs --check` runs on a publisher's own machine
// before they publish it, reused here rather than reimplemented.

// Any MINOR of major 1, matching `index-loader.js`'s
// `PLANNING_INDEX_SPEC_PATTERN` and `@cngeo/spec`'s own reader (spec-draft
// §6.8 rule 1: only a MAJOR bump means refuse). An exact `1.0` test here
// WARNed a publisher who wrote `cng-pqidx/1.1` -- the version §6.9's
// additive block invites -- that the Geocoder would ignore their sidecar,
// which after review finding I2 is not true of either half.
const PLANNING_INDEX_SPEC_PATTERN = /^cng-pqidx\/1\.\d+$/;

/** @returns {{ declared: boolean, url?: string, unusable?: string }} */
function findDeclaredPlanningSidecar() {
  if (shape === 'legacy') {
    const pi = doc.index?.planning_index;
    if (!pi || typeof pi !== 'object' || typeof pi.url !== 'string' || !pi.url) return { declared: false };
    if (typeof pi.spec !== 'string' || !PLANNING_INDEX_SPEC_PATTERN.test(pi.spec)) {
      return { declared: true, unusable: `declares index.planning_index.spec ${JSON.stringify(pi.spec)}, not a "cng-pqidx/1.x"` };
    }
    return { declared: true, url: new URL(pi.url, url).toString() };
  }
  // STAC: an asset with roles including "index", bound by `cng:indexes` to
  // the gazetteer-index asset's own key -- mirrors index-loader.js's
  // `resolvePlanningIndex`, including its "keep looking past an invalid
  // candidate" rule.
  let firstInvalid;
  for (const asset of Object.values(doc.assets ?? {})) {
    if (!asset || typeof asset !== 'object') continue;
    if (!Array.isArray(asset.roles) || !asset.roles.includes('index')) continue;
    if (asset['cng:indexes'] !== resolved.assetKey) continue;
    if (typeof asset.href !== 'string' || !asset.href) continue;
    const spec = asset['cng:index_spec'];
    if (typeof spec === 'string' && PLANNING_INDEX_SPEC_PATTERN.test(spec)) return { declared: true, url: new URL(asset.href, url).toString() };
    if (!firstInvalid) {
      firstInvalid = {
        declared: true,
        unusable: spec === undefined ? 'bound by cng:indexes, but declares no cng:index_spec' : `unsupported cng:index_spec ${JSON.stringify(spec)}`,
      };
    }
  }
  return firstInvalid ?? { declared: false };
}

async function checkPlanningSidecar(sidecarUrl) {
  let text;
  try {
    const res = await fetch(sidecarUrl, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  } catch (cause) {
    report('FAIL', `Planning sidecar (cng-pqidx/1.0): could not fetch ${sidecarUrl}: ${cause.message}`);
    return;
  }

  let index;
  try {
    index = parseParquetIndex(text);
  } catch (cause) {
    report('FAIL', `Planning sidecar (cng-pqidx/1.0): ${sidecarUrl} does not parse as a valid cng-pqidx document: ${cause.message}`);
    return;
  }
  report('PASS', `Planning sidecar (cng-pqidx/1.0): ${sidecarUrl} parses (${index.row_groups.num_rows.length} row groups, ${index.num_rows} rows).`);

  if (typeof index.file.byte_length === 'number' && index.file.byte_length !== file.byteLength) {
    report('FAIL', `Planning sidecar: file.byte_length (${index.file.byte_length}) does not match the real parquet's byte length (${file.byteLength}) -- it describes a different build of the file.`);
  } else {
    report('PASS', `Planning sidecar: file.byte_length matches the real parquet (${file.byteLength} bytes).`);
  }

  // Coverage of the contract columns (geocoder-core's CONTRACT_COLUMNS) the
  // FILE actually has -- a sidecar that covers fewer would silently plan a
  // read that decodes fewer columns than the footer path does. Mirrors
  // `planFromSidecar`'s own coverage test exactly.
  const fileColumns = Array.isArray(index.coverage.file_columns) ? index.coverage.file_columns : topLevelSchemaColumns(index.schema).map((c) => c.name);
  const required = CONTRACT_COLUMNS.map((c) => (c === 'feature_id' ? resolved.featureIdColumn : c)).filter((c) => fileColumns.includes(c));
  const covers = indexCovers(index, required);
  if (covers.ok) {
    report('PASS', `Planning sidecar: covers every contract column the file has (${required.join(', ')}).`);
  } else {
    report('FAIL', `Planning sidecar: does not cover contract column(s) the file has: ${covers.missing.join(', ')}.`);
  }

  // name_norm statistics: what `findCandidateGroups` binary-searches. Without
  // them a client still plans correctly (§9.2's fallback), but uselessly --
  // every row group looks like a candidate.
  const nameNormCol = index.columns.find((c) => c.path === 'name_norm');
  const hasNameNormStats = index.coverage.statistics.includes('name_norm') && Boolean(nameNormCol) && Array.isArray(nameNormCol.min) && Array.isArray(nameNormCol.max);
  if (hasNameNormStats) {
    report('PASS', 'Planning sidecar: name_norm statistics (min/max per row group) are present.');
  } else {
    report('FAIL', 'Planning sidecar: name_norm statistics are missing -- a client can plan from this sidecar, but every query would scan every row group.');
  }

  // The round-trip: this sidecar must describe the SAME file whose real
  // footer is already open as `metadata` (fetched for the sort/
  // normalization checks above) -- same offsets, lengths, statistics and
  // geometry bbox per row group, for every covered column.
  try {
    verifyRoundTrip(index, metadata);
    report('PASS', 'Planning sidecar: round-trip matches the real parquet footer (byte offsets/lengths, statistics, geometry bbox) for every covered column.');
  } catch (cause) {
    report('FAIL', `Planning sidecar: round-trip mismatch against the real footer: ${cause.message}`);
  }

  // Computed statistics (pqidx 1.1, §6.9): re-derived from the DATA, not
  // the footer, so there is nothing for verifyRoundTrip to compare against
  // above -- this is the one part of the document that can be wrong
  // without `verifyRoundTrip` noticing. Sampled to <= 10 row groups (the
  // brief's bound): a conformance tool spot-checks a publisher's claim, it
  // does not re-read their whole catalog.
  if (index.computedStatistics || index.geometry?.derived === 'data') {
    const n = index.row_groups.num_rows.length;
    const sampleGroups = pickSampleIndices(n, 10);
    try {
      await verifyComputedStatistics(index, file, metadata, { sampleGroups });
      const parts = [...(index.computedStatistics ? Object.keys(index.computedStatistics) : []), ...(index.geometry?.derived === 'data' ? [`${index.geometry.column} (geometry bbox)`] : [])];
      report('PASS', `Computed statistics (pqidx 1.1): re-derived from data on ${sampleGroups.length} of ${n} row group(s) and matched the declaration for: ${parts.join(', ')}.`);
    } catch (cause) {
      report('FAIL', `Computed statistics (pqidx 1.1): ${cause.message}`);
    }
  } else {
    report('WARN', 'Computed statistics (pqidx 1.1): not declared.');
  }
}

const planningDecl = findDeclaredPlanningSidecar();
if (!planningDecl.declared) {
  report('WARN', 'Planning sidecar (cng-pqidx/1.0): not declared.');
} else if (planningDecl.unusable) {
  report('WARN', `Planning sidecar (cng-pqidx/1.0): a candidate asset was found, but it ${planningDecl.unusable} -- the real Geocoder would ignore it and fall back to the footer.`);
} else {
  await checkPlanningSidecar(planningDecl.url);
}

// ---------------------------------------------------------------------------
// 8. The vocabulary sidecar (`cng-gazvocab/1.0`, task 15): the distinct
// first tokens of in-scope `name_norm` rows, each with the row-group span
// it occupies. Also optional -- WARN on absence. What is checked: it
// parses, `source.byte_length` names THIS build of the index, its tokens
// are sorted ascending byte-wise (the same guarantee the index itself
// makes), and -- sampled to <= 50 tokens (the brief's bound) -- each
// sampled token really does prefix a row's name_norm somewhere in the
// first row group of its declared span.

const VOCABULARY_SPEC = 'cng-gazvocab/1.0';

/** @returns {{ declared: boolean, url?: string }} */
function findDeclaredVocabulary() {
  if (shape === 'legacy') {
    const v = doc.vocabulary;
    if (v && typeof v === 'object' && typeof v.url === 'string' && v.url) return { declared: true, url: new URL(v.url, url).toString() };
    return { declared: false };
  }
  for (const asset of Object.values(doc.assets ?? {})) {
    if (asset && Array.isArray(asset.roles) && asset.roles.includes('gazetteer-vocabulary') && typeof asset.href === 'string' && asset.href) {
      return { declared: true, url: new URL(asset.href, url).toString() };
    }
  }
  return { declared: false };
}

async function checkVocabulary(vocabUrl) {
  let vdoc;
  try {
    const res = await fetch(vocabUrl, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    vdoc = await res.json();
  } catch (cause) {
    report('FAIL', `Vocabulary sidecar (cng-gazvocab/1.0): could not fetch ${vocabUrl}: ${cause.message}`);
    return;
  }
  if (vdoc.spec !== VOCABULARY_SPEC) {
    report('FAIL', `Vocabulary sidecar: unexpected spec ${JSON.stringify(vdoc.spec)} (expected ${JSON.stringify(VOCABULARY_SPEC)}).`);
    return;
  }

  // source.byte_length: a vocabulary is a statement about ONE BUILD of the
  // index's own parquet, the same one already open as `file` (fetched for
  // the sort/normalization checks above). A mismatch means every span in
  // the document describes a different file's row groups, so nothing past
  // this point can be checked meaningfully.
  const declaredBytes = vdoc.source?.byte_length;
  if (typeof declaredBytes !== 'number') {
    report('WARN', 'Vocabulary sidecar: source.byte_length is absent; cannot confirm which build of the index it describes.');
  } else if (declaredBytes !== file.byteLength) {
    report('FAIL', `Vocabulary sidecar: source.byte_length (${declaredBytes}) does not match the real parquet's byte length (${file.byteLength}) -- it describes a different build of the index (republished?).`);
    return;
  } else {
    report('PASS', `Vocabulary sidecar: source.byte_length matches the real parquet (${file.byteLength} bytes).`);
  }

  const rawTokens = Array.isArray(vdoc.tokens) ? vdoc.tokens : [];
  if (rawTokens.length === 0) {
    report('FAIL', 'Vocabulary sidecar: declares no tokens.');
    return;
  }

  let sortViolation = null;
  for (let i = 1; i < rawTokens.length; i++) {
    const prev = rawTokens[i - 1]?.[0];
    const cur = rawTokens[i]?.[0];
    if (typeof prev === 'string' && typeof cur === 'string' && byteCompare(prev, cur) > 0) {
      sortViolation = { i, prev, cur };
      break;
    }
  }
  if (sortViolation) {
    report('FAIL', `Vocabulary sidecar: tokens are not sorted ascending byte-wise; first violation at index ${sortViolation.i} (${JSON.stringify(sortViolation.prev)} > ${JSON.stringify(sortViolation.cur)}).`);
  } else {
    report('PASS', `Vocabulary sidecar: ${rawTokens.length} tokens sorted ascending byte-wise.`);
  }

  const groupCount = rowGroupBounds.length; // the real file's row groups, already computed above
  const sampleIdx = pickSampleIndices(rawTokens.length, 50);
  const groupRowCache = new Map();
  async function rowsOfGroup(g) {
    if (groupRowCache.has(g)) return groupRowCache.get(g);
    const bounds = rowGroupBounds[g];
    const rows = await hyparquet.parquetReadObjects({ file, metadata, columns: ['name_norm'], rowStart: bounds.start, rowEnd: bounds.end, compressors });
    groupRowCache.set(g, rows);
    return rows;
  }

  let malformed = 0;
  let outOfRange = 0;
  const unmatched = [];
  let checked = 0;
  for (const idx of sampleIdx) {
    const entry = rawTokens[idx];
    if (!Array.isArray(entry) || entry.length < 3 || typeof entry[0] !== 'string' || !entry[0] || !Number.isFinite(entry[1]) || !Number.isFinite(entry[2])) {
      malformed += 1;
      continue;
    }
    const [token, firstGroup, lastGroup] = entry;
    if (firstGroup < 0 || lastGroup >= groupCount || firstGroup > lastGroup) {
      outOfRange += 1;
      continue;
    }
    checked += 1;
    let rows;
    try {
      rows = await rowsOfGroup(firstGroup);
    } catch (cause) {
      unmatched.push({ token, firstGroup, lastGroup, reason: `row group read failed: ${cause.message}` });
      continue;
    }
    const hit = rows.some((r) => typeof r.name_norm === 'string' && r.name_norm.startsWith(token));
    if (!hit) unmatched.push({ token, firstGroup, lastGroup, reason: `no row.name_norm in row group ${firstGroup} (its span's first group) starts with it` });
  }

  if (malformed > 0) report('FAIL', `Vocabulary sidecar: ${malformed} of ${sampleIdx.length} sampled token entries are malformed (not [string, number, number]).`);
  if (outOfRange > 0) report('FAIL', `Vocabulary sidecar: ${outOfRange} of ${sampleIdx.length} sampled tokens declare a row-group span outside [0, ${groupCount}).`);
  if (unmatched.length > 0) {
    report('FAIL', `Vocabulary sidecar: ${unmatched.length} of ${checked} checked tokens do not prefix any row.name_norm in their declared span.`);
    for (const u of unmatched.slice(0, 10)) console.log(`       token ${JSON.stringify(u.token)} [${u.firstGroup}, ${u.lastGroup}]: ${u.reason}`);
    if (unmatched.length > 10) console.log(`       ... and ${unmatched.length - 10} more.`);
  }
  if (malformed === 0 && outOfRange === 0 && unmatched.length === 0) {
    report('PASS', `Vocabulary sidecar: all ${checked} sampled tokens (of ${rawTokens.length} total) prefix a real row.name_norm within their declared span.`);
  }
}

const vocabDecl = findDeclaredVocabulary();
if (!vocabDecl.declared) {
  report('WARN', 'Vocabulary sidecar (cng-gazvocab/1.0): not declared.');
} else {
  await checkVocabulary(vocabDecl.url);
}

// ---------------------------------------------------------------------------
// Summary

const failCount = results.filter((r) => r.status === 'FAIL').length;
const warnCount = results.filter((r) => r.status === 'WARN').length;
const passCount = results.filter((r) => r.status === 'PASS').length;
console.log();
console.log(`Summary: ${passCount} passed, ${warnCount} warned, ${failCount} failed.`);
process.exit(failCount > 0 ? 1 : 0);
