// @cngeo/extract-core -- thin wrapper over hyparquet: footer metadata,
// row-group byte/stat extraction, and row reads. Isolated here so
// estimate.js, prune.js and engine-hyparquet.js share one notion of "what a
// row group looks like" without each reaching into raw hyparquet metadata
// shapes.

import { CngError, CancelledError } from '@cngeo/spec';
import { loadHyparquet } from './cdn.js';
import { raceAbort } from './plan-cache.js';
import { parseParquetIndex, metadataFromIndex, indexCovers, coverageMisses, ParquetIndexError } from './parquet-index.js';
import { coalescingBuffer, resolveCoalescePolicy } from './coalesce.js';

/**
 * Map a thrown error to `CancelledError` when the operation's own signal is
 * already aborted.
 *
 * Every failure mode in this module is a `fetch` away, and an aborted
 * `fetch` rejects with a bare `AbortError` `DOMException` (or, through a
 * caller-supplied `fetch`, with whatever that implementation throws) --
 * indistinguishable, at the catch site, from a genuine network failure or a
 * truncated/unreadable footer. Wrapping it as `NETWORK` /
 * `DATASET_UNRESOLVED` is what made a cancelled download report a *data*
 * problem: the live-verification audit saw `DATASET_UNRESOLVED` for a
 * cancel mid-row-group read and `NETWORK` (with `state: 'failed'`) for a
 * cancel during planning, where design doc §3.5 rule 1 is explicit --
 * "an abort rejects with `CancelledError` (`code: 'CANCELLED'`), never a
 * bare `DOMException`, so a consumer has one thing to match".
 *
 * Checking `signal.aborted` rather than sniffing the error's name/type is
 * deliberate: it is the only test that stays correct for a custom `fetch`
 * (the `options.fetch` seam every entry point here takes) whose abort
 * rejection is some other error shape entirely.
 *
 * @param {unknown} cause
 * @param {AbortSignal|undefined} signal
 * @param {string} what - what was being read, for the message
 * @returns {CancelledError|null} the error to throw instead, or null to keep the original mapping
 */
function cancellationOf(cause, signal, what) {
  if (!signal?.aborted) return null;
  return new CancelledError(`Cancelled while ${what}.`, {
    context: { reason: typeof signal.reason === 'string' ? signal.reason : undefined },
  });
}

/**
 * @typedef {{
 *   index: number,
 *   rowStart: number,
 *   rowEnd: number,
 *   numRows: number,
 *   columns: Map<string, { startByte: number, endByte: number, statistics?: { min_value?: unknown, max_value?: unknown }, geoStats?: { xmin: number, ymin: number, xmax: number, ymax: number }, totalCompressedSize: number, totalUncompressedSize: number|null }>,
 * }} RowGroupInfo
 */

/**
 * A remote file's real size, in bytes -- without a HEAD request.
 *
 * HEAD is the obvious way and it is wrong on GitHub Pages (where the Portolan
 * registry's index is published): the answer is the length of the file's GZIP
 * encoding, `Content-Encoding: gzip`, and a script can neither read that
 * header cross-origin nor decline the encoding. A footer looked for at that
 * offset is not there. A request that carries a `Range` is served unencoded
 * (a browser adds `Accept-Encoding: identity` to it), so the size is asked for
 * that way:
 *
 *   1. `Range: bytes=0-0`. A 206 whose `Content-Range` total can be read is
 *      the answer, for one byte.
 *   2. A 206 whose `Content-Range` is hidden -- CORS exposes it only where
 *      the host says so, and GitHub Pages does not -- is followed by
 *      `Range: bytes=0-`: its `Content-Length` is the whole file's and is
 *      always readable. The body is abandoned at once.
 *   3. A 200 means the server ignores `Range`; its `Content-Length` is the
 *      best there is.
 *
 * `fetchImpl` must be the plain fetch, never one that reads a whole body
 * before returning (`requestTimeoutMs`'s wrapper does): step 2 depends on
 * hanging up at the headers. `timeoutMs` bounds the wait for those headers
 * instead, and does not rely on `fetchImpl` honouring its signal.
 *
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<number>}
 */
