#!/usr/bin/env node
// HISTORICAL (2027-01-01). Candidates A (the `cng-pqidx/1.0` planning
// sidecar) and C1 (the `cng-gazvocab/1.0` vocabulary sidecar) were measured
// and then REMOVED from the client by owner decision: `@cngeo/geocoder-core`
// no longer discovers or reads either declaration. This script still runs --
// it calls nothing that was removed, only `tools/make-parquet-index.mjs`
// (which stays, and serves extract-core's pqidx consumers) -- but the
// collections it writes now declare fields no client acts on, so a
// `measure.mjs` run against one measures the plain footer path. Kept for
// reproduction of the documents RESULTS.md's measurements were taken
// against; not a live build step.
//
// Task 10 -- candidate A: build a real `cng-pqidx/1.0` planning sidecar for
// each live catalog's gazetteer-index parquet, and an amended LOCAL copy of
// that catalog's manifest/collection that declares it (the parquet href
// stays the live, absolute `https://data.source.coop/...` URL; only the
// sidecar's own href is local). `serve.mjs` serves this directory so
// `measure.mjs --url http://localhost:<port>/<catalog>.collection.json` can
// read through it -- task 8/9's discovery + planning code in
// `@cngeo/geocoder-core` is what actually engages the sidecar; this script
// only builds the documents it reads.
//
//   node experiments/e15-gazetteer-sidecars/serve.mjs 8315 &
//   node experiments/e15-gazetteer-sidecars/build.mjs [catalog ...]
//
// Default (no args): overture, stlouis, bexar. geoBoundaries is the
// full-load control -- sidecars only ever apply to the RANGE path
// (`manifest.index.planning_index`, read by `openRangeIndex`'s `sidecar`
// option, task 9), and geoBoundaries' `strategy` is `'full'` (it downloads
// the whole 3.9 MB index and never opens a footer at all) -- so there is
// nothing for a sidecar to plan. It is deliberately not in this script;
// RESULTS.md's Candidate A section measures one geoboundaries scenario
// against the LIVE catalog directly and shows it unchanged from Task 6's
// control, which is the confirmation the brief asks for.
//
// For each catalog this writes, under `out/`:
//   <catalog>.pqidx.json           the sidecar (cng-pqidx/1.0)
//   <catalog>.collection.json      the amended manifest/collection, sidecar wired
//   <catalog>-broken.collection.json  same, but the sidecar href 404s --
//                                      the fallback demo (RESULTS.md step 2)
//
// Later modes write their own files and touch none of the above:
//   --computed    <catalog>.bcomputed.*          (task 13, candidate B)
//   --prominent   <catalog>.prominent.parquet    (task 14 baseline)
//                 <catalog>.prominent.collection.json
//   --vocabulary  <catalog>.gazvocab.json        (task 15, candidate C1)
//                 <catalog>.vocab.collection.json
//                 <catalog>.vocab-broken.collection.json
//
// The sidecar href is written ABSOLUTE (`http://localhost:<port>/...`), not
// relative, for a reason worth recording rather than hiding: a RELATIVE
// `index.planning_index.url` on the legacy (non-STAC) manifest path is
// never resolved against the manifest's own URL the way `index.url` and
// `prominent_index.url` are -- `geocoder.js` reads
// `manifest.index?.planning_index` and hands it to `openRangeIndex`'s
// `sidecar` option verbatim, with no `resolveManifestUrl` call in between.
// A relative href there reaches Node's/the browser's `fetch` unresolved and
// fails (`TypeError: Failed to parse URL from ./overture.pqidx.json` in
// Node; a same-document-relative resolution in a browser, which would
// silently point at the wrong place whenever the collection and sidecar
// aren't siblings). Confirmed live against this script's first draft,
// which wrote a relative href and measured `planningSource: 'footer'` with
// a `PLANNING_INDEX_FAILED`/`fetch-failed` warning on every Overture query
// -- i.e. a candidate-A run that never engaged the sidecar at all. The
// STAC path (St. Louis, Bexar) does not have this bug: `attachPlanningIndex`
// (index-loader.js, task 8) resolves the asset href during
// `normalizeStacGazetteerCollection`, before `geocoder.js` ever sees it.
// Writing an absolute href here sidesteps the legacy-manifest gap for
// measurement purposes; RESULTS.md and the task report flag it as a real
// bug worth its own follow-up (`geocoder.js` should resolve
// `manifest.index.planning_index.url` the same way it resolves
// `index.url`/`prominent_index.url`).

