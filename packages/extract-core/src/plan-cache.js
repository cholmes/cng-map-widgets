// @cngeo/extract-core -- a cache of what planning learns.
//
// Planning a request answers two questions before any row is read: which
// files is this dataset made of (a part listing: a collection document and
// its item documents, or a mirror file), and what is in each file (its
// footer). Without a cache both are asked again on every `estimate()` and
// every `plan()`. E14 measured the cost on Sentinel-2: 13 listing requests
// and a 7.9 MB footer, 4-8 seconds, before each search read a single row.
//
// A cache is passed explicitly (`options.cache`); with none, nothing changes.
// It holds only metadata -- part lists and decoded footers -- never rows.
//
// Three properties worth knowing:
//
//   Loads are shared. Two plans that need the same footer at the same time
//   make one request. The load itself runs WITHOUT any caller's abort signal,
//   so a search that is superseded mid-plan still leaves its footers behind
//   for the search that superseded it; the aborting caller is simply
//   released early (see `raceAbort`).
//
//   Failures are not kept. A rejected load is evicted, so the next caller
//   retries.
//
//   Entries expire (`maxAgeMs`, 10 minutes by default). Published data
//   changes -- Sentinel-2's "live" parts are rewritten as new scenes arrive --
//   and a footer that no longer describes its file reads garbage. `evict(url)`
//   drops one file for a caller that has noticed exactly that, and
//   `evictParts(key)` the file list it was found in.
//
//   It is bounded (`maxEntries`, `PLAN_CACHE_MAX_ENTRIES` by default). An age
//   alone frees nothing: an entry nobody asks for again is held until someone
//   does, and a decoded footer can be megabytes.

import { CngError, CancelledError } from '@cngeo/spec';

/**
 * @typedef {Object} PlanCache
 * @property {(key: string, load: (signal?: AbortSignal) => Promise<any>) => Promise<any>} parts   A part listing, by enumeration identity.
 * @property {(url: string, load: (signal?: AbortSignal) => Promise<any>) => Promise<any>} footer  A file's footer, by URL.
 *   `load` is given the signal of the load's own time limit; pass it to every request it makes.
 * @property {(url: string) => void} evict   Forget one file's footer.
 * @property {(url: string) => void} distrustIndex  Stop using this file's published index (it was stale).
 * @property {(url: string) => boolean} indexTrusted  Whether this file's published index may still be used.
 * @property {(key: string) => void} evictParts  Forget one part listing (the key `partListingKey` gives).
 * @property {() => void} clear              Forget everything.
 * @property {() => { partListings: number, footers: number, hits: number, misses: number }} stats
 */

/**
 * How many entries each of the two maps holds by default.
 *
 * Footers are what makes this a size and not just a count: most are tens to
 * hundreds of kilobytes, but a partitioned STAC-GeoParquet part's can be ~8 MB
 * (Sentinel-2, E14). 64 is comfortably more than the parts of the dataset in
 * front of a user (FIRMS: 27 files; Sentinel-2: 12) plus a few datasets they
 * moved through, so the hit rate the cache exists for is unaffected -- and it
 * is a bound, which is the point: the previous behaviour was none at all.
 */
export const PLAN_CACHE_MAX_ENTRIES = 64;

/**
 * @param {{ maxAgeMs?: number, loadTimeoutMs?: number, maxEntries?: number, now?: () => number }} [options]
 *   `maxAgeMs` (10 minutes): how long an entry is used. `loadTimeoutMs` (2 minutes): how long one
 *   listing or footer read may take before it is abandoned; `0` for no limit. `maxEntries`
 *   (`PLAN_CACHE_MAX_ENTRIES`): how many part listings, and how many footers, are kept at once;
 *   `0` for no bound.
 * @returns {PlanCache}
 */
