// @cngeo/extract-core -- queryRows: filtered rows as objects, not a file.
//
// `download()` resolves a dataset, prunes it by area, time and predicate, and
// reads what is left -- then encodes it into a file. A search needs
// everything up to that last step. `queryRows` is the same pipeline (same
// planner, same engine, same pruning narration) with the matched rows handed
// back as they arrive.
//
// It applies no ceiling: there is no output file to size. Bound a query with
// `filter.limit`, and read `plan.rowGroups.selected` (from `onPlan`) before
// deciding a query is worth waiting for.

import { CancelledError, CngError } from '@cngeo/spec';
import { createHyparquetEngine } from './engine-hyparquet.js';
import { finalizeEstimate, listParts, schemaColumns, inferTableFromSchema, projectionFor } from './estimate.js';
import { indexUrlForPart } from './partitions.js';
import { resolveDataset } from './dataset-resolve.js';
import { decodeWkbGeometry } from './wkb-geometry.js';
import { isMemoryDataset } from './engine-memory.js';
import { isFileChanged, isIndexStale, openParquetFile } from './parquet-io.js';

/**
 * @typedef {Object} QueryPlan
 * @property {{ total: number, selected: number }} files
 * @property {{ total: number, selected: number }} rowGroups
 * @property {{ stage: string, before: number, after: number, basis: string }[]} prune  What narrowed the read, in order.
 * @property {number} requests   The range requests this query will issue: one per RUN of nearby column
 *   chunks in each row group it reads -- hyparquet's own plan, with this query's coalescing policy applied
 *   when it has one (coalesce.js) -- plus planning requests not already paid for through a plan cache. Reading a part's
 *   footer still counts as the one request the model has always called it, though it is three.
 * @property {'footer'|'index'|'mixed'} metadataSource  Whether this plan was built from the files' own
 *   footers, from published `cng-pqidx/1.0` indexes, or from some of each.
 * @property {object[]} warnings `estimate()`'s warnings (`no-covering`, `share-alike`, ...), flat.
 */

/**
 * Read the rows of `dataset` that match `area` and `filter`.
 *
 * Each row is a plain object of the OUTPUT columns (`filter.columns` projects,
 * exactly as it does for a download). `BigInt` values are coerced: to a
 * number when that is exact, otherwise to a decimal string, so a row always
 * survives `JSON.stringify`.
 *
 * `options.geometry` says what the geometry column holds:
 *   `'geojson'` (default)  decoded GeoJSON;
 *   `'wkb'`                what the file holds -- WKB bytes, except for a
 *                          GeoParquet 2.0 native GEOMETRY column, which the
 *                          reader has already decoded;
 *   `'none'`               the column is left out, and is not even read
 *                          unless the spatial filter needs it.
 *
 * `options.onRows` receives each row group's matches, in file order, as they
 * are read; it is awaited. `options.onPlan` receives the plan once, before any
 * row. The returned `rows` is the concatenation of every `onRows` call.
 *
 * `filter.limit` is honoured; `truncated` says whether it bound.
 * Cancellation rejects with `CANCELLED`.
 *
 * With `options.cache` (a `createPlanCache()`), a repeated query pays for row
 * reads only. If a file turns out to have been rewritten since its footer
 * was kept, the query re-plans once on its own -- provided nothing has been
 * delivered yet. Otherwise, and on a second change, it rejects with a
 * retryable `DATASET_UNRESOLVED`, `context.reason: 'file-changed'`.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * @param {import('@cngeo/spec').Area|null} area
 * @param {import('./types.js').FilterSpec} filter
 * @param {{
 *   onRows?: (rows: object[]) => void|Promise<void>,
 *   onPlan?: (plan: QueryPlan) => void,
 *   onProgress?: (progress: object) => void|Promise<void>,
 *   geometry?: 'geojson'|'wkb'|'none',
 *   signal?: AbortSignal,
 *   cache?: import('./plan-cache.js').PlanCache,
 *   fetch?: typeof fetch,
 *   maxConcurrentRequests?: number,
 *   readRetries?: number,
 *   requestTimeoutMs?: number,
 *   collectionDocument?: object,
 *   deliveryOrder?: 'file'|'completion',
 *   coalesce?: object|false,
 * }} [options]  `requestTimeoutMs` abandons a row read that has not finished in that time (it is then made
 *   again, see `readRetries`). Off by default; set it when the reads are known to be small.
 *   `collectionDocument`: an already-fetched collection JSON for a `portolan-collection` dataset -- see
 *   `resolveDataset`'s doc comment; avoids re-fetching it to resolve the dataset and, for a `stac-items`
 *   enumeration, to list its parts. `deliveryOrder` ('file', the default): `'completion'` hands each row
 *   group's batch to `onRows`/`onProgress` as soon as it is read rather than holding it for file order --
 *   see `engine-hyparquet.js`'s module doc comment for what that trades away.
 *   `coalesce`: merge the column-chunk ranges of each row-group read that sit close enough together,
 *   trading bytes for requests (coalesce.js). OFF unless asked for -- `true` for `COALESCE_DEFAULTS`,
 *   an object to override part of them -- because the measured request win does not pay for its bytes
 *   at `maxConcurrentRequests: 12`; see `resolveCoalescePolicy`.
 * @returns {Promise<{ rows: object[], truncated: boolean, plan: QueryPlan }>}
 */