export async function remoteByteLength(url, fetchImpl, opts = {}) {
  const failed = (status, why) => new CngError(`Couldn't find the size of ${url}: ${why}`, 'NETWORK', { context: { url, ...(status ? { status } : {}) } });
  const lengthOf = (res) => {
    const n = Number(res.headers?.get?.('content-length'));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const ms = opts.timeoutMs > 0 && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 0;
  /** One request whose body is dropped as soon as its headers have been read. */
  const ask = async (range) => {
    const own = new AbortController();
    const onOuter = () => own.abort(opts.signal.reason);
    if (opts.signal?.aborted) own.abort(opts.signal.reason);
    else opts.signal?.addEventListener('abort', onOuter, { once: true });
    let timer;
    const limit = ms
      ? new Promise((_, reject) => {
          timer = setTimeout(() => {
            const timeout = new Error(`No answer after ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}: ${url}`);
            timeout.name = 'TimeoutError';
            own.abort(timeout);
            reject(timeout);
          }, ms);
        })
      : null;
    const answer = (async () => {
      const res = await fetchImpl(url, { headers: new Headers({ Range: range }), cache: 'no-store', signal: own.signal });
      const seen = { status: res.status, total: /\/(\d+)\s*$/.exec(res.headers?.get?.('content-range') ?? '')?.[1] ?? null, length: lengthOf(res) };
      own.abort(); // nothing of the body is wanted
      res.body?.cancel?.().catch(() => {});
      return seen;
    })();
    answer.catch(() => {}); // when the limit wins, this one's later rejection is nobody's
    try {
      return await (limit ? Promise.race([answer, limit]) : answer);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onOuter);
    }
  };
  let first;
  try {
    first = await ask('bytes=0-0');
    if (first.status === 206 && first.total !== null) return Number(first.total);
    if (first.status === 200 && first.length !== null) return first.length;
    if (first.status === 206) {
      const whole = await ask('bytes=0-');
      // 206 is the expected answer; a 200 means this request's range was
      // ignored, and its Content-Length is then the whole file's just the same.
      if ((whole.status === 206 || whole.status === 200) && whole.length !== null) return whole.length;
      throw failed(whole.status, `HTTP ${whole.status} with no usable Content-Length`);
    }
  } catch (cause) {
    if (cause instanceof CngError) throw cause;
    throw cancellationOf(cause, opts.signal, `fetching ${url}`) ?? new CngError(`Couldn't fetch parquet file: ${url}`, 'NETWORK', { cause, context: { url } });
  }
  throw failed(first.status, `HTTP ${first.status}`);
}

/** `true` for a URL with a scheme (`https://...`), never for a bare path. Mirrors partitions.js's `isAbsoluteUri`. */
function isAbsoluteHref(href) {
  return typeof href === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(href);
}

/**
 * Whether an index's declared `file.href` (design doc §6.2) disagrees with
 * the part it was actually fetched for -- finding 5. Only when `file.href`
 * is ABSOLUTE: a relative one is relative to the index DOCUMENT's own URL
 * (§6.2), not the part's, and resolving it correctly needs more context
 * than this one comparison has, so it is left unchecked rather than
 * compared against the wrong base. `false` (no mismatch, i.e. "usable")
 * whenever either side fails to parse as a URL at all -- this check exists
 * to catch a WRONG binding, not to invent a new way to refuse a good one.
 * @param {string} fileHref @param {string} partUrl
 */
function indexHrefMismatch(fileHref, partUrl) {
  if (!isAbsoluteHref(fileHref)) return false;
  try {
    return new URL(fileHref).href !== new URL(partUrl).href;
  } catch {
    return false;
  }
}

/**
 * A published index of this file's footer (`cng-pqidx/1.0`,
 * spec-draft/parquet-sidecar.md), fetched, parsed and rebuilt into the same
 * footer-shaped record `openCachedParquetFile`'s loader keeps.
 *
 * **Never throws for anything the index got wrong.** Design doc §9.4: an
 * index that cannot be used is not an error, it is a fallback -- a wrong
 * `spec`, a malformed document, a 404, a projection it does not cover, all
 * come back as a `note` and the caller reads the footer instead. The one
 * thing that does throw is this call's own cancellation, which must not be
 * mistaken for "the index is no good, read 7.9 MB of footer instead".
 *
 * @param {string} indexUrl
 * @param {typeof fetch} fetchImpl the PLAIN fetch: the index is one small document, so
 *   `withRequestTimeout`'s whole-body read buys nothing here and `opts.signal` already bounds it.
 * @param {{ signal?: AbortSignal, indexColumns?: string[], partUrl?: string }} opts
 *   `indexColumns`: the top-level columns this plan needs -- the synchronous coverage
 *   check of design doc §9.2. Absent means "nothing in particular", which any index covers.
 *   `partUrl`: the part this index is being considered FOR, checked against its own
 *   declared `file.href` (finding 5) before anything else about it is trusted.
 * @returns {Promise<{ plan?: object, note?: object }>}
 */
