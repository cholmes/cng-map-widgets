// @cngeo/extract-core -- the in-memory engine: `source.kind: 'memory'`.
//
// Why this exists. Every format writer in this system (geojson, geoparquet,
// and the plugins: gpkg, shapefile, flatgeobuf, csv, esrijson) is reachable
// only through `download()`, and `download()`'s only engine reads parquet
// over HTTP range requests. A host that has ALREADY decoded the rows -- a
// working copy (`working-copy.js`), a table the user is looking at,
// anything the page holds -- had no way to say "write these features as a
// GeoPackage" without re-reading the source file it already read.
//
// This module is that way in, and it is deliberately a *source kind* rather
// than a new public function: a memory dataset is a `DatasetDescriptor`
// like any other, so the whole of `download()` -- the synchronously-returned
// handle, its state machine, progress events, pause/resume/cancel, the
// ceiling gate, sinks, the lazy format registry -- works over it unchanged.
// Nothing in download.js knows about this file except which engine to pick.
//
// What it is NOT: a reader. It issues no request, opens no footer, prunes
// nothing (there is nothing to prune: the rows are already here). The
// `planning`/`pruning` phases are therefore trivially empty and `reading`
// means "iterating the array this host handed us".
//
// Filtering. `area` and `filter` are applied exactly as the hyparquet
// engine applies them -- the same `rowMatchesArea`, the same
// `evaluateWhere`, the same `filter.columns` projection and `filter.limit`
// -- so one call site can swap a remote dataset for a memory one and get
// the same answer. A host that has already filtered its rows (the normal
// case: a working copy IS the filter's result) passes `area: null` and a
// filter with no `where`, and every row is written. That is the honest
// reading of "filters may already be applied by the host": this engine does
// not assume either way, it just does what it is told.

import { CngError, CancelledError } from '@cngeo/spec';
import { boundedExact, boundedRange, capBounded } from './bounded.js';
import { resolveOutputColumns } from './columns.js';
import { evaluateWhere } from './predicate.js';
import { timeRowPredicate } from './prune.js';
import { rowMatchesArea } from './spatial.js';
import { requirementsOf } from './ceiling.js';
import { assertSpatialFilterCrs, normalizeDeclaredCrs } from './crs.js';
import { bboxOfAnyGeometry, decodeWkbGeometry } from './wkb-geometry.js';

/** `DatasetDescriptor.source.kind` for a dataset whose rows are already in memory. */
export const MEMORY_SOURCE_KIND = 'memory';

/** `Engine.id` of the engine that reads one. */
export const MEMORY_ENGINE_ID = 'memory';

/**
 * Rows per delivered batch, and therefore the granularity of the `reading`
 * progress events and of a cancel.
 *
 * It is a plain constant, not an option: a batch here costs no request and
 * no decode, so the only thing the number trades is how often a UI hears
 * about progress against the per-batch overhead of a format writer. 2,048
 * puts a 500,000-row working copy -- `COPY_MAX_ROWS`, the largest copy this
 * package will hold -- at 245 progress events, which is the same order as
 * the row-group count of a real parquet download.
 */
export const MEMORY_BATCH_ROWS = 2048;

/**
 * How many geometries `avgGeometryBytes` is sampled from. Every format's
 * `estimateBytes` is driven by that one number (see `formats/geojson.js`'s
 * `estimateGeoJsonBytes`), and measuring it over every row of a large copy
 * would cost a full pass before a byte is written.
 */
const GEOMETRY_SAMPLE = 200;

/**
 * Build a `DatasetDescriptor` over rows a host has already decoded.
 *
 * `rows` are plain objects with the geometry **stripped out** and
 * `geometries` is the parallel array of lon/lat GeoJSON geometry objects
 * (`null` for a row with none) -- which is exactly the shape a working copy
 * holds (`createWorkingCopy`/`appendToWorkingCopy`'s `rows`/`geometries`),
 * so `createMemoryDataset(copy)` is the intended call. A host whose rows
 * carry their geometry inline instead may omit `geometries`, and the
 * geometry is read from `row[geometryColumn]`; raw WKB bytes are accepted
 * there too, since every writer in this system normalizes either shape
 * (`decodeWkbGeometry`).
 *
 * **The descriptor this returns is NOT serializable.** `source.rows` and
 * `source.geometries` are the host's own live arrays, by reference: nothing
 * is copied, so a 500,000-row copy costs nothing to wrap, and in exchange a
 * memory dataset cannot travel in a `DownloadRequest` (`JSON.stringify`
 * would try to write every row) and must not be put in one. Everything else
 * that reads a descriptor sees a small, serializable stand-in instead --
 * `Estimate.requestDigest` is computed over `{ kind: 'memory', rowCount }`,
 * never over the rows.
 *
 * @param {{
 *   id?: string,
 *   title?: string,
 *   rows: readonly Record<string, unknown>[],
 *   geometries?: readonly (object|null)[],
 *   columns?: readonly { name: string, type?: string }[],
 *   geometryColumn?: string|null,
 *   crs?: string|null,
 *   attribution?: readonly import('@cngeo/spec').AreaAttribution[],
 * }} input
 * @returns {import('./types.js').DatasetDescriptor}
 */