export async function queryRows(dataset, area, filter, options = {}) {
  // Documented as not taking a memory dataset (README: "`queryRows()`,
  // `describeDataset()` and `warmParts()` do not take memory datasets"). It
  // reached `resolveDataset` anyway and died on a bare `TypeError` about
  // `undefined.replace`, in a package whose whole error story is a typed
  // `CngError`.
  if (isMemoryDataset(dataset)) {
    throw new CngError(
      `queryRows: an in-memory dataset has no published files to read. Its rows are already in hand; filter them directly, or use download() to write them out.`,
      'DATASET_UNSUPPORTED',
      { context: { sourceKind: dataset.source.kind } },
    );
  }
  const mode = options.geometry ?? 'geojson';
  if (mode !== 'geojson' && mode !== 'wkb' && mode !== 'none') {
    throw new TypeError(`queryRows: options.geometry must be 'geojson', 'wkb' or 'none' (got ${JSON.stringify(mode)}).`);
  }
  const signal = options.signal;
  const cancelled = () => new CancelledError('Cancelled.', { context: { reason: typeof signal?.reason === 'string' ? signal.reason : undefined } });
  if (signal?.aborted) throw cancelled();

  // `dropGeometry` is the existing switch for "do not output the geometry,
  // and do not read it unless the filter needs it" (columns.js).
  const effective = mode === 'none' ? { ...filter, columns: { ...(filter.columns ?? {}), dropGeometry: true } } : filter;
  const engine = createHyparquetEngine();
  const rows = [];

  /** The files the attempt in progress was planned over, for the catch below. */
  let plannedUrls = [];
  /** And the part listing those files came from, which can be just as stale. */
  let plannedPartsKey = null;
  async function attempt(attemptOptions = {}) {
    plannedUrls = [];
    plannedPartsKey = null;
    const enginePlan = await engine.plan(dataset, area, effective, {
      fetch: options.fetch,
      signal,
      cache: options.cache,
      requestTimeoutMs: options.requestTimeoutMs,
      collectionDocument: options.collectionDocument,
      deliveryOrder: options.deliveryOrder,
      coalesce: options.coalesce,
      noIndex: attemptOptions.noIndex,
    });
    plannedUrls = enginePlan.plan.perPart.map((p) => p.handle.url);
    plannedPartsKey = enginePlan.plan.partsKey ?? null;
    const { outputColumns, geometryColumn } = enginePlan.plan;
    const estimate = await finalizeEstimate(enginePlan.plan, area, effective, {});
    const plan = {
      files: estimate.files,
      rowGroups: estimate.rowGroups,
      prune: estimate.prune,
      requests: estimate.requests,
      metadataSource: estimate.metadataSource,
      warnings: estimate.warnings,
    };
    if (signal?.aborted) throw cancelled();
    options.onPlan?.(plan);
    await engine.run(
      enginePlan,
      async (batch) => {
        const out = batch.objects.map((raw) => projectRow(raw, outputColumns, geometryColumn, mode));
        // One batch is one row group, whose size nobody here controls --
        // the live registry index reached 121,144 rows in a single group,
        // and `push(...out)` passes each row as an argument, which blows
        // the call stack somewhere past ~65k. A loop has no such limit.
        for (const row of out) rows.push(row);
        await options.onRows?.(out);
      },
      {
        signal,
        rowFormat: 'objects',
        maxConcurrentRequests: options.maxConcurrentRequests,
        readRetries: options.readRetries,
        onProgress: options.onProgress,
        deliveryOrder: options.deliveryOrder,
      },
    );
    return plan;
  }

  /**
   * A query that failed while READING may have been led astray by a kept
   * footer: a file rewritten on a host that shows neither its size nor its
   * `Last-Modified` to a script decodes as garbage, with nothing to say why.
   * Forgetting the footers it used costs the next query one re-read, and
   * without it every query fails the same way until the cache expires. The
   * part LISTING those files came from goes too: a file rewritten under a kept
   * footer is exactly the moment a dataset's set of parts may have changed
   * as well, and re-planning from the same kept list would plan over the old
   * files again.
   */
  const forgetPlan = (err) => {
    if (!options.cache || signal?.aborted || err?.code === 'CANCELLED') return;
    for (const url of plannedUrls) options.cache.evict(url);
    if (plannedPartsKey) options.cache.evictParts?.(plannedPartsKey);
  };

  let plan;
  try {
    plan = await attempt();
  } catch (err) {
    // The footer this was planned from described an older file. It has been
    // dropped from the cache, so planning again reads the real one. Only when
    // nothing was delivered: rows already handed to `onRows` cannot be taken
    // back, and the retry would deliver them a second time.
    if (!isFileChanged(err) || rows.length > 0 || signal?.aborted) {
      forgetPlan(err);
      throw err;
    }
    forgetPlan(err); // the footer is already gone; this drops the file list too
    try {
      // When the first attempt tripped specifically on a STALE PUBLISHED
      // INDEX, the retry must not use any index at all -- see the comment
      // on `options.noIndex` in estimate.js's `planRequest`. A plain
      // file-changed (kept-footer) failure needs no such flag: dropping
      // the footer from the cache (where one exists) is already enough to
      // make the retry read the real file.
      plan = await attempt({ noIndex: isIndexStale(err) });
    } catch (again) {
      forgetPlan(again);
      throw again;
    }
  }
  return { rows, truncated: effective.limit !== undefined && rows.length >= effective.limit, plan };
}