async function loadIndexPlan(indexUrl, fetchImpl, opts) {
  try {
    const res = await fetchImpl(indexUrl, { cache: 'no-store', signal: opts.signal });
    if (!res.ok) return { note: { code: 'index-unusable', indexUrl, reason: 'fetch-failed' } };
    const index = parseParquetIndex(await res.text(), { url: indexUrl });
    if (opts.partUrl && indexHrefMismatch(index.file.href, opts.partUrl)) {
      // This index describes a DIFFERENT file than the one it is bound to
      // for this part: its offsets would decode garbage, or plausibly
      // wrong rows, if used. Caught here -- before a byte of the part is
      // read -- exactly like any other malformed index.
      return { note: { code: 'index-unusable', indexUrl, reason: 'invalid' } };
    }
    const covered = indexCovers(index, opts.indexColumns ?? []);
    if (!covered.ok) return { note: { code: 'index-partial', indexUrl, missing: covered.missing } };
    const metadata = metadataFromIndex(index);
    return {
      plan: {
        metadata,
        rowGroups: decodeRowGroups(metadata),
        byteLength: index.file.byte_length,
        lastModified: index.file.last_modified ?? null,
        coverage: index.coverage,
        indexUrl,
      },
    };
  } catch (cause) {
    const cancelled = cancellationOf(cause, opts.signal, `fetching the published index ${indexUrl}`);
    if (cancelled) throw cancelled;
    return { note: { code: 'index-unusable', indexUrl, reason: cause instanceof ParquetIndexError ? cause.reason : 'fetch-failed' } };
  }
}

/**
 * Open a remote parquet file: fetch the footer (and the whole file's byte
 * length), return a handle with `{ file, metadata, rowGroups, url }`.
 *
 * With `opts.index` -- a resolved `cng-pqidx/1.0` URL; `null`/absent means
 * "there is none, do not look", and nothing here ever guesses one -- the
 * plan comes from that one small document instead of the footer: no length
 * probe (`file.byte_length` is the file's size), no 64 KiB tail, no footer
 * read. The handle is the same handle, plus `fromIndex`, `coverage` and
 * `indexUrl`; `decodeRowGroups` and everything downstream of it are
 * untouched, which is the whole reason the index path rebuilds a
 * thrift-shaped metadata object rather than inventing an internal shape.
 *
 * `opts.indexColumns` is what the plan will read (top-level names). An
 * index that does not cover all of them is not used -- see §9.2 and
 * `indexCovers`.
 *
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * `opts.coalesce` is the range-read coalescing policy for this handle's
 * reads (coalesce.js). It is OFF unless asked for: `true` for
 * `COALESCE_DEFAULTS`, an object to override part of them.
 *
 * @param {{ initialFetchSize?: number, signal?: AbortSignal, index?: string|null, indexColumns?: string[], coalesce?: object|false }} [opts]
 */
export async function openParquetFile(url, fetchImpl, opts = {}) {
  if (opts.cache) return openCachedParquetFile(url, fetchImpl, opts);
  const { hyparquet } = await loadHyparquet();
  const timed = withRequestTimeout(fetchImpl, opts.requestTimeoutMs);
  /** @type {object|null} */
  let indexNote = null;
  if (opts.index) {
    const attempt = await loadIndexPlan(opts.index, fetchImpl, { signal: opts.signal, indexColumns: opts.indexColumns, partUrl: url });
    indexNote = attempt.note ?? null;
    if (attempt.plan) return indexedHandle(hyparquet, url, attempt.plan, timed, opts, undefined);
  }
  // The size first, by a ranged request: given it, hyparquet makes no HEAD.
  // With the PLAIN fetch: `timed` reads a whole body before it returns, and
  // the probe's second step is an open-ended range it hangs up on.
  const byteLength = await remoteByteLength(url, fetchImpl, { signal: opts.signal, timeoutMs: opts.requestTimeoutMs });
  let file;
  try {
    file = await hyparquet.asyncBufferFromUrl({
      url,
      byteLength,
      fetch: timed,
      requestInit: { cache: 'no-store', signal: opts.signal },
    });
  } catch (cause) {
    throw cancellationOf(cause, opts.signal, `fetching ${url}`) ?? new CngError(`Couldn't fetch parquet file: ${url}`, 'NETWORK', { cause, context: { url } });
  }
  let metadata;
  try {
    // `geoparquet: false` is load-bearing, not cosmetic: hyparquet >=1.x
    // auto-detects a GeoParquet `geo` key-value-metadata column (which
    // DuckDB writes by default for a native GEOMETRY column -- both the
    // FTW and tge-labs/CGAZ files this package targets carry it) and
    // silently replaces the raw WKB bytes with its own pre-decoded
    // GeoJSON object, independent of any `utf8`-style option. Passing
    // `geoparquet: false` here (once, at metadata-fetch time -- the flag
    // lives on the returned `metadata`'s schema, not on each read call)
    // keeps every column, geometry included, as raw bytes, so
    // `@cngeo/spec`'s `wkbToGeoJson` is the single, uniform decode path
    // for every dataset regardless of whether it carries `geo` metadata.
    // Same fix, same reasoning, as `@cngeo/geocoder-core`'s
    // geometry-resolver.js/index-loader.js (commit c3cd2ea).
    //
    // NOTE: passing a bare number here previously (before this fix) was
    // *also* silently wrong -- `parquetMetadataAsync`'s second argument
    // is always an options object (`{ parsers, initialFetchSize,
    // geoparquet }`), so the old `opts.initialFetchSize ?? 65_536` call
    // destructured `initialFetchSize`/`geoparquet` off of a `Number`,
    // got `undefined` for both, and silently fell back to hyparquet's
    // own (larger, unconfigurable) defaults for the footer-read size.
    metadata = await hyparquet.parquetMetadataAsync(file, {
      initialFetchSize: opts.initialFetchSize ?? 65_536,
      geoparquet: false,
    });
  } catch (cause) {
    throw (
      cancellationOf(cause, opts.signal, `reading the parquet footer of ${url}`) ??
      new CngError(`Couldn't read parquet metadata: ${url}`, 'DATASET_UNRESOLVED', { cause, context: { url } })
    );
  }
  const rowGroups = decodeRowGroups(metadata);
  // `signal` is carried on the handle so `readRows` -- which takes no
  // `fetch`/`signal` of its own, because the AsyncBuffer on `file` already
  // has both bound in -- can still tell a cancelled read from a failed one.
  return { url, file, metadata, rowGroups, byteLength: file.byteLength, signal: opts.signal, coalesce: resolveCoalescePolicy(opts.coalesce), fromIndex: false, coverage: null, indexUrl: null, indexNote };
}