import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { CONTRACT_COLUMNS } from '../../packages/geocoder-core/src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const OUT_DIR = join(HERE, 'out');
mkdirSync(OUT_DIR, { recursive: true });
const MAKE_INDEX = join(ROOT, 'tools', 'make-parquet-index.mjs');
const PLANNING_SPEC = 'cng-pqidx/1.0';
const LOCAL_ORIGIN = `http://localhost:${process.env.E15_PORT ?? 8315}`;

const CATALOGS = {
  overture: {
    kind: 'manifest',
    liveUrl: 'https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json',
  },
  stlouis: {
    kind: 'stac',
    liveUrl: 'https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json',
  },
  bexar: {
    kind: 'stac',
    liveUrl: 'https://data.source.coop/isaaccorley/210maps/boundaries/bexar-gazetteer/collection.json',
  },
};

// Task 13 (candidate B measurement): `--computed-stats`/`--computed-bbox`
// (pqidx 1.1, task 12) per catalog. Overture's index has a `population`
// column; St. Louis and Bexar do not (confirmed against each catalog's own
// contract ∩ schema column list above) -- so only Overture gets a
// `maxPopulation` bound, and all three get a `minLevel` (data-derived,
// preferred over the footer's own `level` stats) and a `bbox` covering
// (`derived: 'data'`) from the `bbox` struct column every manifest/STAC
// gazetteer index already carries (the manifest contract's required `bbox`
// column, read in `geocoder.js` as `row.bbox.xmin`/etc -- a plain struct,
// not a list, so `--computed-bbox bbox` applies cleanly).
const COMPUTED_STATS = {
  overture: { stats: ['level', 'population'], bbox: 'bbox' },
  stlouis: { stats: ['level'], bbox: 'bbox' },
  bexar: { stats: ['level'], bbox: 'bbox' },
};

// Task 14 (the prominent-subset baseline): the non-address levels to keep
// in each catalog's prominent subset -- everything the fuzzy fallback
// (fuzzy.js) is meant to scan. St. Louis and Bexar both declare no
// `prominent_index` today (unlike Overture, whose 12.9 MB prominent asset
// is already live), so the fuzzy fallback that `search()` falls back to
// after an empty prefix match currently has nothing to scan there (it
// scans the eagerly-loaded prominent index only, never range reads --
// AGENTS.md pitfall-adjacent note under Recipe 1). Level 3 is `class:
// 'address'` on both catalogs (confirmed against a live sample, five rows
// in, and against the row counts this script prints) and is deliberately
// excluded: an address-level typo is handled by the SEPARATE retry ladder
// (alias/interpolated/directional/suffix/relaxed, Recipe 1b), which reads
// the range index directly and has nothing to do with `prominent_index` --
// including addresses in this subset would bloat it for no fuzzy-fallback
// benefit, since the ladder never consults `_prominentFull` at all.
// Overture is not here: it already has a live prominent index, so there is
// nothing for this script to build for it.
const PROMINENT_LEVELS = {
  stlouis: [0, 1, 2],
  bexar: [1, 2],
};

/**
 * Task 15 (candidate C1): which levels a catalog's VOCABULARY sidecar
 * covers -- `null` meaning "every level", for a catalog with no address
 * rows at all.
 *
 * The same exclusion, for the same reason, as `PROMINENT_LEVELS`: level 3
 * is `class: 'address'` on both St. Louis and Bexar, an address typo is
 * the address ladder's job (Recipe 1b), and the first token of an address
 * row's `name_norm` is a HOUSE NUMBER -- so including those levels would
 * fill the vocabulary with "2106", "2108", "2110" and so on, which is
 * both enormous and useless to fuzzy-match against. Overture has no
 * address levels, so its scope is everything.
 *
 * The scope is recorded in the document (`scope.levels`) rather than left
 * implicit: a client that knows the vocabulary excludes addresses knows
 * what a miss means.
 */
const VOCABULARY_LEVELS = {
  overture: null,
  stlouis: [0, 1, 2],
  bexar: [1, 2],
};