/**
 * Everything worth knowing about a dataset before the first query, paid for
 * once: the resolved descriptor (so a `portolan-collection` is not fetched
 * again by every query -- pass `dataset` back to `queryRows`), how many files
 * it is made of, and, for a single file, its REAL columns.
 *
 * With `options.cache` the part listing and the footer land in the cache, so
 * the first query after this does not pay for them again.
 *
 * `options.schema` says whether to read a footer for the columns. It defaults
 * to "only when the dataset is one file": there the footer is the one every
 * query needs anyway. A partitioned dataset's footers are per part and can be
 * megabytes each (Sentinel-2: 7.9 MB), so `columns` is `null` there unless
 * asked for, and then it describes the first part.
 *
 * @param {import('./types.js').DatasetDescriptor} dataset
 * `options.columns` is what the queries this is preparing for will ask for.
 * Given it -- and a descriptor that declares its table, so nothing has to be
 * inferred from a schema -- the one footer this reads can instead be the
 * part's PUBLISHED INDEX when one covers that projection: 0.25 MB rather
 * than 7.9 MB, measured, and the same plan the first query will use, so it
 * is not read twice. `columns` then describes what the FILE holds
 * (`coverage.file_columns`), never the index's pruned schema -- see
 * `schemaColumns`.
 *
 * @param {{ cache?: import('./plan-cache.js').PlanCache, fetch?: typeof fetch, signal?: AbortSignal, schema?: boolean, collectionDocument?: object, columns?: string[] }} [options]
 *   `collectionDocument`: an already-fetched collection JSON -- see `resolveDataset`'s doc comment. Forwarded
 *   to the `stac-items` enumeration below too, so neither call fetches the collection a second time.
 * @returns {Promise<{
 *   dataset: import('./types.js').DatasetDescriptor,
 *   parts: number,
 *   columns: { name: string, struct?: boolean, fields?: string[] }[]|null,
 *   table: object|null,
 * }>}
 */
