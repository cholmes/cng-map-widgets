// @cngeo/stac -- ImagerySearch: scenes from a STAC-GeoParquet item table, by
// area, time and attributes.
//
// It is `@cngeo/extract-core`'s `queryRows` (same resolve -> prune -> read as a
// download) plus the four things a scene search needs on top:
//
//   1. One search at a time. A new search supersedes the one in flight, which
//      stops reading and resolves empty -- never rejects, and never delivers
//      another scene (the `Geocoder.search` contract).
//   2. What planning learns is kept (a plan cache), and the dataset is resolved
//      once. E14 measured the alternative on Sentinel-2: 13 listing requests
//      and a 7.9 MB footer before EVERY search read a row.
//   3. Rows become `Scene`s: one shape whatever the collection calls its
//      columns or however it encodes a bbox, a time, or its assets.
//   4. A scene's files are resolved when it is added to the map, not for every
//      row of every search -- unless they are a small struct that came along
//      anyway.

import { CngError, validateLayerSpec } from '@cngeo/spec';
import { queryRows, describeDataset, createPlanCache, warmParts } from '@cngeo/extract-core';
import { httpUrl } from './url.js';
import { asUtc } from './time.js';
import { isTiffType } from './media-type.js';

/**
 * @typedef {Object} Scene
 * @property {string} id
 * @property {string|null} datetime  ISO 8601.
 * @property {string|null} start     For a scene that covers a span.
 * @property {string|null} end
 * @property {[number, number, number, number]|null} bbox  `[w, s, e, n]`.
 * @property {object|null} geometry  GeoJSON footprint.
 * @property {Record<string, unknown>} properties  Every other column the search read.
 * @property {string|null} thumbnail  An http(s) URL.
 * @property {string|null} self       The scene's own STAC item document, when its row links to one.
 * @property {Record<string, { href: string, type?: string, roles?: string[] }>} [assets]  Present only when the search read them.
 */

const COG_TYPE = 'image/tiff; application=geotiff; profile=cloud-optimized';
const DEFAULT_LIMIT = 200;
const DEFAULT_SCAN_LIMIT = 5000;
const DEFAULT_TIMEOUT_MS = 60_000;
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A stored time as ISO 8601: a `Date` (a parquet timestamp), an ISO string, or epoch milliseconds. */
function isoTime(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
  return typeof value === 'string' ? value : null;
}

/** A STAC-GeoParquet bbox -- a `[w, s, e, n]` list, a 3D list, or an `{xmin, ymin, xmax, ymax}` struct -- as `[w, s, e, n]`. */
function bboxOf(value, geometry) {
  let box = null;
  if (Array.isArray(value)) box = value.length >= 6 ? [value[0], value[1], value[3], value[4]] : value.slice(0, 4);
  else if (isObject(value)) box = [value.xmin, value.ymin, value.xmax, value.ymax];
  if (box && box.length === 4 && box.every((n) => typeof n === 'number' && Number.isFinite(n))) return box;
  return geometry ? geometryBBox(geometry) : null;
}

function geometryBBox(geometry) {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  const walk = (c) => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number' && typeof c[1] === 'number') {
      w = Math.min(w, c[0]);
      e = Math.max(e, c[0]);
      s = Math.min(s, c[1]);
      n = Math.max(n, c[1]);
    } else for (const child of c) walk(child);
  };
  walk(geometry.coordinates ?? (geometry.geometries ?? []).map((g) => g.coordinates));
  return Number.isFinite(w) && Number.isFinite(s) ? [w, s, e, n] : null;
}

/**
 * A scene's assets as a plain map, from a struct, a JSON string, or an item
 * document. A struct column holds every key any item uses, null where this
 * item has none: those are not assets. Relative hrefs resolve against `base`.
 * @returns {Record<string, object>|undefined} `undefined` when there are none.
 */