/**
 * `schema[0]` is the synthetic root; every real top-level column is a
 * subtree starting right after it. A struct (`bbox`, `geometry_ref`)
 * flattens its leaf fields inline in the same array, so this walk skips
 * each group's subtree rather than listing its children as columns of
 * their own -- the same algorithm geocoder-core's own
 * `topLevelSchemaColumnNames` (index-loader.js) uses, duplicated here
 * because this tool script has no reason to import geocoder-core
 * internals.
 * @param {readonly { name: string, num_children?: number }[]} schema
 */
function topLevelColumnNames(schema) {
  function subtreeSize(i) {
    const numChildren = schema[i].num_children ?? 0;
    let size = 1;
    let seen = 0;
    while (seen < numChildren) {
      size += subtreeSize(i + size);
      seen += 1;
    }
    return size;
  }
  const names = [];
  let i = 1;
  while (i < schema.length) {
    names.push(schema[i].name);
    i += subtreeSize(i);
  }
  return names;
}

/** @param {string} url @param {number} [byteLength] */
async function readTopLevelColumns(url, byteLength) {
  const file = await hyparquet.asyncBufferFromUrl({ url, byteLength, requestInit: { cache: 'no-store' } });
  // A large footer (Overture: ~2.1 MB of thrift) needs a bigger first guess
  // than hyparquet's tuned-for-small-index default, or it just costs a
  // second round trip to get the same answer -- either way this is a single
  // schema read, not the full sidecar build, so a slightly larger
  // speculative fetch is the cheaper trade.
  const metadata = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 3_000_000, geoparquet: false });
  return topLevelColumnNames(metadata.schema);
}

/** `CONTRACT_COLUMNS` intersected against what this file's schema actually has. */
function contractColumns(schemaColumns) {
  const available = new Set(schemaColumns);
  return CONTRACT_COLUMNS.filter((c) => available.has(c));
}

/** Resolve a (possibly relative) href against the document's own URL. */
function resolveHref(docUrl, href) {
  return new URL(href, docUrl).href;
}

function runMakeIndex(parquetUrl, columns, outPath, extraArgs = []) {
  const args = [MAKE_INDEX, parquetUrl, '--columns', columns.join(','), '--stats', 'name_norm,level', '--out', outPath, ...extraArgs];
  console.log(`$ node ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`);
  const output = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
  process.stdout.write(output);
}

/**
 * The fraction of the sidecar's own bytes spent on `name_norm`'s min/max
 * statistic strings -- the A-truncation decision's input (brief step 3):
 * "are name_norm min/max strings dominant?".
 */
function stringStatsWeight(sidecarPath) {
  const raw = readFileSync(sidecarPath, 'utf8');
  const totalBytes = Buffer.byteLength(raw);
  const doc = JSON.parse(raw);
  const nameNorm = doc.columns.find((c) => c.path === 'name_norm');
  const minBytes = nameNorm?.min ? Buffer.byteLength(JSON.stringify(nameNorm.min)) : 0;
  const maxBytes = nameNorm?.max ? Buffer.byteLength(JSON.stringify(nameNorm.max)) : 0;
  return { totalBytes, minBytes, maxBytes, fraction: totalBytes ? (minBytes + maxBytes) / totalBytes : 0 };
}

/**
 * @param {object} cfg
 * @param {{ suffix: string, extraArgs: string[] } | null} [variant] Task 13's
 *   `--computed` mode: a different output filename stem (so candidate A's own
 *   `overture.pqidx.json`/`overture.collection.json` are never touched) and
 *   the two pqidx-1.1 flags (`COMPUTED_STATS`, above) appended to the
 *   generator invocation. `null` (the default) is candidate A, byte-for-byte
 *   as Task 10 left it.
 */