export function createMemoryDataset(input) {
  if (!input || typeof input !== 'object') {
    throw new CngError('createMemoryDataset needs an object with rows.', 'DATASET_UNSUPPORTED', { context: { field: 'input' } });
  }
  const rows = input.rows;
  if (!Array.isArray(rows)) {
    throw new CngError('createMemoryDataset needs `rows` to be an array of row objects.', 'DATASET_UNSUPPORTED', { context: { field: 'rows' } });
  }
  const geometries = input.geometries ?? null;
  if (geometries !== null && !Array.isArray(geometries)) {
    throw new CngError('createMemoryDataset needs `geometries` to be an array parallel to `rows`, or absent.', 'DATASET_UNSUPPORTED', {
      context: { field: 'geometries' },
    });
  }
  if (geometries && geometries.length !== rows.length) {
    throw new CngError(`createMemoryDataset: \`geometries\` has ${geometries.length} entries for ${rows.length} rows; they must be parallel.`, 'DATASET_UNSUPPORTED', {
      context: { field: 'geometries', rows: rows.length, geometries: geometries.length },
    });
  }
  const geometryColumn = input.geometryColumn ?? 'geometry';
  // One normalizer for the whole package. A second, case-sensitive alias table
  // used to live here, so the documented `'lonlat'` was accepted while
  // `'LONLAT'`, `'WGS84'` and the URN spellings passed `download()`'s gate as
  // themselves and were then refused inside a writer -- after the sink, and so
  // after the reader's save dialog. An absent `crs` is the documented lon/lat
  // default rather than `normalizeDeclaredCrs`'s "unknown", so it is mapped
  // here and not there.
  const crs = input.crs == null ? 'OGC:CRS84' : normalizeDeclaredCrs(input.crs);

  // The geometry column is a column of this table even when the host's own
  // `columns` list left it out -- a working copy's does, because its rows
  // do not carry one. Every format's `estimateBytes` decides whether to
  // model geometry bytes at all by looking for this name in the schema
  // (`estimateGeoJsonBytes`'s `geometryKept`), so leaving it absent made a
  // geometry-carrying download model itself as if `dropGeometry` were set.
  const declared = [...(input.columns ?? inferColumns(rows))];
  if (!declared.some((c) => c.name === geometryColumn)) declared.push({ name: geometryColumn, type: 'geometry' });

  return {
    spec: 'cng-dataset/1.0',
    id: input.id ?? 'memory',
    ...(input.title === undefined ? {} : { title: input.title }),
    source: /** @type {any} */ ({ kind: MEMORY_SOURCE_KIND, rows, geometries }),
    table: {
      geometryColumn,
      geometryEncoding: 'WKB',
      crs,
      bbox: { kind: 'none' },
      rowCount: rows.length,
      columns: declared,
    },
    attribution: /** @type {any} */ (input.attribution ? [...input.attribution] : []),
  };
}

/** Whether this descriptor's rows are already in memory. @param {{ source?: { kind?: string } }|null|undefined} dataset */
export function isMemoryDataset(dataset) {
  return dataset?.source?.kind === MEMORY_SOURCE_KIND;
}

/** Column names off the first row, for a host that declared none. @param {readonly Record<string, unknown>[]} rows */
function inferColumns(rows) {
  return Object.keys(rows[0] ?? {}).map((name) => ({ name }));
}

/**
 * An `Engine` over `createMemoryDataset()`'s descriptor.
 *
 * `capabilities` matches the hyparquet engine's (`['bbox', 'intersects']`):
 * with the geometry already decoded, the exact test is simply available,
 * and `'clip'` is no more implemented here than anywhere else (pitfall 12).
 * @returns {import('./types.js').Engine}
 */
export function createMemoryEngine() {
  return {
    id: MEMORY_ENGINE_ID,
    capabilities: ['bbox', 'intersects'],
    async plan(dataset, area, filter) {
      return { dataset, area, filter, plan: planMemory(dataset, area, filter, this.capabilities) };
    },
    async run(enginePlan, onBatch, ctx) {
      return runMemoryPlan(enginePlan, onBatch, ctx);
    },
  };
}