/**
 * A handle over a plan built from a published index.
 *
 * The AsyncBuffer is hyparquet's own, exactly as on the footer path:
 * deliberately NOT a reader of our own, so that every byte range this path
 * asks for is requested by the same code, in the same shape, as the footer
 * path's -- which is what makes "an index never changes an answer" testable
 * rather than merely intended. (Design doc §9.6 suggests the index path
 * could avoid loading hyparquet at all; the cost of that would be a second
 * reader implementation on the one path with no footer to check it
 * against.)
 *
 * `sizeCheckedFetch` is bound in for the same reason it is on the cached
 * footer path, and it matters MORE here: an index is a map of byte offsets
 * that a publisher regenerates separately from the file it describes, and
 * nothing probed the file to check them.
 */
function indexedHandle(hyparquet, url, plan, timed, opts, cache) {
  return hyparquet
    .asyncBufferFromUrl({
      url,
      byteLength: plan.byteLength,
      fetch: sizeCheckedFetch(timed, url, plan, cache),
      requestInit: { cache: 'no-store', signal: opts.signal },
    })
    .then((file) => ({
      url,
      file,
      metadata: plan.metadata,
      rowGroups: plan.rowGroups,
      byteLength: plan.byteLength,
      signal: opts.signal,
      coalesce: resolveCoalescePolicy(opts.coalesce),
      fromIndex: true,
      coverage: plan.coverage,
      indexUrl: plan.indexUrl,
      indexNote: null,
    }));
}

/**
 * `openParquetFile` through a `PlanCache` (`opts.cache`). The footer -- the
 * expensive part -- is read once per file and shared; on a hit there is NO
 * request at all, not even hyparquet's HEAD, because the cached byte length
 * is handed to `asyncBufferFromUrl`.
 *
 * The buffer is always new. It is what carries this call's abort signal into
 * every later read, so two callers sharing one footer can still be cancelled
 * independently. The footer load itself runs with no signal (see
 * plan-cache.js): a superseded search leaves its footers for the next one.
 *
 * `fromCache` on the handle says whether this call paid for the footer, so a
 * planner can report an honest request count.
 */