async function buildOverture(cfg, variant = null) {
  const suffix = variant?.suffix ?? '';
  const manifest = JSON.parse(await (await fetch(cfg.liveUrl)).text());
  const parquetUrl = resolveHref(cfg.liveUrl, manifest.index.url);
  const footerMetadataBytes = manifest.index.footer_metadata_bytes;
  const schemaColumns = await readTopLevelColumns(parquetUrl, manifest.index.size);
  const columns = contractColumns(schemaColumns);
  console.log(`\n== overture${suffix} ==\nparquet: ${parquetUrl}\ncolumns (contract ∩ schema, ${columns.length}): ${columns.join(', ')}`);

  const sidecarPath = join(OUT_DIR, `overture${suffix}.pqidx.json`);
  runMakeIndex(parquetUrl, columns, sidecarPath, variant?.extraArgs ?? []);
  const sidecarBytes = statSync(sidecarPath).size;
  console.log(`overture${suffix}: sidecar ${sidecarBytes} bytes vs footer_metadata_bytes ${footerMetadataBytes} bytes (${(footerMetadataBytes / sidecarBytes).toFixed(1)}x smaller)`);

  const amended = JSON.parse(JSON.stringify(manifest));
  amended.index.url = parquetUrl; // absolute, live -- was relative against the live manifest's own URL
  if (amended.prominent_index?.url) amended.prominent_index.url = resolveHref(cfg.liveUrl, amended.prominent_index.url);
  amended.index.planning_index = { url: `${LOCAL_ORIGIN}/overture${suffix}.pqidx.json`, spec: PLANNING_SPEC };
  writeFileSync(join(OUT_DIR, `overture${suffix}.collection.json`), JSON.stringify(amended, null, 2));

  if (!variant) {
    const broken = JSON.parse(JSON.stringify(amended));
    broken.index.planning_index = { url: `${LOCAL_ORIGIN}/overture-missing.pqidx.json`, spec: PLANNING_SPEC };
    writeFileSync(join(OUT_DIR, 'overture-broken.collection.json'), JSON.stringify(broken, null, 2));
  }

  return { catalog: 'overture', sidecarBytes, footerMetadataBytes, sidecarPath, columns };
}

/** @param {string} catalog @param {object} cfg @param {{ suffix: string, extraArgs: string[] } | null} [variant] */
async function buildStac(catalog, cfg, variant = null) {
  const suffix = variant?.suffix ?? '';
  const collection = JSON.parse(await (await fetch(cfg.liveUrl)).text());
  const entries = Object.entries(collection.assets ?? {});
  const [dataKey, dataAsset] = entries.find(([, a]) => Array.isArray(a.roles) && a.roles.includes('gazetteer-index'));
  const parquetUrl = resolveHref(cfg.liveUrl, dataAsset.href);
  const footerMetadataBytes = dataAsset['gazetteer:footer_metadata_bytes'];
  const schemaColumns = await readTopLevelColumns(parquetUrl, dataAsset['file:size']);
  const columns = contractColumns(schemaColumns);
  console.log(`\n== ${catalog}${suffix} ==\nparquet: ${parquetUrl} (asset "${dataKey}")\ncolumns (contract ∩ schema, ${columns.length}): ${columns.join(', ')}`);

  const sidecarPath = join(OUT_DIR, `${catalog}${suffix}.pqidx.json`);
  runMakeIndex(parquetUrl, columns, sidecarPath, variant?.extraArgs ?? []);
  const sidecarBytes = statSync(sidecarPath).size;
  console.log(`${catalog}${suffix}: sidecar ${sidecarBytes} bytes vs footer_metadata_bytes ${footerMetadataBytes} bytes (${(footerMetadataBytes / sidecarBytes).toFixed(1)}x smaller)`);

  const amended = JSON.parse(JSON.stringify(collection));
  amended.assets[dataKey].href = parquetUrl; // absolute, live
  amended.assets[`${dataKey}-pqidx`] = {
    href: `${LOCAL_ORIGIN}/${catalog}${suffix}.pqidx.json`,
    type: 'application/json',
    title: `${dataAsset.title ?? dataKey} -- cng-pqidx/1.0 planning sidecar${variant ? ' (computed statistics, task 13)' : ''}`,
    roles: ['index'],
    'cng:indexes': dataKey,
    'cng:index_spec': PLANNING_SPEC,
  };
  writeFileSync(join(OUT_DIR, `${catalog}${suffix}.collection.json`), JSON.stringify(amended, null, 2));

  if (!variant) {
    const broken = JSON.parse(JSON.stringify(amended));
    broken.assets[`${dataKey}-pqidx`].href = `${LOCAL_ORIGIN}/${catalog}-missing.pqidx.json`;
    writeFileSync(join(OUT_DIR, `${catalog}-broken.collection.json`), JSON.stringify(broken, null, 2));
  }

  return { catalog, sidecarBytes, footerMetadataBytes, sidecarPath, columns };
}