/**
 * The synthetic, request-free equivalent of `planRequest()`.
 *
 * It returns the same shape, field for field, because `finalizeEstimate()`
 * reads a plan rather than a dataset: reusing it is what keeps the ceiling
 * gate, the warning codes, `Estimate.prune`'s narration and
 * `requestDigest` identical on this path instead of growing a second,
 * subtly different estimate.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * @param {import('@cngeo/spec').Area|null} area
 * @param {import('./types.js').FilterSpec} filter
 * @param {readonly string[]} capabilities
 */
export function planMemory(dataset, area, filter, capabilities = ['bbox', 'intersects']) {
  if (!isMemoryDataset(dataset)) {
    throw new CngError('The memory engine only reads a dataset built by createMemoryDataset().', 'DATASET_UNSUPPORTED', {
      context: { kind: dataset?.source?.kind ?? null },
    });
  }
  // The same refusals `planRequest` makes, in the same order, so a filter
  // this build cannot honour is refused identically whichever engine runs
  // (pitfall 12: `clip`, `whereSql` and a dissolved Area are all refused).
  for (const req of requirementsOf(filter, area)) {
    if (!capabilities.includes(req)) {
      throw new CngError(`This filter needs an engine with the "${req}" capability.`, 'FILTER_REQUIRES_ENGINE', { context: { requirement: req } });
    }
  }

  const source = /** @type {any} */ (dataset.source);
  /** @type {readonly Record<string, unknown>[]} */
  const rows = source.rows;
  /** @type {readonly (object|null)[]|null} */
  const geometries = source.geometries ?? null;
  const table = dataset.table ?? { geometryColumn: 'geometry', geometryEncoding: 'WKB', crs: 'OGC:CRS84', bbox: { kind: 'none' } };
  // `createMemoryDataset` normalizes every lon/lat alias a host may pass to
  // `'OGC:CRS84'`, so this is inert for the rows a map hands over -- it
  // fires only for a host that declared a projected CRS of its own, where
  // `rowMatchesArea` would otherwise compare eastings with longitudes and
  // match nothing. The same refusal `planRequest` makes, as the rest of
  // this function's refusals already are.
  assertSpatialFilterCrs(table.crs, area);
  const geometryColumn = table.geometryColumn ?? 'geometry';

  const allColumns = table.columns?.map((c) => c.name) ?? Object.keys(rows[0] ?? {});
  // No covering: a memory dataset has no bbox columns to include or strip,
  // so `includeBbox` has nothing to act on (the same no-op it is for any
  // dataset without one -- pitfall 10).
  const outputColumns = resolveOutputColumns(filter.columns, allColumns, geometryColumn, []);

  const batches = Math.ceil(rows.length / MEMORY_BATCH_ROWS);
  const narration = { before: batches, after: batches, basis: 'rows are already in memory; there is nothing to prune' };

  const filtering = Boolean(area) || Boolean(filter.where?.length) || Boolean(filter.time);
  let rowsBounded = filtering
    ? // Same shape as the hyparquet engine's unprunable case: how many of
      // these rows match is not knowable without doing the match, which is
      // the work itself. `exact: false` and the `estimate-wide` warning say
      // so rather than guessing confidently.
      boundedRange(0, rows.length, Math.round(rows.length * 0.5), false)
    : boundedExact(rows.length);
  if (filter.limit !== undefined) rowsBounded = capBounded(rowsBounded, filter.limit);

  return {
    // `resolved` is the SERIALIZABLE stand-in, never the rows: it is what
    // `finalizeEstimate` hashes into `requestDigest` (a `JSON.stringify` of
    // the real source would walk every row) and what `DownloadResult`
    // reports attribution from.
    resolved: { ...dataset, source: { kind: MEMORY_SOURCE_KIND, rowCount: rows.length }, table },
    table,
    geometryColumn,
    covering: { kind: 'none' },
    perPart: [],
    droppedTimeColumns: [],
    partStages: [],
    rowGroupBboxStage: { stage: 'row-group-bbox', ...narration },
    rowGroupStatsStage: { stage: 'row-group-stats', ...narration },
    rowGroupWhereStage: { stage: 'row-group-where', ...narration },
    whereDecidable: false,
    whereStatsSeen: false,
    avgGeometryBytes: sampleGeometryBytes(rows, geometries, geometryColumn),
    parts: [],
    partsKey: null,
    selectedParts: [],
    // A batch is this path's row group: it is the unit progress counts and
    // a cancel land on, so reporting the batch count keeps
    // `Estimate.rowGroups` meaning "how many times `onBatch` will fire".
    allRowGroupsTotal: batches,
    selectedRowGroupsTotal: batches,
    maxRowsBeforeLimit: rows.length,
    outputColumns,
    readColumns: outputColumns,
    readBytes: boundedExact(0),
    rows: rowsBounded,
    indexNotes: [],
    metadataSource: 'memory',
    requests: 0,
    coalesce: null,
    // Engine-private, read only by `runMemoryPlan` -- the live arrays.
    inMemory: true,
    memoryRows: rows,
    memoryGeometries: geometries,
  };
}