async function openCachedParquetFile(url, fetchImpl, opts) {
  const { hyparquet } = await loadHyparquet();
  const timed = withRequestTimeout(fetchImpl, opts.requestTimeoutMs);
  let loadedHere = false;
  /** The note of THIS call's own load, if it did one; a cache hit inherits no note. */
  let loadNote = null;
  // A file whose index proved stale takes the footer path for the rest of
  // the cache's window (plan-cache.js's `distrustIndex`), and the caller is
  // told, because that is the only way to tell a 0.25 MB plan from a
  // 7.9 MB one after the fact.
  const trusted = !opts.index || opts.cache.indexTrusted(url);
  const callNote = opts.index && !trusted ? { code: 'index-unusable', indexUrl: opts.index, reason: 'stale' } : null;

  const loadFooter = async (loadSignal) => {
    // What the host says about the file while its footer is read, kept with
    // the footer: a later read can then tell it is looking at another file.
    let lastModified = null;
    const noting = async (input, init) => {
      const res = await fetchImpl(input, init);
      lastModified = res.headers?.get?.('last-modified') ?? lastModified;
      return res;
    };
    // `requestTimeoutMs` too: without it the size probe and the footer read --
    // the two requests a plan cache exists to make once -- were the only ones
    // in the pipeline with no per-request limit at all.
    const handle = await openParquetFile(url, noting, {
      initialFetchSize: opts.initialFetchSize,
      signal: loadSignal,
      requestTimeoutMs: opts.requestTimeoutMs,
    });
    return { metadata: handle.metadata, rowGroups: handle.rowGroups, byteLength: handle.byteLength, lastModified, coverage: null, indexUrl: null };
  };

  const shared = opts.cache.footer(url, async (loadSignal) => {
    loadedHere = true;
    if (opts.index && trusted) {
      const attempt = await loadIndexPlan(opts.index, fetchImpl, { signal: loadSignal, indexColumns: opts.indexColumns, partUrl: url });
      loadNote = attempt.note ?? null;
      if (attempt.plan) return attempt.plan;
    }
    return loadFooter(loadSignal);
  });
  let footer = await raceAbort(shared, opts.signal, `reading the parquet footer of ${url}`);

  // §9.3: a KEPT index plan that cannot answer this caller is upgraded, and
  // the FOOTER is what stays cached, so the next caller pays nothing. Two
  // ways it cannot answer:
  //
  //   - its coverage does not include every column this plan will read.
  //     That is the cost the design accepts: a mixed workload against one
  //     part (a 9-column search, then a download of all 57) pays the index
  //     once and then the footer once.
  //   - this caller did not ask for an index AT ALL (no `opts.index`), so
  //     it has not told us what it will read and must not silently be
  //     handed a plan over a pruned schema -- hyparquet would refuse the
  //     read ("parquet column not found") rather than degrade.
  const missesOf = () => (opts.index ? coverageMisses(footer.coverage, opts.indexColumns ?? []) : null);
  let upgradeNote = null;
  for (let attempt = 0; attempt < 2 && footer.indexUrl; attempt++) {
    const missing = missesOf();
    if (missing && missing.length === 0) break;
    if (missing?.length) upgradeNote = { code: 'index-partial', indexUrl: footer.indexUrl, missing };
    opts.cache.evict(url);
    footer = await raceAbort(
      opts.cache.footer(url, (loadSignal) => {
        loadedHere = true;
        return loadFooter(loadSignal);
      }),
      opts.signal,
      `reading the parquet footer of ${url}`,
    );
  }
  if (footer.indexUrl) {
    const missing = missesOf();
    if (!missing || missing.length) {
      // Two callers with narrow projections kept re-seeding an index plan
      // between this call's evict and its reload. Vanishingly rare, and
      // still answerable: read the footer for this caller alone.
      loadedHere = true;
      footer = await loadFooter(opts.signal);
    }
  }

  if (footer.indexUrl) return indexedHandle(hyparquet, url, footer, timed, opts, opts.cache).then((handle) => ({ ...handle, fromCache: !loadedHere, indexNote: callNote ?? loadNote ?? null }));
  const file = await hyparquet.asyncBufferFromUrl({
    url,
    byteLength: footer.byteLength,
    fetch: sizeCheckedFetch(timed, url, footer, opts.cache),
    requestInit: { cache: 'no-store', signal: opts.signal },
  });
  return {
    url,
    file,
    metadata: footer.metadata,
    rowGroups: footer.rowGroups,
    byteLength: footer.byteLength,
    signal: opts.signal,
    coalesce: resolveCoalescePolicy(opts.coalesce),
    fromCache: !loadedHere,
    fromIndex: false,
    coverage: null,
    indexUrl: null,
    indexNote: callNote ?? loadNote ?? upgradeNote ?? null,
  };
}

/** `context.reason` on the error a read raises when its file is not the one that was planned. */
export const FILE_CHANGED = 'file-changed';

/** The same error, when the plan came from a PUBLISHED INDEX that no longer describes the file (design doc §9.4). */
export const INDEX_STALE = 'index-stale';

/**
 * "This file is not the one that was planned", however the plan was made.
 * Both reasons are the same thing to a caller -- drop the plan and try
 * again -- which is why `queryRows`'s one re-plan and the engine's
 * read-retry rule both go through this one test.
 * @param {unknown} err
 */
export function isFileChanged(err) {
  const e = /** @type {any} */ (err);
  return e?.code === 'DATASET_UNRESOLVED' && (e?.context?.reason === FILE_CHANGED || e?.context?.reason === INDEX_STALE);
}

/** Specifically: the plan came from a published index, and the index is stale. @param {unknown} err */
export function isIndexStale(err) {
  return /** @type {any} */ (err)?.code === 'DATASET_UNRESOLVED' && /** @type {any} */ (err)?.context?.reason === INDEX_STALE;
}

/**
 * `context.reason` on the error a read raises when it asked for a column the
 * file does not have. Reading it again cannot help -- the schema is the
 * schema -- so this one is NOT retryable and the engine does not retry it.
 */
export const SCHEMA_MISMATCH = 'schema';

/** @param {unknown} err */
export function isSchemaError(err) {
  return /** @type {any} */ (err)?.code === 'DATASET_UNRESOLVED' && /** @type {any} */ (err)?.context?.reason === SCHEMA_MISMATCH;
}