/** `--computed-stats a,b[,...]` / `--computed-bbox <col>` CLI args for one catalog's `COMPUTED_STATS` entry. */
function computedExtraArgs(catalog) {
  const spec = COMPUTED_STATS[catalog];
  const args = [];
  if (spec.stats?.length) args.push('--computed-stats', spec.stats.join(','));
  if (spec.bbox) args.push('--computed-bbox', spec.bbox);
  return args;
}

/**
 * Task 14: build `<catalog>.prominent.parquet` -- a strict row subset of
 * the live gazetteer-index parquet, kept to `PROMINENT_LEVELS[catalog]`
 * (non-address levels), SAME schema and SAME sort (the source is already
 * sorted ascending by `name_norm`, byte-wise, and filtering rows preserves
 * that order with no re-sort needed) -- plus an amended LOCAL collection
 * declaring it as `roles: ["gazetteer-index","prominent"]`, per the STAC
 * mapping `normalizeStacGazetteerCollection` reads (index-loader.js:
 * an asset with roles `gazetteer-index`+`prominent` becomes
 * `manifest.prominent_index`).
 *
 * Built by decoding the WHOLE source parquet with hyparquet (every
 * top-level column, not just `CONTRACT_COLUMNS` -- "same schema" means the
 * real schema, since `loadFullIndex` decodes every column it is handed,
 * not a projection) and re-encoding the kept rows with the exact same
 * `metadata.schema` array via hyparquet-writer's `parquetWriteBuffer`.
 * Verified round-trip-faithful on a live sample before this was wired in
 * (struct columns like `bbox` decode to plain objects and re-encode
 * unchanged; `JSON.stringify` of the read-back rows was byte-identical to
 * the filtered source rows). zstd is unavailable in hyparquet-writer (same
 * constraint `@cngeo/extract-core`'s geoparquet writer documents) --
 * `parquetWriteBuffer`'s default codec is SNAPPY, which this uses as-is;
 * fine for a local baseline, noted rather than hidden.
 * @param {string} catalog
 * @param {{ liveUrl: string }} cfg
 */
async function buildProminentSubset(catalog, cfg) {
  const keepLevels = PROMINENT_LEVELS[catalog];
  if (!keepLevels) {
    throw new Error(`no PROMINENT_LEVELS entry for "${catalog}" (known: ${Object.keys(PROMINENT_LEVELS).join(', ')})`);
  }
  const keep = new Set(keepLevels);

  const collection = JSON.parse(await (await fetch(cfg.liveUrl)).text());
  const assetEntries = Object.entries(collection.assets ?? {});
  const [dataKey, dataAsset] = assetEntries.find(([, a]) => Array.isArray(a.roles) && a.roles.includes('gazetteer-index') && !a.roles.includes('prominent'));
  const parquetUrl = resolveHref(cfg.liveUrl, dataAsset.href);
  console.log(`\n== ${catalog} prominent subset (keep levels ${keepLevels.join(',')}) ==\nparquet: ${parquetUrl}`);

  const file = await hyparquet.asyncBufferFromUrl({ url: parquetUrl, byteLength: dataAsset['file:size'], requestInit: { cache: 'no-store' } });
  const metadata = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 3_000_000, geoparquet: false });
  const allRows = await hyparquet.parquetReadObjects({ file, metadata, compressors });
  const filtered = allRows.filter((r) => keep.has(r.level));
  const columns = topLevelColumnNames(metadata.schema);
  const columnData = columns.map((name) => ({ name, data: filtered.map((r) => r[name]) }));

  // Same schema array as the source, unmodified: every column is kept, so
  // there is no subtree to prune and no `num_children` to recompute.
  const buf = parquetWriteBuffer({ columnData, schema: metadata.schema });
  const parquetPath = join(OUT_DIR, `${catalog}.prominent.parquet`);
  writeFileSync(parquetPath, new Uint8Array(buf));
  const writtenMeta = await hyparquet.parquetMetadataAsync(buf, { geoparquet: false });
  const footerMetadataBytes = Number(writtenMeta.metadata_length) + 8; // thrift footer + the 4-byte length field + "PAR1"

  console.log(
    `${catalog} prominent: ${allRows.length} total rows -> ${filtered.length} kept (levels ${keepLevels.join(',')}), ` +
      `${buf.byteLength} bytes, ${writtenMeta.row_groups.length} row group(s), footer_metadata_bytes ${footerMetadataBytes}`,
  );

  // Built from the LIVE collection directly (not candidate A's or B's
  // already-amended copy): this baseline isolates the prominent-index
  // effect on its own, with no planning sidecar and no computed
  // statistics layered in.
  const amended = JSON.parse(JSON.stringify(collection));
  amended.assets[dataKey].href = parquetUrl; // absolute, live -- same treatment as every other variant here
  amended.assets[`${dataKey}-prominent`] = {
    href: `${LOCAL_ORIGIN}/${catalog}.prominent.parquet`,
    type: 'application/vnd.apache.parquet',
    title: `${dataAsset.title ?? dataKey} -- prominent subset, non-address rows (task 14 baseline)`,
    roles: ['gazetteer-index', 'prominent'],
    'file:size': buf.byteLength,
    'table:row_count': filtered.length,
    'gazetteer:row_groups': writtenMeta.row_groups.length,
    'gazetteer:footer_metadata_bytes': footerMetadataBytes,
  };
  writeFileSync(join(OUT_DIR, `${catalog}.prominent.collection.json`), JSON.stringify(amended, null, 2));

  return { catalog, totalRows: allRows.length, keptRows: filtered.length, bytes: buf.byteLength, rowGroups: writtenMeta.row_groups.length };
}