function normalizeAssets(value, base) {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!isObject(raw)) return undefined;
  const out = {};
  for (const [key, asset] of Object.entries(raw)) {
    if (!isObject(asset) || typeof asset.href !== 'string' || !asset.href) continue;
    const clean = {};
    for (const [k, v] of Object.entries(asset)) if (v !== null && v !== undefined) clean[k] = v;
    if (base) {
      try {
        clean.href = new URL(asset.href, base).href;
      } catch {
        // an href that is not a URL at all is kept as published
      }
    }
    out[key] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Order scenes. `sort.by` is `'datetime'` (a scene's instant, else the start
 * of its span) or a property name; a scene with no value sorts LAST in either
 * direction; ties keep their order. Returns a new array.
 * @param {Scene[]} scenes
 * @param {{ by?: string, order?: 'asc'|'desc' }} [sort] Default: newest first.
 */
export function sortScenes(scenes, sort = {}) {
  const by = sort.by ?? 'datetime';
  const direction = (sort.order ?? (by === 'datetime' ? 'desc' : 'asc')) === 'desc' ? -1 : 1;
  const keyOf = (scene) => {
    if (by === 'datetime') {
      const ms = Date.parse(scene.datetime ?? scene.start ?? scene.end ?? '');
      return Number.isFinite(ms) ? ms : null;
    }
    const v = scene.properties?.[by];
    return v === undefined || v === null || (typeof v === 'number' && Number.isNaN(v)) ? null : v;
  };
  return scenes
    .map((scene) => ({ scene, key: keyOf(scene) }))
    .sort((a, b) => {
      if (a.key === null || b.key === null) return a.key === b.key ? 0 : a.key === null ? 1 : -1;
      return a.key < b.key ? -direction : a.key > b.key ? direction : 0;
    })
    .map((entry) => entry.scene);
}

/**
 * The display range a STAC asset DECLARES, as `[min, max]` in the file's own
 * digital numbers, or null where it declares none.
 *
 * Read from the raster extension's `raster:bands[].statistics`
 * (`minimum`/`maximum`), widened across the bands the asset lists, because
 * one stretch is applied to all of them. `bands[].statistics` -- where a
 * publisher has moved to the 1.1 `bands` field -- is read the same way.
 *
 * Why a consumer needs this at all: an 8-bit RGB COG carries its own display
 * range by construction, but a uint16 one does not, and a renderer that
 * normalizes by the sample type's range draws it almost black. Where the
 * publisher states the statistics, that is the answer and nothing has to be
 * read to find it. **Most published imagery states nothing** -- OpenAerialMap
 * declares no `raster:bands` on any of its 19,336 items -- so a renderer
 * still needs a fallback of its own; see `@cngeo/maplibre`'s cog renderer.
 *
 * @param {object|null|undefined} asset One STAC asset object.
 * @returns {[number, number]|null}
 */
export function rescaleFromAsset(asset) {
  const bands = Array.isArray(asset?.['raster:bands']) ? asset['raster:bands'] : Array.isArray(asset?.bands) ? asset.bands : [];
  let min = Infinity;
  let max = -Infinity;
  for (const band of bands) {
    const stats = isObject(band) ? (band.statistics ?? band['raster:statistics']) : null;
    if (!isObject(stats)) continue;
    const lo = Number(stats.minimum);
    const hi = Number(stats.maximum);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    min = Math.min(min, lo);
    max = Math.max(max, hi);
  }
  return Number.isFinite(min) && Number.isFinite(max) && max > min ? [min, max] : null;
}

const superseded = () => ({ scenes: [], truncated: false, matched: 0, partial: false, plan: null, superseded: true });

/**
 * Check a profile -- a reading of the collection DOCUMENT -- against what the
 * item table really holds, and add the two columns only this class knows it
 * wants (`links`, to resolve a scene later; `title`, for a layer's name).
 *
 * `described.columns` is the file's real schema when the dataset is one file.
 * For a partitioned dataset no footer has been read, and the columns the
 * collection declared are all there is to go on.
 *
 * An entry may name a column WITHOUT saying whether it is a struct: that is
 * what `@cngeo/extract-core`'s `schemaColumns()` reports when the plan came
 * from a published index, whose `coverage.file_columns` lists every column
 * the file holds but describes none of them. A missing `struct` therefore
 * means "not known", never `false` -- reading it as `false` would decide
 * that a struct `assets` column is a JSON string and quietly stop a search
 * reading the assets it could have had. Presence, which is what every other
 * decision here turns on, is answered correctly either way.
 */
function settleProfile(profile, described) {
  const real = described.columns ? new Map(described.columns.map((c) => [c.name, c])) : null;
  const declared = Array.isArray(described.dataset.table?.columns) ? new Set(described.dataset.table.columns.map((c) => c?.name)) : null;
  const has = (name) => (real ? real.has(name) : declared ? declared.has(name) : false);
  const settled = { ...profile, table: { ...profile.table }, filters: [...profile.filters] };

  // The dataset's bbox COVERING (`{ kind: 'struct', column: 'bbox' }` for a
  // stac-geoparquet mirror), as `extract-core` inferred it from the real
  // schema. Exposed because two callers outside this file need it and have no
  // other way to learn it: `compileConditions({ bbox })`, whose `is within
  // box` operator is unanswerable without one, and the seamless raster
  // layer's footprint tier, whose whole saving depends on there being a
  // covering to filter on instead of the geometry (see `search`'s
  // `footprints` option).
  if (described.table?.bbox) settled.covering = described.table.bbox;

  if (real) {
    if (settled.table.timeColumn && !has(settled.table.timeColumn)) delete settled.table.timeColumn;
    const interval = settled.table.timeInterval;
    if (interval && !(has(interval.start) && has(interval.end))) delete settled.table.timeInterval;
    const assets = real.get('assets');
    settled.assets = assets
      ? 'struct' in assets
        ? assets.struct
          ? 'struct'
          : 'json'
        : profile.assets // the column is there, but this schema does not say how it is encoded
      : 'unknown';
    if (!settled.displayAsset && assets?.struct) {
      const fields = assets.fields ?? [];
      settled.displayAsset = fields.find((f) => f === 'visual') ?? fields.find((f) => f === 'image') ?? fields[0];
    }
    if (settled.thumbnail?.column && !has(settled.thumbnail.column)) delete settled.thumbnail;
    // `{ asset: … }` names an ASSETS-struct field; a `json`-encoded assets
    // column is never read by a search (E14), so no scene can ever have that
    // asset -- promising one would be a thumbnail no scene can show.
    if (settled.thumbnail?.asset && settled.assets !== 'struct') delete settled.thumbnail;
    settled.filters = settled.filters.filter((f) => has(f.column));
  }

  const columns = new Set(real ? profile.searchColumns.filter(has) : profile.searchColumns);
  if (real) for (const c of [settled.table.timeColumn, settled.table.timeInterval?.start, settled.table.timeInterval?.end]) if (c) columns.add(c);
  if (settled.assets === 'struct') columns.add('assets');
  else {
    // A JSON `assets` is most of the file (E14) and is never read per search;
    // the row's own item link is how one scene is resolved later.
    columns.delete('assets');
    if (has('links')) columns.add('links');
  }
  if (has('title')) columns.add('title');
  settled.searchColumns = [...columns];
  return settled;
}

export class ImagerySearch {
  /**
   * @param {import('./imagery-profile.js').ImageryProfile} profile  From `imageryProfile()`.
   * @param {{
   *   cache?: object,       A `createPlanCache()` to share; one is made otherwise.
   *   fetch?: typeof fetch,
   *   maxAgeMs?: number,    Lifetime of the cache this makes (default 10 minutes).
   *   timeoutMs?: number,   How long any one request may take: preparing, a footer, a row read (default 60 s; 0 = no limit).
   *   scanLimit?: number,   Most matching rows one search reads (default 5000).
   *   coalesce?: object|boolean,  Merge each row-group read's nearby column-chunk ranges, trading bytes
   *                        for requests (`@cngeo/extract-core`'s `resolveCoalescePolicy`). Off unless
   *                        asked for: `true` halves the request count of an s2 search for +26% bytes,
   *                        which measured no faster at the default 12 concurrent reads.
   *   footprints?: 'geometry'|'bbox',  What a scene's footprint is read from. See `search()`.
   * }} [options]
   */
  constructor(profile, options = {}) {
    /** The profile in use. After `warm()` it has been checked against the item table. */
    this.profile = profile;
    this._given = profile;
    this._fetch = options.fetch;
    // One limit for every request a search waits on: resolving the dataset,
    // listing its files, a footer, a row read. Hangs are real (one live
    // search waited 140 s), and without a limit a stalled request holds the
    // search, and every search after it, until the page is reloaded.
    this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._ownsCache = !options.cache;
    this._cache =
      options.cache ??
      createPlanCache({ loadTimeoutMs: this._timeoutMs, ...(options.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs }) });
    this._scanLimit = options.scanLimit ?? DEFAULT_SCAN_LIMIT;
    // Forwarded to every row-group read. Off unless a caller asks: halving
    // the request count costs +26% bytes, and measured no faster at the
    // engine's 12 concurrent reads (extract-core's `resolveCoalescePolicy`).
    this._coalesce = options.coalesce;
    this._footprints = options.footprints === 'bbox' ? 'bbox' : 'geometry';
    this._generation = 0;
    /** @type {AbortController|null} */
    this._controller = null;
    /** @type {Promise<void>|null} */
    this._ready = null;
    this._dataset = null;
    /** @type {Map<string, Promise<Record<string, object>>>} */
    this._items = new Map();
    /** The window the most recent footer-warming call was for; see `warm()`. */
    this._footerWarmKey = null;
    /** @type {Promise<void>|null} */
    this._footerWarm = null;
  }

  /**
   * Resolve the dataset, list its parts and -- for a single-file item table --
   * read its footer and settle the profile against it. Idempotent; a search
   * calls it. Call it yourself when a search panel opens, so the first search
   * does not pay for it. A failure is not remembered.
   *
   * With `window` (`{ area?, time? }` -- the same shape `search()` takes),
   * also opens the footer(s) of whichever parts that window selects, for a
   * PARTITIONED dataset (Sentinel-2's year files): once this resolves, a
   * `search()` with the same window finds the listing AND those footers
   * already in the plan cache, and pays for row reads only. Omit `window`
   * (or call `warm()` with none) and this costs exactly what it always
   * did -- the listing, never a part's footer opened blindly. Call it again
   * with a new window (a changed date field) to warm that one too; a
   * search that starts before either finishes shares the same underlying
   * listing/footer loads rather than repeating them (plan-cache.js), and a
   * footer that fails to open here is never fatal and is simply not in the
   * cache afterwards -- the search that actually needs it reads it itself.
   * @param {{ area?: import('@cngeo/spec').Area|null, time?: { start?: string, end?: string } }} [window]
   * @returns {Promise<void>}
   */
  warm(window) {
    if (!this._ready) {
      // Under its own time limit, not any one search's signal: a search that
      // is superseded must not undo a preparation the next search needs.
      const controller = new AbortController();
      const ms = this._timeoutMs;
      const limited = ms > 0 && Number.isFinite(ms);
      const timedOut = () =>
        new CngError(`Timed out after ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`} preparing to search "${this._given.id}".`, 'NETWORK', {
          retryable: true,
          context: { reason: 'timeout', timeoutMs: ms, collection: this._given.id },
        });
      let timer;
      const limit = new Promise((_, reject) => {
        if (limited) {
          timer = setTimeout(() => {
            controller.abort();
            reject(timedOut());
          }, ms);
        }
      });
      const work = describeDataset(this._given.dataset, {
        cache: this._cache,
        fetch: this._fetch,
        signal: limited ? controller.signal : undefined,
        // The collection document the profile was already built from, if
        // any -- so this does not re-fetch what the caller (and
        // `imageryProfile()`) already read. See `resolveDataset`'s doc
        // comment in `@cngeo/extract-core`.
        collectionDocument: this._given.collectionDocument,
        // What a search will ask for -- in principle, so that for a
        // single-file item table this reads the part's published index
        // rather than its footer when one covers the search. In practice,
        // `describeDataset({ columns })` can only do that for a dataset
        // whose descriptor declares `table.columns` (its `projectionFor`
        // returns null otherwise, finding 11), and `imageryProfile()`'s
        // single-file dataset declares no `table` at all -- so today this
        // always reads the footer here, exactly as omitting `columns`
        // would. Left in place for the partitioned case (`warmParts`
        // below), and in case a future profile DOES declare a table.
        columns: this._given.searchColumns,
      }).then((described) => {
        this._dataset = described.dataset;
        this.profile = settleProfile(this._given, described);
      });
      work.catch(() => {});
      const ready = Promise.race([work, limit])
        .catch((err) => {
          if (!controller.signal.aborted) throw err;
          // Whatever it was waiting on is still sitting in the cache, about
          // to time out itself. Drop it, so that trying again starts a new
          // request instead of joining the one that just failed.
          if (this._ownsCache) this._cache.clear();
          throw timedOut();
        })
        .finally(() => clearTimeout(timer));
      this._ready = ready;
      ready.catch(() => {
        if (this._ready === ready) this._ready = null;
      });
    }
    const base = this._ready;
    const time = window?.time && (window.time.start || window.time.end) ? window.time : undefined;
    const area = window?.area ?? null;
    if (!time && !area) return base;
    // Dedupe repeat calls with the SAME window (the control re-warms on
    // every date-field change): a window already being warmed, or one
    // already warmed by the time this is called again, is not warmed a
    // second time -- `warmParts` itself would no-op on an already-cached
    // footer anyway, but this also skips resolving/listing again.
    const key = JSON.stringify({ time: time ?? null, areaId: area?.id ?? null });
    if (this._footerWarmKey !== key) {
      this._footerWarmKey = key;
      this._footerWarm = base.then(
        () =>
          // `columns` is what a search will ask for, and it is what decides
          // whether a part's PUBLISHED INDEX can answer it (0.25 MB) or its
          // footer must be read (7.9 MB, measured on Sentinel-2's 2025
          // part). Warming the wrong one of the two is worse than not
          // warming at all: the search then pays for the other anyway. It
          // is read from `this.profile`, which `base` has by now settled
          // against the item table, so it is the same list `search()` will
          // put in `filter.columns.include`.
          warmParts(this._dataset, { area, time }, { cache: this._cache, fetch: this._fetch, columns: this.profile.searchColumns }).catch(() => {}),
        () => {}, // the base preparation's own failure is base's to report, not this
      );
    }
    // `base` is awaited directly (not just through the chain above) so its
    // rejection -- a real failure, e.g. a timeout -- still propagates; a
    // footer-warming failure never does (see above).
    return Promise.all([base, this._footerWarm]).then(() => undefined);
  }

  /**
   * Find scenes. Starting a search supersedes the one in flight, which
   * resolves `{ scenes: [], superseded: true }`.
   *
   * `sort` and `limit` apply to what was READ, and a read is bounded by
   * `scanLimit` matching rows: rows come in COMPLETION order (this search
   * reads with `deliveryOrder: 'completion'`, not file order), so the
   * newest N cannot be had without reading every match. `partial: true` says the read stopped
   * at `scanLimit` and the order is over that subset only -- narrow the area or
   * the dates. `truncated` says there were more matches than `scenes` returned.
   *
   * `onScenes` receives matches as each row group is read, unsorted and
   * uncut; the resolved `scenes` is the sorted, limited answer.
   *
   * `footprints` is what a scene's footprint is read from, and on a large
   * item mirror it is the difference between a search and a download:
   *
   *   `'geometry'` (the default) reads the geometry column and decodes it, so
   *      a scene carries its real polygon and the spatial filter is the exact
   *      edge test (`spatial.mode: 'intersects'`).
   *   `'bbox'` reads NEITHER: the projection drops the geometry column and
   *      the spatial filter is `mode: 'bbox'`, which `columns.js`'s
   *      `geometryNeededForFilter` answers with "the covering's own
   *      statistics are enough". A scene's footprint is then its bbox, which
   *      `footprintsGeoJson` already draws as a rectangle.
   *
   * Measured on FTW 2024's item mirror (14,593 items, 19.98 MB, ONE row
   * group, so row-group pruning has nothing to prune and the projection is
   * the only lever that exists): the geometry column is 18.64 MB of it and
   * the four `bbox` struct fields are 0.28 MB. `'bbox'` is what the seamless
   * raster layer's footprint tier uses for exactly that reason -- a national
   * footprint read for ~0.3 MB rather than ~19 MB -- and it is why that tier
   * can run at all on a collection with no row groups to prune.
   *
   * @param {{
   *   area?: import('@cngeo/spec').Area|null,
   *   time?: { start?: string, end?: string, closed?: string },
   *   where?: object[],
   *   sort?: { by?: string, order?: 'asc'|'desc' },
   *   limit?: number,
   *   scanLimit?: number,
   *   footprints?: 'geometry'|'bbox',
   *   onScenes?: (scenes: Scene[]) => void|Promise<void>,
   *   onPlan?: (plan: object) => void,
   *   onProgress?: (progress: object) => void,
   * }} [query]
   * @returns {Promise<{ scenes: Scene[], truncated: boolean, matched: number, partial: boolean, plan: object|null, superseded?: true }>}
   */
  async search(query = {}) {
    const generation = ++this._generation;
    this._controller?.abort('superseded');
    const controller = new AbortController();
    this._controller = controller;
    const stale = () => generation !== this._generation;
    try {
      // Raced against this search's own cancellation: the preparation is
      // shared and goes on, but a search that has been superseded or
      // cancelled must resolve NOW, not when a stuck request gives up.
      await Promise.race([
        this.warm(),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('superseded')), { once: true });
        }),
      ]);
      if (stale()) return superseded();
      const profile = this.profile;
      // A non-positive or non-finite limit means "use the default", not "one scene".
      const limit = Number.isFinite(query.limit) && query.limit > 0 ? Math.trunc(query.limit) : DEFAULT_LIMIT;
      const scanLimit = Math.max(limit, Math.trunc(query.scanLimit ?? this._scanLimit));
      // A zone-less date-time ('2025-06-06T00:00:00', what <input type="datetime-local">
      // produces) is UTC, not the reader's own zone: stored row times are UTC too.
      const time =
        query.time && (query.time.start || query.time.end)
          ? { ...query.time, ...(query.time.start ? { start: asUtc(query.time.start) } : {}), ...(query.time.end ? { end: asUtc(query.time.end) } : {}) }
          : null;
      const footprints = query.footprints ?? this._footprints;
      const boxOnly = footprints === 'bbox';
      const filter = {
        spec: 'cng-filter/1.0',
        spatial: { mode: boxOnly ? 'bbox' : 'intersects' },
        ...(time ? { time } : {}),
        ...(Array.isArray(query.where) && query.where.length ? { where: query.where } : {}),
        // `includeBbox`: without it extract-core drops a covering column from the output.
        // `dropGeometry` is both halves of `'bbox'`: the geometry is left out of
        // the OUTPUT by `resolveOutputColumns` and out of the READ by
        // `resolveReadColumns`, which only forces it in when the filter needs
        // it -- and with a covering and `mode: 'bbox'`, it does not.
        columns: {
          include: boxOnly ? profile.searchColumns.filter((c) => c !== profile.table.geometryColumn) : profile.searchColumns,
          includeBbox: true,
          ...(boxOnly ? { dropGeometry: true } : {}),
        },
        limit: scanLimit,
      };
      /** @type {Scene[]} */
      const scenes = [];
      const result = await queryRows(this._dataset, query.area ?? null, filter, {
        cache: this._cache,
        fetch: this._fetch,
        signal: controller.signal,
        // With `footprints: 'bbox'` the geometry column is not read, so there
        // is nothing to decode and nothing to hand back under its name.
        ...(boxOnly ? { geometry: /** @type {const} */ ('none') } : {}),
        // A search's row reads are small, so a whole-response limit is safe
        // here (it is not for a download). A read that trips it is made again.
        requestTimeoutMs: this._timeoutMs,
        // A search is many small reads against one host, and one read failing
        // for good fails all of it. Two more tries, a moment apart (seen
        // live: a host that answered 520 to a read and to its first retry).
        readRetries: 2,
        // A search sorts its own results (`sortScenes`, after the scan
        // completes) and has no use for file order, so a slow early row
        // group should not hold up `onScenes` for every later one that
        // already finished reading (engine-hyparquet.js's module doc
        // comment). `scanLimit` (`filter.limit` here) is then satisfied by
        // completion order rather than file order -- a deliberate trade,
        // documented there and acceptable for a soft scan ceiling almost
        // never actually reached by a real search.
        deliveryOrder: 'completion',
        coalesce: this._coalesce,
        onPlan: (plan) => {
          if (!stale()) query.onPlan?.(plan);
        },
        onProgress: (progress) => {
          if (!stale()) query.onProgress?.(progress);
        },
        onRows: async (rows) => {
          if (stale()) return;
          const batch = rows.map((row) => sceneFromRow(row, profile));
          for (const scene of batch) scenes.push(scene); // not push(...batch): a batch is one row group, unbounded
          await query.onScenes?.(batch);
        },
      });
      if (stale()) return superseded();
      const sorted = sortScenes(scenes, query.sort);
      return {
        scenes: sorted.slice(0, limit),
        truncated: result.truncated || sorted.length > limit,
        matched: scenes.length,
        partial: result.truncated,
        plan: result.plan,
      };
    } catch (err) {
      // Whatever an abandoned search ran into -- its own cancellation above
      // all -- is not the caller's problem: a newer search owns the result.
      if (stale()) return superseded();
      throw err;
    } finally {
      if (this._controller === controller) this._controller = null;
    }
  }

  /**
   * A scene's files. First that applies:
   *   1. the assets its row carried (a struct read with the search);
   *   2. `profile.assetHref(scene)` -- a naming convention, as the display asset;
   *   3. the scene's own STAC item document (`scene.self`), one request, kept.
   * Otherwise `SCENE_ASSETS_UNAVAILABLE`, naming the scene.
   * @param {Scene} scene
   * @returns {Promise<Record<string, { href: string, type?: string, roles?: string[] }>>}
   */
  async resolveAssets(scene) {
    if (isObject(scene?.assets) && Object.keys(scene.assets).length) return scene.assets;
    const profile = this.profile;
    let conventional = null;
    try {
      conventional = httpUrl(profile.assetHref?.(scene));
    } catch {
      conventional = null; // a convention that throws on this scene simply does not apply to it
    }
    if (conventional) return { [profile.displayAsset ?? 'visual']: { href: conventional, type: COG_TYPE, roles: ['visual'] } };
    const self = httpUrl(scene?.self);
    if (!self) throw this._unavailable(scene, 'no-source', 'its row carries no assets and no link to its own STAC item');
    let pending = this._items.get(self);
    if (!pending) {
      pending = this._fetchItemAssets(scene, self);
      this._items.set(self, pending);
      pending.catch(() => {
        if (this._items.get(self) === pending) this._items.delete(self);
      });
    }
    return pending;
  }

  async _fetchItemAssets(scene, self) {
    const fetchImpl = this._fetch ?? globalThis.fetch.bind(globalThis);
    let item;
    try {
      const res = await fetchImpl(self);
      if (!res.ok) throw this._unavailable(scene, 'item-fetch-failed', `its STAC item returned HTTP ${res.status}`, { url: self, status: res.status });
      item = await res.json();
    } catch (cause) {
      if (cause?.code === 'SCENE_ASSETS_UNAVAILABLE') throw cause;
      throw this._unavailable(scene, 'item-fetch-failed', 'its STAC item could not be read', { url: self }, cause);
    }
    const assets = normalizeAssets(isObject(item) ? item.assets : undefined, self);
    if (!assets) throw this._unavailable(scene, 'item-has-no-assets', 'its STAC item lists no assets', { url: self });
    return assets;
  }

  _unavailable(scene, reason, why, context = {}, cause) {
    const id = scene?.id ?? '(unknown)';
    return new CngError(`The files of scene "${id}" could not be worked out: ${why}.`, 'SCENE_ASSETS_UNAVAILABLE', {
      retryable: false,
      context: { scene: id, collection: this.profile.id, reason, ...context },
      ...(cause ? { cause } : {}),
    });
  }

  /**
   * One scene as a map layer: a `cog` LayerSpec in the collection's `group`,
   * ready for `LayerManager.add()`.
   *
   * The asset is `options.asset ?? profile.displayAsset`. It must be an
   * http(s) GeoTIFF; anything else is `LAYER_UNSUPPORTED`, and a missing asset
   * `SCENE_ASSETS_UNAVAILABLE` -- never a layer that draws nothing.
   * @param {Scene} scene
   * @param {{ asset?: string }} [options]
   * @returns {Promise<object>} A validated LayerSpec.
   */
  async layerSpecFor(scene, options = {}) {
    const profile = this.profile;
    const assets = await this.resolveAssets(scene);
    const key = options.asset ?? profile.displayAsset ?? Object.keys(assets).find((k) => /tiff/i.test(assets[k].type ?? ''));
    const asset = key ? assets[key] : undefined;
    if (!asset) {
      throw this._unavailable(scene, 'no-such-asset', `it has no "${key ?? '(picture)'}" asset`, { asset: key ?? null, available: Object.keys(assets) });
    }
    const url = httpUrl(asset.href);
    const type = typeof asset.type === 'string' ? asset.type : '';
    const isTiff = isTiffType(type) || (!type && /\.tiff?$/i.test(url ? new URL(url).pathname : ''));
    if (!url || !isTiff) {
      throw new CngError(
        `Asset "${key}" of scene "${scene.id}" cannot be drawn: ${url ? `it is ${type || 'not a GeoTIFF'}` : 'its address is not http(s)'}.`,
        'LAYER_UNSUPPORTED',
        { retryable: false, context: { scene: scene.id, collection: profile.id, asset: key, href: asset.href, type: type || null } },
      );
    }
    const alternate = Boolean(options.asset) && options.asset !== profile.displayAsset;
    const title = typeof scene.properties?.title === 'string' && scene.properties.title ? scene.properties.title : scene.id;
    const box = scene.bbox;
    const boxOk = Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[0] <= box[2] && box[1] <= box[3];
    const from = scene.start ?? scene.datetime ?? null;
    const to = scene.end ?? scene.datetime ?? null;
    const thumbnail = httpUrl(scene.thumbnail);
    // The display range, when the publisher declares one. A renderer needs it
    // for anything that is not 8-bit, and this is the only place it can be
    // had without reading pixels.
    const rescale = rescaleFromAsset(asset);
    return validateLayerSpec({
      spec: 'cng-layer/1.0',
      id: `${profile.id}:${scene.id}${alternate ? `:${key}` : ''}`,
      title: alternate ? `${title} (${key})` : title,
      kind: 'cog',
      source: { url, ...(rescale ? { rescale } : {}) },
      // A footprint across the antimeridian has no single [w, s, e, n] box.
      ...(boxOk ? { bbox: box } : {}),
      ...(from || to ? { temporal: [from, to] } : {}),
      attribution: profile.attribution ?? [],
      group: profile.id,
      ...(thumbnail ? { thumbnail } : {}),
    });
  }

  /**
   * Reorder scenes already found, without reading anything: `sortScenes`, as
   * a method, so a view that holds only this object can reorder its list.
   * Right only when the list is every match; see `truncated`.
   */
  sort(scenes, sort) {
    return sortScenes(scenes, sort);
  }

  /** Stop the search in flight; it resolves superseded. Everything cached is kept. */
  cancel() {
    this._generation += 1;
    this._controller?.abort('cancelled');
    this._controller = null;
  }

  /** Stop the search in flight (it resolves superseded) and forget what was cached. The object stays usable. */
  close() {
    this.cancel();
    this._items.clear();
    // A cache the host passed in is the host's, and may be serving other searches.
    if (this._ownsCache) this._cache.clear();
    this._ready = null;
    this._footerWarmKey = null;
    this._footerWarm = null;
  }
}

/** One read row -> one Scene. */
function sceneFromRow(row, profile) {
  const { idColumn, geometryColumn, timeColumn, timeInterval } = profile.table;
  // A relative href in the row (a struct asset, a `self` link, a thumbnail
  // column) is relative to the item TABLE's own address, not the scene's
  // row: use the one file a single-file item table is read from when there
  // is one (`profile.dataset.source.url`), else the collection's own URL --
  // the fallback a partitioned item table (no single file) needs.
  const base = profile.dataset?.source?.url ?? profile.collectionUrl;
  const geometry = row[geometryColumn] ?? null;
  const assets = 'assets' in row ? normalizeAssets(row.assets, base) : undefined;
  const thumbnailColumn = profile.thumbnail?.column;
  const reserved = new Set([idColumn, geometryColumn, 'bbox', 'assets', 'links', timeColumn, timeInterval?.start, timeInterval?.end, thumbnailColumn]);
  const properties = {};
  for (const [key, value] of Object.entries(row)) if (!reserved.has(key)) properties[key] = value;
  const self = Array.isArray(row.links) ? row.links.find((l) => isObject(l) && l.rel === 'self' && httpUrl(l.href, base)) : null;
  /** @type {Scene} */
  const scene = {
    id: String(row[idColumn]),
    datetime: timeColumn ? isoTime(row[timeColumn]) : null,
    start: timeInterval ? isoTime(row[timeInterval.start]) : null,
    end: timeInterval ? isoTime(row[timeInterval.end]) : null,
    bbox: bboxOf(row.bbox, geometry),
    geometry,
    properties,
    thumbnail: httpUrl(thumbnailColumn ? row[thumbnailColumn] : assets?.[profile.thumbnail?.asset]?.href, base) ?? null,
    self: self ? httpUrl(self.href, base) : null,
  };
  if (assets) scene.assets = assets;
  return scene;
}