/**
 * How far two `Last-Modified` stamps for the SAME file may sit apart before
 * the difference means a rewrite rather than a quirk of the host.
 *
 * GitHub Pages unpacks a deploy onto several origin replicas and stamps each
 * with its own wall-clock mtime, so one file is served under two timestamps a
 * second apart, cached at different CDN edges. Measured on
 * `registry.portolan-sdi.org/v0.1/collections.parquet`: 20 range reads of one
 * 64,970,222-byte file returned `12:30:30` fourteen times and `12:30:31` six
 * times, with `Content-Length` identical throughout. A strict comparison
 * failed roughly a third of the reads of a file nobody had touched -- and a
 * read of a 62 MB index makes many, so it failed in practice every time.
 *
 * Two seconds is wide enough for that and far too narrow to hide a rewrite:
 * `plan.lastModified` is the stamp seen when the FOOTER was read, which is
 * minutes or hours before the ranges this guards, so a republished file lands
 * nowhere near it. The size test below is unaffected and still absolute --
 * a file whose length changed is a changed file at any timestamp.
 */
const MAX_MTIME_SKEW_MS = 2000;

/**
 * Whether two `Last-Modified` values name different versions of a file, as
 * opposed to one version two replicas disagree about by a second.
 *
 * Unparseable on either side falls back to exact string comparison: an
 * unreadable date is no evidence of sameness.
 * @param {string} planned
 * @param {string} seen
 */
function mtimeSaysRewritten(planned, seen) {
  if (planned === seen) return false;
  const a = Date.parse(planned);
  const b = Date.parse(seen);
  if (Number.isNaN(a) || Number.isNaN(b)) return true;
  return Math.abs(a - b) > MAX_MTIME_SKEW_MS;
}

/**
 * A `fetch` for reads made against a KEPT footer. A footer is a map of byte
 * offsets, and it is only right for the file it was read from: published
 * files are rewritten (Sentinel-2's "live" parts, as scenes arrive), and a
 * read at old offsets into a new file decodes garbage, or decodes plausibly
 * wrong rows.
 *
 * Two things a range response says can show it:
 *   - the file's current total size (`Content-Range: bytes a-b/TOTAL`), when
 *     that is not the size the footer was read at, or the range no longer
 *     exists (416);
 *   - its `Last-Modified`, when that differs by more than `MAX_MTIME_SKEW_MS`
 *     from the one seen while the footer was read. A browser script can always
 *     read `Last-Modified`; it can read `Content-Range` only where the host
 *     exposes it (`Access-Control-Expose-Headers`), which GitHub Pages, for
 *     one, does not -- so on such a host this is the only one of the two tests
 *     that runs, which is why it tolerates the skew those hosts introduce
 *     rather than failing a third of their reads.
 *
 * Then the footer is evicted and the read fails as retryable,
 * `context.reason: 'file-changed'`, before a byte is decoded. A host that
 * shows neither is covered only by `queryRows` dropping the footers of a
 * query that failed, and by the cache's `maxAgeMs`.
 *
 * A plan built from a PUBLISHED INDEX (`plan.indexUrl`) is checked by
 * exactly the same three tests, against the `file.byte_length` and
 * `file.last_modified` the index declared, and reports `reason:
 * 'index-stale'` with the index's own URL on the error. That is the whole
 * of design doc §6.2's "what a client checks, and what it costs: nothing
 * extra" -- and the index path has no length probe of its own, so it is the
 * only thing standing between a regenerated file and a read at the old
 * offsets. The index is also distrusted for the cache's window, so the
 * retry this error invites takes the footer path instead of rebuilding the
 * same wrong plan.
 *
 * @param {{ byteLength: number, lastModified?: string|null, indexUrl?: string|null }} plan
 * @param {import('./plan-cache.js').PlanCache} [cache] absent for an uncached open: there is then no
 *   shared state to evict or to remember the staleness in, and each call rediscovers it.
 */
function sizeCheckedFetch(fetchImpl, url, plan, cache) {
  const plannedBytes = plan.byteLength;
  const indexUrl = plan.indexUrl ?? null;
  return async (input, init) => {
    const res = await fetchImpl(input, init);
    const total = /\/(\d+)\s*$/.exec(res.headers?.get?.('content-range') ?? '')?.[1];
    const actualBytes = total === undefined ? null : Number(total);
    const modified = res.headers?.get?.('last-modified') ?? null;
    const resized = res.status === 416 || (actualBytes !== null && actualBytes !== plannedBytes);
    const rewritten = Boolean(plan.lastModified && modified && mtimeSaysRewritten(plan.lastModified, modified));
    if (resized || rewritten) {
      cache?.evict(url);
      if (indexUrl) cache?.distrustIndex(url);
      throw new CngError(
        indexUrl
          ? `${url} is not the file ${indexUrl} describes; the plan built from that index has been dropped.`
          : `${url} changed after it was planned; its footer has been dropped from the cache.`,
        'DATASET_UNRESOLVED',
        {
          retryable: true,
          context: {
            url,
            reason: indexUrl ? INDEX_STALE : FILE_CHANGED,
            plannedBytes,
            actualBytes,
            plannedLastModified: plan.lastModified ?? null,
            lastModified: modified,
            ...(indexUrl ? { indexUrl } : {}),
          },
        },
      );
    }
    return res;
  };
}