/**
 * Task 15 (candidate C1): build `<catalog>.gazvocab.json` -- the
 * `cng-gazvocab/1.0` vocabulary sidecar -- plus an amended LOCAL
 * manifest/collection declaring it.
 *
 * What it is: the distinct FIRST TOKENS of `name_norm` over the in-scope
 * rows (`VOCABULARY_LEVELS`), each with the contiguous span of row groups
 * it occupies. The span is contiguous *because* the index is sorted
 * byte-wise by `name_norm` and a first token is a prefix of it, so every
 * row whose name starts with one token sits in one run; the generator
 * asserts that rather than assuming it, and says so if a catalog turns out
 * not to be sorted the way its contract promises.
 *
 * Only `name_norm` and `level` are read (a projected full-column read, not
 * the whole file), and row-group membership comes from the footer's own
 * `num_rows` per group rather than from any per-row column.
 *
 * Declared two ways, per catalog kind:
 *  - STAC: an asset with `roles: ["gazetteer-vocabulary"]`, which
 *    `normalizeStacGazetteerCollection` maps to `manifest.vocabulary`.
 *  - legacy `cnmw-index/1.0`: `vocabulary: { url }` at the top level,
 *    which `geocoder.js` reads directly (and, unlike
 *    `index.planning_index.url`, resolves against the manifest's own URL
 *    -- so a relative href would work here too; this writes absolute for
 *    consistency with every other variant in this script).
 * @param {string} catalog
 * @param {{ kind: string, liveUrl: string }} cfg
 */