export async function describeDataset(dataset, options = {}) {
  // Documented as not taking a memory dataset (README: "`queryRows()`,
  // `describeDataset()` and `warmParts()` do not take memory datasets"). It
  // reached `resolveDataset` anyway and died on a bare `TypeError` about
  // `undefined.replace`, in a package whose whole error story is a typed
  // `CngError`.
  if (isMemoryDataset(dataset)) {
    throw new CngError(
      `describeDataset: an in-memory dataset has no published files to read. Its rows are already in hand; filter them directly, or use download() to write them out.`,
      'DATASET_UNSUPPORTED',
      { context: { sourceKind: dataset.source.kind } },
    );
  }
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;
  // See `planRequest`'s identical comment: a fresh options object so
  // `resolveDataset` can write back what it fetched for `listParts` to reuse.
  const resolveOptions = { fetch: fetchImpl, signal, collectionDocument: options.collectionDocument };
  const resolved = await resolveDataset(dataset, resolveOptions);
  const { parts } = await listParts(resolved.source, { fetch: fetchImpl, signal, cache: options.cache, collectionDocument: resolveOptions.collectionDocument });
  const readSchema = options.schema ?? parts.length === 1;
  if (!readSchema || parts.length === 0) return { dataset: resolved, parts: parts.length, columns: null, table: resolved.table ?? null };
  const indexColumns = options.columns
    ? projectionFor(resolved.table, { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' }, columns: { include: options.columns, includeBbox: true } }, null)
    : null;
  const handle = await openParquetFile(parts[0].url, fetchImpl, {
    signal,
    cache: options.cache,
    ...(indexColumns ? { index: indexUrlForPart(parts[0], resolved.source), indexColumns } : {}),
  });
  return {
    dataset: resolved,
    parts: parts.length,
    columns: schemaColumns(handle),
    table: resolved.table ?? inferTableFromSchema(handle.metadata),
  };
}

/** One read row -> one output row. */
function projectRow(raw, outputColumns, geometryColumn, mode) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const name of outputColumns) {
    const value = raw[name] ?? null;
    if (name !== geometryColumn) out[name] = plain(value);
    else if (mode === 'wkb') out[name] = value;
    else if (mode === 'geojson') out[name] = value === null ? null : decodeWkbGeometry(value);
  }
  return out;
}

/**
 * Make a decoded parquet value safe to hand out: hyparquet decodes INT64 as
 * `BigInt`, and one `BigInt` anywhere in a row makes `JSON.stringify` throw.
 * Walks lists and structs; leaves bytes and dates alone.
 */
function plain(value) {
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(plain);
  if (ArrayBuffer.isView(value) || value instanceof Date) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = plain(v);
  return out;
}