/**
 * The dataset's own average geometry bytes per row, for
 * `FormatPlugin.estimateBytes`.
 *
 * On the parquet path this is read out of the footer -- the geometry
 * column's compressed bytes over its rows (`prune.js`'s
 * `avgColumnBytesPerRow`). There is no footer here, so it is modelled from
 * a sample of the geometries themselves at WKB's own widths: 16 bytes a
 * position, 9 for a geometry's header, 4 for each ring/part count. That is
 * the same quantity the footer reports (WKB bytes, uncompressed), which is
 * what every `estimateBytes` multiplies by its own measured expansion
 * factor.
 *
 * @param {readonly Record<string, unknown>[]} rows
 * @param {readonly (object|null)[]|null} geometries
 * @param {string} geometryColumn
 * @returns {number|null}
 */
function sampleGeometryBytes(rows, geometries, geometryColumn) {
  const n = rows.length;
  if (n === 0) return null;
  const step = Math.max(1, Math.floor(n / GEOMETRY_SAMPLE));
  let bytes = 0;
  let seen = 0;
  for (let i = 0; i < n; i += step) {
    const g = geometryAt(rows, geometries, geometryColumn, i);
    seen += 1;
    if (g == null) continue;
    bytes += g instanceof Uint8Array ? g.byteLength : approxWkbBytes(g);
  }
  return seen === 0 ? null : bytes / seen;
}

/** WKB's own byte width for a GeoJSON geometry, without encoding it. @param {any} geometry */
function approxWkbBytes(geometry) {
  const coords = geometry?.coordinates;
  if (!Array.isArray(coords)) return 9;
  let positions = 0;
  let groups = 0;
  const walk = (node) => {
    if (typeof node[0] === 'number') {
      positions += 1;
      return;
    }
    groups += 1;
    for (const child of node) walk(child);
  };
  walk(coords);
  return 9 + groups * 4 + positions * 16;
}

/**
 * One row's geometry. `geometries[i]` when the host supplied the parallel
 * array (a working copy's shape), else `row[geometryColumn]` for rows that
 * carry it inline. Either a GeoJSON geometry object or raw WKB bytes; every
 * writer normalizes both, so neither is converted here.
 * @param {readonly Record<string, unknown>[]} rows
 * @param {readonly (object|null)[]|null} geometries
 * @param {string} geometryColumn
 * @param {number} i
 */
function geometryAt(rows, geometries, geometryColumn, i) {
  if (geometries) return geometries[i] ?? null;
  return /** @type {any} */ (rows[i]?.[geometryColumn]) ?? null;
}

/**
 * Walk the rows, in order, applying the same per-row filter the hyparquet
 * engine applies, and hand each batch to `onBatch`.
 *
 * Cancellation and pause work exactly as they do on the parquet path and
 * for the same reason: `ctx.onProgress` is awaited after every batch, which
 * is how `download.js` implements `pause()`/`resume()` and how it turns an
 * aborted signal into a `CancelledError` -- the engine needs no primitive
 * of its own. The signal is also checked directly either side of that
 * await, so a cancel is noticed even when a caller installed no progress
 * hook at all.
 *
 * @param {{ area: import('@cngeo/spec').Area|null, filter: any, plan: ReturnType<typeof planMemory> }} enginePlan
 * @param {(batch: import('./types.js').FeatureBatch) => Promise<void>} onBatch
 * @param {{ signal?: AbortSignal, onProgress?: (p: object) => void|Promise<void>, limit?: number }} ctx
 */