async function buildVocabulary(catalog, cfg) {
  if (!(catalog in VOCABULARY_LEVELS)) {
    throw new Error(`no VOCABULARY_LEVELS entry for "${catalog}" (known: ${Object.keys(VOCABULARY_LEVELS).join(', ')})`);
  }
  const keepLevels = VOCABULARY_LEVELS[catalog];
  const keep = keepLevels === null ? null : new Set(keepLevels);

  const doc = JSON.parse(await (await fetch(cfg.liveUrl)).text());
  let parquetUrl;
  let byteLength;
  let dataKey;
  if (cfg.kind === 'manifest') {
    parquetUrl = resolveHref(cfg.liveUrl, doc.index.url);
    byteLength = doc.index.size;
  } else {
    const entries = Object.entries(doc.assets ?? {});
    const found = entries.find(([, a]) => Array.isArray(a.roles) && a.roles.includes('gazetteer-index') && !a.roles.includes('prominent'));
    dataKey = found[0];
    parquetUrl = resolveHref(cfg.liveUrl, found[1].href);
    byteLength = found[1]['file:size'];
  }
  console.log(`\n== ${catalog} vocabulary (levels ${keepLevels === null ? 'all' : keepLevels.join(',')}) ==\nparquet: ${parquetUrl}`);

  const file = await hyparquet.asyncBufferFromUrl({ url: parquetUrl, byteLength, requestInit: { cache: 'no-store' } });
  const metadata = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 3_000_000, geoparquet: false });
  const rows = await hyparquet.parquetReadObjects({ file, metadata, columns: ['name_norm', 'level'], compressors });

  // Row-group boundaries from the footer: `rowGroupOf(i)` for the i-th row
  // of the file, in file order, which is the order `parquetReadObjects`
  // returns them in.
  const groupEnds = [];
  let cumulative = 0;
  for (const g of metadata.row_groups) {
    cumulative += Number(g.num_rows);
    groupEnds.push(cumulative);
  }
  let group = 0;
  const spans = new Map(); // token -> [firstGroup, lastGroup]
  let kept = 0;
  let outOfOrder = 0;
  let previousToken = '';
  for (let i = 0; i < rows.length; i++) {
    while (group < groupEnds.length - 1 && i >= groupEnds[group]) group++;
    const row = rows[i];
    if (keep && !keep.has(row.level)) continue;
    const nameNorm = typeof row.name_norm === 'string' ? row.name_norm : '';
    const token = nameNorm.split(' ')[0];
    if (!token) continue;
    kept++;
    const existing = spans.get(token);
    if (existing) {
      if (group < existing[1]) outOfOrder++; // a span that is not contiguous: see below
      existing[1] = Math.max(existing[1], group);
    } else {
      if (token < previousToken) outOfOrder++;
      spans.set(token, [group, group]);
    }
    previousToken = token;
  }

  // The contiguity claim, checked rather than asserted. A non-zero count
  // here means the index is not sorted byte-wise by `name_norm` the way
  // the manifest contract promises -- the spans would then be wrong (too
  // wide, never too narrow, since they are min/max) and worth knowing
  // about before anyone reads them.
  if (outOfOrder > 0) {
    console.warn(`${catalog} vocabulary: WARNING -- ${outOfOrder} token(s) out of sort order; the index may not be name_norm-sorted`);
  }

  const tokens = [...spans.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([token, [first, last]]) => [token, first, last]);
  const vocab = {
    spec: 'cng-gazvocab/1.0',
    source: { href: parquetUrl, byte_length: byteLength },
    scope: { levels: keepLevels === null ? (doc['gazetteer:levels'] ?? doc.levels ?? null) : keepLevels },
    tokens,
  };
  const outPath = join(OUT_DIR, `${catalog}.gazvocab.json`);
  const json = JSON.stringify(vocab);
  writeFileSync(outPath, json);
  const rawBytes = Buffer.byteLength(json);
  console.log(
    `${catalog} vocabulary: ${rows.length} rows -> ${kept} in scope -> ${tokens.length} distinct first tokens, ` +
      `${rawBytes} raw bytes (${(rawBytes / 1024 / 1024).toFixed(2)} MiB), ${metadata.row_groups.length} row group(s)`,
  );

  const amended = JSON.parse(JSON.stringify(doc));
  const vocabHref = `${LOCAL_ORIGIN}/${catalog}.gazvocab.json`;
  if (cfg.kind === 'manifest') {
    amended.index.url = parquetUrl; // absolute, live -- same treatment as every other variant here
    if (amended.prominent_index?.url) amended.prominent_index.url = resolveHref(cfg.liveUrl, amended.prominent_index.url);
    amended.vocabulary = { url: vocabHref };
  } else {
    amended.assets[dataKey].href = parquetUrl;
    amended.assets[`${dataKey}-gazvocab`] = {
      href: vocabHref,
      type: 'application/json',
      title: `${amended.assets[dataKey].title ?? dataKey} -- cng-gazvocab/1.0 vocabulary sidecar (task 15)`,
      roles: ['gazetteer-vocabulary'],
    };
  }
  writeFileSync(join(OUT_DIR, `${catalog}.vocab.collection.json`), JSON.stringify(amended, null, 2));

  // The fallback demo, the same shape candidate A's `-broken` variant has:
  // a declared vocabulary whose href 404s must cost one `VOCABULARY_FAILED`
  // warning and nothing else.
  const broken = JSON.parse(JSON.stringify(amended));
  const brokenHref = `${LOCAL_ORIGIN}/${catalog}-missing.gazvocab.json`;
  if (cfg.kind === 'manifest') broken.vocabulary = { url: brokenHref };
  else broken.assets[`${dataKey}-gazvocab`].href = brokenHref;
  writeFileSync(join(OUT_DIR, `${catalog}.vocab-broken.collection.json`), JSON.stringify(broken, null, 2));

  return { catalog, rows: rows.length, kept, tokens: tokens.length, rawBytes };
}