/**
 * A `fetch` that gives up on a request -- headers AND body -- after `ms`.
 *
 * Opt-in (`requestTimeoutMs`), and meant for reads known to be small, such as
 * the row groups of a search: the limit covers the whole response, so a
 * legitimately large read on a slow connection would trip it. That is why a
 * download does not set one by default.
 *
 * The body is read here, inside the limit, and handed on as a new Response:
 * a connection that stalls half-way through a body is the case seen live,
 * and it stalls after `fetch()` has already resolved.
 */
function withRequestTimeout(fetchImpl, ms) {
  if (!(ms > 0) || !Number.isFinite(ms)) return fetchImpl;
  return async (input, init = {}) => {
    const controller = new AbortController();
    const outer = init.signal;
    const onOuterAbort = () => controller.abort(outer.reason);
    if (outer?.aborted) controller.abort(outer.reason);
    else outer?.addEventListener('abort', onOuterAbort, { once: true });
    const timeout = new Error(`The request timed out after ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}: ${String(input).slice(0, 200)}`);
    timeout.name = 'TimeoutError';
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeout);
        reject(timeout);
      }, ms);
    });
    const work = (async () => {
      const res = await fetchImpl(input, { ...init, signal: controller.signal });
      if (init.method === 'HEAD' || res.body === null) return res;
      const body = await res.arrayBuffer();
      return new Response(res.status === 204 || res.status === 304 ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
    })();
    work.catch(() => {});
    try {
      return await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    }
  };
}

/** @param {any} metadata @returns {RowGroupInfo[]} */
function decodeRowGroups(metadata) {
  /** @type {RowGroupInfo[]} */
  const out = [];
  let rowStart = 0;
  metadata.row_groups.forEach((rg, index) => {
    const numRows = Number(rg.num_rows);
    const columns = new Map();
    for (const col of rg.columns) {
      const meta = col.meta_data;
      if (!meta) continue;
      const path = meta.path_in_schema.join('.');
      // Native Parquet GeospatialStatistics (GEOMETRY logical type, i.e.
      // GeoParquet 2.0). Carried alongside `statistics` because they are a
      // *separate* thrift field that ordinary min/max stats never populate
      // for a geometry column -- and because they let us prune files that
      // publish no covering column at all. See prune.js.
      const geo = meta.geospatial_statistics?.bbox;
      // A published index may also carry the ANTIMERIDIAN SPLIT of the same
      // extent (`cng-pqidx/1.0` §6.7), which parquet itself cannot express.
      // Only well-formed boxes are kept, so a malformed document degrades to
      // the single enclosing bbox rather than pruning on nonsense.
      const splitRaw = meta.geospatial_statistics?.bbox_split;
      const wellFormedSplit = Array.isArray(splitRaw)
        ? splitRaw.filter((b) => Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === 'number' && Number.isFinite(v)))
        : [];
      // Finding 10: every box of a split MUST be CONTAINED in the row
      // group's own enclosing bbox. A split box that reaches outside it is
      // not a narrower answer -- it is a WRONG one: a query against the
      // split alone could miss a row the enclosing box would correctly
      // have kept. If any box fails containment, the whole split is
      // untrustworthy (which box is wrong is not knowable from here) and
      // is dropped, falling back to the single enclosing box.
      const isContained = (b) =>
        geo && b[0] >= geo.xmin && b[1] >= geo.ymin && b[2] <= geo.xmax && b[3] <= geo.ymax;
      const split = wellFormedSplit.length > 0 && wellFormedSplit.every(isContained) ? wellFormedSplit : [];
      // The chunk's byte range, as hyparquet's planner computes it
      // (`dictionary_page_offset || data_page_offset`, plus the compressed
      // size). Kept so a read's real request count can be planned -- and
      // predicted by an estimate -- without re-reading the footer; see
      // coalesce.js `plannedRanges`.
      const chunkOffset = Number(meta.dictionary_page_offset || meta.data_page_offset || 0);
      const compressed = Number(meta.total_compressed_size ?? 0);
      columns.set(path, {
        startByte: chunkOffset,
        endByte: chunkOffset + compressed,
        statistics: meta.statistics,
        geoStats: geo && [geo.xmin, geo.ymin, geo.xmax, geo.ymax].every((v) => typeof v === 'number' && Number.isFinite(v))
          ? { xmin: geo.xmin, ymin: geo.ymin, xmax: geo.xmax, ymax: geo.ymax, ...(split.length ? { split } : {}) }
          : undefined,
        totalCompressedSize: Number(meta.total_compressed_size ?? 0),
        // `null`, not `0`, when the chunk declares none at all (a real
        // footer always does; an index built without it, finding 3, does
        // not) -- `avgColumnBytesPerRow` (prune.js) reads this distinction.
        totalUncompressedSize: meta.total_uncompressed_size !== undefined ? Number(meta.total_uncompressed_size) : null,
      });
    }
    out.push({ index, rowStart, rowEnd: rowStart + numRows, numRows, columns });
    rowStart += numRows;
  });
  return out;
}