async function runMemoryPlan(enginePlan, onBatch, ctx) {
  const { area, filter, plan } = enginePlan;
  const rows = plan.memoryRows;
  const geometries = plan.memoryGeometries;
  const { geometryColumn, outputColumns } = plan;
  const signal = ctx.signal;
  const limit = filter.limit;
  const total = rows.length;

  const timeColumn = plan.table?.timeColumn ?? null;
  const timeOk = timeColumn ? timeRowPredicate(filter.time) : null;
  const wantsExactGeometry = filter.spatial?.mode === 'intersects' || filter.spatial?.mode === 'clip';
  const keepGeometry = outputColumns.includes(geometryColumn);

  let written = 0;
  let scanned = 0;
  let batchesDone = 0;

  for (let start = 0; start < total; start += MEMORY_BATCH_ROWS) {
    if (signal?.aborted) throw new CancelledError();
    const end = Math.min(total, start + MEMORY_BATCH_ROWS);
    /** @type {Record<string, unknown>[]} */
    const matchedRows = [];
    /** @type {unknown[]} */
    const matchedGeometries = [];

    for (let i = start; i < end; i++) {
      const row = rows[i];
      const geometry = geometryAt(rows, geometries, geometryColumn, i);
      if (area) {
        // A row with no geometry can never match a spatial filter -- the
        // same rule `engine-hyparquet.js` applies, and the reason it only
        // applies when there IS an area: a geometry-less row is a row like
        // any other to an unfiltered download.
        if (geometry == null) continue;
        const decoded = normalizeGeometry(geometry);
        const featureBBox = bboxOfAnyGeometry(decoded);
        if (!rowMatchesArea({ featureBBox, featureGeometry: wantsExactGeometry ? decoded : undefined }, area, filter.spatial)) continue;
      }
      if (timeOk && !timeOk(row[timeColumn])) continue;
      if (!evaluateWhere(filter.where, row)) continue;
      matchedRows.push(row);
      matchedGeometries.push(geometry);
      if (limit !== undefined && written + matchedRows.length >= limit) break;
    }

    scanned += end - start;
    batchesDone += 1;

    let count = matchedRows.length;
    if (limit !== undefined && written + count > limit) count = Math.max(0, limit - written);
    if (count > 0) {
      await onBatch(buildMemoryBatch(matchedRows, matchedGeometries, count, outputColumns, geometryColumn, keepGeometry));
      written += count;
    }

    const pending = ctx.onProgress?.({
      phase: 'reading',
      rowGroupsDone: batchesDone,
      rowGroupsTotal: plan.allRowGroupsTotal,
      bytesRead: 0,
      rowsScanned: scanned,
      rowsMatched: written,
      requests: 0,
      bytesPerSecond: 0,
      etaMs: null,
    });
    if (pending && typeof (/** @type {any} */ (pending).then) === 'function') await pending;

    if (signal?.aborted) throw new CancelledError();
    if (limit !== undefined && written >= limit) break;
  }

  // No request was made and no byte was read: saying zero is the honest
  // answer, and it is what makes a memory download legible in a UI that
  // shows request counts beside a remote one.
  return { rows: written, readBytes: 0, requests: 0 };
}

/**
 * The columnar `FeatureBatch` a writer wants, from the matched row objects.
 * Mirrors `engine-hyparquet.js`'s `buildBatch`, including its
 * `dropGeometry` rule: every writer must receive a `geometry` array the
 * length of `rows`, so a dropped geometry is `null` per row rather than an
 * omitted field.
 * @param {Record<string, unknown>[]} rows
 * @param {unknown[]} geometries
 * @param {number} count
 * @param {string[]} outputColumns
 * @param {string} geometryColumn
 * @param {boolean} keepGeometry
 * @returns {import('./types.js').FeatureBatch}
 */
function buildMemoryBatch(rows, geometries, count, outputColumns, geometryColumn, keepGeometry) {
  /** @type {Record<string, unknown[]>} */
  const columns = {};
  for (const name of outputColumns) {
    if (name === geometryColumn) continue;
    const values = new Array(count);
    for (let i = 0; i < count; i++) values[i] = rows[i][name] ?? null;
    columns[name] = values;
  }
  const geometry = new Array(count);
  for (let i = 0; i < count; i++) geometry[i] = keepGeometry ? (geometries[i] ?? null) : null;
  return /** @type {any} */ ({ rows: count, columns, geometry });
}

/**
 * Raw WKB bytes to GeoJSON, for the spatial test only -- a host whose rows
 * carry undecoded bytes. A geometry that is already an object (the normal
 * case, and the only one a working copy produces) is handed back untouched,
 * so the point of this engine holds: nothing is decoded that does not have
 * to be.
 * @param {any} g
 */
function normalizeGeometry(g) {
  return g instanceof Uint8Array || g instanceof ArrayBuffer ? decodeWkbGeometry(g) : g;
}