async function main() {
  const argv = process.argv.slice(2);
  // Task 13: `--computed` builds the B-computed variant instead of
  // candidate A's (Task 10) -- different filenames (`<catalog>.bcomputed.*`),
  // `--computed-stats`/`--computed-bbox` added to the generator call.
  // Candidate A's own `out/<catalog>.pqidx.json`/`.collection.json` are
  // never touched by this mode (or vice versa): each writes only its own
  // suffixed files.
  const computed = argv.includes('--computed');
  // Task 14: `--prominent` is its own mode, mutually exclusive with the
  // sidecar-building modes above -- it builds ONLY the prominent-subset
  // baseline (`<catalog>.prominent.parquet`/`.collection.json`) for
  // whichever of `stlouis`/`bexar` were requested (both, if none were),
  // and returns before any of candidate A/B's sidecar logic runs. Overture
  // is silently skipped even if named: it already has a live prominent
  // index (see `PROMINENT_LEVELS`'s comment), so there is nothing to build.
  const prominent = argv.includes('--prominent');
  // Task 15: `--vocabulary` is its own mode on the same pattern -- it
  // builds ONLY `<catalog>.gazvocab.json` + `<catalog>.vocab.collection.json`
  // (+ `.vocab-broken.`) and returns before any sidecar logic runs. All
  // three catalogs are in scope here, unlike `--prominent`: Overture is
  // the interesting one for the byte budget (5.6M rows), and a vocabulary
  // is orthogonal to whether a catalog already publishes a prominent
  // index.
  const vocabulary = argv.includes('--vocabulary');
  const requested = argv.filter((a) => a !== '--computed' && a !== '--prominent' && a !== '--vocabulary');
  if (vocabulary) {
    const keys = requested.length ? requested : Object.keys(VOCABULARY_LEVELS);
    const built = [];
    for (const key of keys) {
      if (!CATALOGS[key] || !(key in VOCABULARY_LEVELS)) {
        console.error(`unknown catalog "${key}" for --vocabulary (known: ${Object.keys(VOCABULARY_LEVELS).join(', ')})`);
        process.exit(1);
      }
      built.push(await buildVocabulary(key, CATALOGS[key]));
    }
    console.log('\n== vocabulary sizes ==');
    for (const b of built) {
      console.log(`${b.catalog}: ${b.tokens} distinct first tokens, ${b.rawBytes} raw bytes (${(b.rawBytes / 1024 / 1024).toFixed(2)} MiB), from ${b.kept}/${b.rows} rows in scope`);
    }
    return;
  }
  if (prominent) {
    const keys = requested.length ? requested.filter((k) => k !== 'overture') : Object.keys(PROMINENT_LEVELS);
    for (const key of keys) {
      if (!PROMINENT_LEVELS[key]) {
        console.error(`unknown catalog "${key}" for --prominent (known: ${Object.keys(PROMINENT_LEVELS).join(', ')})`);
        process.exit(1);
      }
      await buildProminentSubset(key, CATALOGS[key]);
    }
    return;
  }
  const keys = requested.length ? requested : Object.keys(CATALOGS);
  const results = [];
  for (const key of keys) {
    const cfg = CATALOGS[key];
    if (!cfg) {
      console.error(`unknown catalog "${key}" (known: ${Object.keys(CATALOGS).join(', ')}; geoboundaries is deliberately not here -- see header comment)`);
      process.exit(1);
    }
    const variant = computed ? { suffix: '.bcomputed', extraArgs: computedExtraArgs(key) } : null;
    const result = cfg.kind === 'manifest' ? await buildOverture(cfg, variant) : await buildStac(key, cfg, variant);
    results.push(result);
  }

  console.log('\n== string-stats weight (A-truncation input) ==');
  for (const r of results) {
    const w = stringStatsWeight(r.sidecarPath);
    console.log(
      `${r.catalog}: name_norm min+max strings = ${w.minBytes + w.maxBytes} / ${w.totalBytes} bytes ` +
        `(${(w.fraction * 100).toFixed(1)}%)${w.fraction >= 0.3 ? '  >= 30% -- truncation warranted per the brief\'s rule' : '  < 30% -- truncation NOT warranted'}`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