export function createPlanCache(options = {}) {
  const maxAgeMs = options.maxAgeMs ?? 600_000;
  const loadTimeoutMs = options.loadTimeoutMs ?? 120_000;
  const maxEntries = options.maxEntries ?? PLAN_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  /** @type {Map<string, { at: number, promise: Promise<any>, settled: boolean }>} */
  const partListings = new Map();
  const footers = new Map();
  // Files whose PUBLISHED INDEX turned out not to describe the file any
  // more (parquet-io.js's `sizeCheckedFetch`, `reason: 'index-stale'`).
  //
  // Eviction alone is not enough there: the caller's retry would fetch the
  // same index document again, rebuild the same wrong offsets, and fail the
  // same way for as long as the publisher took to regenerate it -- which,
  // measured in the catalog this feature targets, is "minutes to days"
  // (spec-draft/parquet-sidecar.md §12). So a file that proved its index
  // stale takes the FOOTER path for `maxAgeMs` -- the same window every
  // other entry here lives for -- and the next caller is told why
  // (`index-unusable`, `reason: 'stale'`). `evict()` deliberately does not
  // clear this: evicting is what a stale index causes, not a reason to
  // trust it again.
  /** @type {Map<string, number>} url -> when its index was distrusted. */
  const distrustedIndexes = new Map();
  let hits = 0;
  let misses = 0;

  /**
   * Make room: first what has expired, then the least recently used -- a Map
   * iterates in insertion order and `get` re-inserts on a hit, so the front of
   * it is the oldest use. An entry whose load is still running is skipped: it
   * is shared, and dropping it would send the next caller to the network for
   * something already on its way.
   */
  function makeRoom(map) {
    const at = now();
    for (const [key, entry] of map) if (at - entry.at > maxAgeMs) map.delete(key);
    if (!(maxEntries > 0)) return;
    for (const [key, entry] of map) {
      if (map.size <= maxEntries) return;
      if (entry.settled) map.delete(key);
    }
  }

  function get(map, key, load, what) {
    const held = map.get(key);
    if (held && now() - held.at <= maxAgeMs) {
      hits++;
      map.delete(key); // re-inserted below, so a hit counts as a use
      map.set(key, held);
      return held.promise;
    }
    misses++;
    const entry = { at: now(), promise: null, settled: false };
    entry.promise = Promise.resolve().then(() => withTimeout(load, loadTimeoutMs, what));
    entry.promise.then(
      () => {
        entry.settled = true;
      },
      () => {
        if (map.get(key) === entry) map.delete(key); // a failure is not kept
      },
    );
    map.set(key, entry);
    makeRoom(map);
    return entry.promise;
  }

  return {
    parts: (key, load) => get(partListings, key, load, "the list of the dataset's files"),
    footer: (url, load) => get(footers, url, load, `the footer of ${url}`),
    evict(url) {
      footers.delete(url);
    },
    distrustIndex(url) {
      distrustedIndexes.set(url, now());
    },
    indexTrusted(url) {
      const at = distrustedIndexes.get(url);
      if (at === undefined) return true;
      if (now() - at <= maxAgeMs) return false;
      distrustedIndexes.delete(url);
      return true;
    },
    evictParts(key) {
      partListings.delete(key);
    },
    clear() {
      partListings.clear();
      footers.clear();
      distrustedIndexes.clear();
    },
    stats: () => ({
      partListings: [...partListings.values()].filter((e) => e.settled).length,
      footers: [...footers.values()].filter((e) => e.settled).length,
      hits,
      misses,
    }),
  };
}

/**
 * Run a shared load under a time limit.
 *
 * A shared load runs without any caller's signal, so nothing a caller does can
 * stop it -- and a request that never answers would otherwise sit in the cache
 * as a promise that never settles, handed to every later caller until the
 * entry expired. The limit is that load's own: when it passes, the load's
 * signal aborts (so its requests are dropped), the load rejects as a
 * retryable `NETWORK` error with `context.reason: 'timeout'`, and -- being a
 * failure -- it is not kept.
 * @param {(signal: AbortSignal|undefined) => Promise<any>} load
 * @param {number} ms `0` (or anything not a positive finite number) means no limit.
 * @param {string} what For the message: "the footer of <url>".
 */
async function withTimeout(load, ms, what) {
  if (!(ms > 0) || !Number.isFinite(ms)) return load(undefined);
  const controller = new AbortController();
  const timedOut = () =>
    new CngError(`Timed out after ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`} waiting for ${what}.`, 'NETWORK', {
      retryable: true,
      context: { reason: 'timeout', timeoutMs: ms },
    });
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timedOut());
    }, ms);
  });
  const work = Promise.resolve().then(() => load(controller.signal));
  work.catch(() => {}); // once the limit has won, the load's own failure is nobody's to handle
  try {
    return await Promise.race([work, limit]);
  } catch (err) {
    // The abort itself surfaces from the load as a cancellation; say what it was.
    throw controller.signal.aborted ? timedOut() : err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Await a shared promise, but let THIS caller go the moment its own signal
 * aborts. The shared work is not cancelled -- other callers may be waiting on
 * it, and its result is worth keeping.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal|undefined} signal
 * @param {string} what For the error message: "listing the dataset's parts".
 * @returns {Promise<T>}
 */
export function raceAbort(promise, signal, what) {
  if (!signal) return promise;
  const cancelled = () =>
    new CancelledError(`Cancelled while ${what}.`, { context: { reason: typeof signal.reason === 'string' ? signal.reason : undefined } });
  if (signal.aborted) {
    promise.catch(() => {}); // the shared load may still fail; that is not this caller's to report
    return Promise.reject(cancelled());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * What makes two part listings the same listing, or `null` when nothing in
 * this source identifies it.
 *
 * The source's own URL(s) are part of its identity, not just how its parts are
 * enumerated: two `stac-geoparquet` sources differing only in `source.url`
 * used to produce the same key, and one dataset's file list then answered for
 * the other's. A source with no url, no glob and no enumeration has nothing to
 * tell it apart from any other, so it gets no key and is not cached at all --
 * a cache that cannot say which dataset an entry belongs to is worse than no
 * cache.
 * @param {any} source
 * @returns {string|null}
 */
export function partListingKey(source) {
  const identity = {
    url: source.url ?? null,
    urls: source.urls ?? null,
    glob: source.glob ?? null,
    enumeration: source.enumeration ?? null,
  };
  if (Object.values(identity).every((v) => v === null)) return null;
  return JSON.stringify({
    kind: source.kind,
    ...identity,
    keys: (source.keys ?? []).map((k) => [k.name, k.values ?? null]),
  });
}