/** Sum of `totalCompressedSize` for a set of column (top-level) names across one row group. @param {RowGroupInfo} rg @param {string[]} columnNames */
export function rowGroupBytesForColumns(rg, columnNames) {
  let bytes = 0;
  for (const [path, col] of rg.columns) {
    const top = path.split('.')[0];
    if (columnNames.includes(top)) bytes += col.totalCompressedSize;
  }
  return bytes;
}

/**
 * Read decoded row objects for one row group (or an arbitrary absolute
 * [rowStart, rowEnd) range), optionally projected to `columns`. The AsyncBuffer
 * on `handle.file` already carries its own fetch/signal (bound at
 * `openParquetFile` time), so no `fetch` argument is needed here.
 * The buffer is wrapped, per call, by `coalescingBuffer` (coalesce.js): the
 * column-chunk ranges hyparquet plans for THIS read -- it issues them all in
 * one tick -- are merged where they sit close enough together, so a
 * projection scattered across a row group costs fewer requests. Per call,
 * deliberately: merging across concurrent row-group reads would make two row
 * groups arrive in one response, which is exactly what
 * `deliveryOrder: 'completion'` exists to avoid, and would untie
 * `coalesce.js`'s `plannedRequestCount` from what a read really does. The
 * wrapper is above the AsyncBuffer, so `sizeCheckedFetch`, `cache:
 * 'no-store'` and the abort signal all still see every response.
 *
 * @param {{ file: any, metadata: any, signal?: AbortSignal, url?: string, coalesce?: object|null }} handle
 * @param {{ rowStart: number, rowEnd: number, columns?: string[] }} range
 */
export async function readRows(handle, range) {
  const { hyparquet, compressors } = await loadHyparquet();
  try {
    return await hyparquet.parquetReadObjects({
      file: coalescingBuffer(handle.file, handle.coalesce ?? null),
      metadata: handle.metadata,
      rowStart: range.rowStart,
      rowEnd: range.rowEnd,
      columns: range.columns,
      compressors,
      // `utf8: false` is the other half of the openParquetFile's
      // `geoparquet: false` fix: disabling GeoParquet auto-decode alone
      // only removes the GEOMETRY *logical type* hyparquet would have
      // assigned -- it does NOT, by itself, make the column come back as
      // raw bytes. hyparquet's own fallback for any BYTE_ARRAY column
      // with no converted/logical type is to decode it as a UTF-8
      // *string* by default (`utf8: true` is the hyparquet default), which
      // silently mangles binary WKB. `utf8: false` only affects columns
      // with no declared string type -- a real VARCHAR/STRING column
      // (`converted_type: 'UTF8'` or a STRING logical type, which every
      // non-geometry text column here has) decodes as a string either
      // way. Verified against both a DuckDB-written GEOMETRY column (geo
      // kv-metadata present) and a plain BLOB column (no geo metadata) --
      // both need both flags to come back as Uint8Array.
      utf8: false,
    });
  } catch (cause) {
    const cancelled = cancellationOf(cause, handle.signal, 'reading parquet row data');
    if (cancelled) throw cancelled;
    // Already the right error, raised by `sizeCheckedFetch`: keep its
    // `retryable` and its context rather than burying them in a `cause`.
    if (isFileChanged(cause)) throw cause;
    // A column this file does not have: hyparquet throws
    // "parquet column not found: <name>" before it reads a byte. Nothing
    // about a second attempt differs, so this one says which column, and
    // says not to retry.
    const missing = /parquet column not found:\s*(.+)$/i.exec(String(/** @type {any} */ (cause)?.message ?? ''))?.[1]?.trim();
    if (missing) {
      throw new CngError(`${handle.url ? `${handle.url} has ` : 'The file has '}no column "${missing}".`, 'DATASET_UNRESOLVED', {
        cause,
        retryable: false,
        context: { reason: SCHEMA_MISMATCH, column: missing, ...(handle.url ? { url: handle.url } : {}) },
      });
    }
    throw new CngError('Failed to read parquet row data.', 'DATASET_UNRESOLVED', { cause });
  }
}
