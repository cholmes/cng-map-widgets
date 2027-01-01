// @cngeo/geocoder-core -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value, with one exception: `CONTRACT_COLUMNS` below.
// See `@cngeo/spec`'s `types.js` for why the rest of this file exists; the
// shapes here are read off `Geocoder`, `ranking.js` and `address.js`.

/**
 * How the geometry for a selected result is fetched.
 *
 * `'display'` reads the pre-simplified file, `'full'` the full-resolution
 * one, and `'both'` returns display immediately and upgrades
 * `filterGeometry` in the background -- which is what anything interactive
 * should use. `upgradeDisplay` additionally swaps the drawn outline when
 * that upgrade lands.
 * @typedef {{
 *   resolution?: 'display'|'full'|'both',
 *   upgradeDisplay?: boolean,
 * }} GeometryResolverOptions
 */

/**
 * How a `Geocoder` is configured.
 *
 * `indexUrl` is the manifest (`index.json`) or a STAC Collection declaring
 * the gazetteer extension -- never the parquet, and never more than one.
 * Replacing `normalize` breaks the index's binary search unless the index
 * was rebuilt with the same function.
 *
 * `viewport` and `language` are NOT read here, despite being accepted:
 * the constructor stores them and nothing merges them into a search, so
 * setting either one here is a silent no-op. Pass them to `search()`,
 * which is the only place they are read.
 *
 * `groupCacheSize` sizes the row-group LRU a range-mode index's handle
 * carries (`handle.groupCache`, see index-loader.js's `createGroupCache`)
 * -- shared by plain search AND the address ladder, not an address-only
 * knob, despite `addresses.groupCacheSize` (below) being where it used to
 * live and still working as an alias. The top-level field wins when both
 * are given.
 * @typedef {{
 *   indexUrl?: string|string[],
 *   limit?: number,
 *   levels?: number[],
 *   countries?: string[],
 *   language?: string,
 *   viewport?: import('@cngeo/spec').BBox,
 *   geometry?: GeometryResolverOptions,
 *   addresses?: boolean|'auto'|Record<string, unknown>,
 *   groupCacheSize?: number,
 *   fuzzy?: boolean|{ minSimilarity?: number },
 *   ranking?: Record<string, unknown>,
 *   diversity?: Record<string, unknown>,
 *   loadStrategy?: 'auto'|'full'|'range',
 *   fullLoadMaxBytes?: number,
 *   minPrefixLength?: number,
 *   filterVertexCeiling?: number,
 *   displayVertexCeiling?: number,
 *   onVersionSkew?: 'ignore'|'warn'|'error',
 *   normalize?: (name: string) => string,
 *   fetch?: typeof globalThis.fetch,
 *   signal?: AbortSignal,
 * }} GeocoderOptions
 */

/**
 * Per-call search narrowing. A superseded search resolves to `[]` rather
 * than rejecting, so this is safe on every keystroke.
 * @typedef {{
 *   limit?: number,
 *   levels?: number[],
 *   countries?: string[],
 *   language?: string,
 *   viewport?: import('@cngeo/spec').BBox,
 *   diversity?: Record<string, unknown>,
 *   signal?: AbortSignal,
 * }} SearchOptions
 */

/**
 * Why this row is in the list, and where.
 *
 * `matchStage` is absent when the plain prefix search answered; otherwise
 * it names which retry did. `suggestion: true` means did-you-mean rather
 * than answer -- only the relaxed stage sets it, and what relaxation
 * reaches can be miles from what was typed.
 *
 * `viewportRank` is a NAME, not a number: `'inside'|'overlap'|'near'|
 * 'outside'`, from `computeViewportRank`. (`ranking.js`'s `VIEWPORT_RANK`
 * is the separate name-to-number map the sort uses; it is not this field.)
 * Comparing this numerically silently never matches.
 *
 * The rest are the sort's own inputs, recorded so a UI can explain an
 * order rather than guess at it. `compareRanked` reads `matchClass` and
 * `isAlt` directly, so both are load-bearing rather than decorative.
 * @typedef {{
 *   matchClass?: 'exact'|'prefix'|'word-prefix'|'substring'|'fuzzy',
 *   matchStage?: 'alias'|'interpolated'|'directional'|'suffix'|'relaxed',
 *   matchedPrefix?: string,
 *   similarity?: number,
 *   substring?: boolean,
 *   viewportRank?: 'inside'|'overlap'|'near'|'outside',
 *   suggestion?: boolean,
 *   isAlt?: boolean,
 *   level?: number,
 *   effLevel?: number,
 *   levelAdjusted?: number,
 *   nameLength?: number,
 *   areaKm2?: number,
 *   population?: number,
 *   class?: string,
 * }} SearchRank
 */

/**
 * A house number computed inside a published parcel range.
 *
 * This is arithmetic on a range row, not a surveyed location, which is why
 * it is an audit trail rather than a flag: `low`/`high` and `fraction` are
 * what let a UI say "between 2106 and 2110" instead of implying a rooftop.
 * @typedef {{
 *   number: number,
 *   low: number,
 *   high: number,
 *   fraction: number,
 *   step: number,
 *   interpolated: true,
 *   sourceFeatureId: string|null,
 *   sourceName: string,
 *   structured: boolean,
 *   lon: number,
 *   lat: number,
 * }} Interpolation
 */

/**
 * One candidate from `search()`.
 *
 * `score` is for display only -- the sort never reads it. `moreCount` is how
 * many same-named rows were collapsed into this one, to render as
 * "(+N more)". `postal` is the row's own optional `postal_code` column,
 * else whatever the catalog's `gazetteer:postal_pattern` finds in the
 * formatted name -- the column wins, as the extension recommends -- and
 * stays null when there is neither. `classLabel` comes from the catalog's
 * declared `gazetteer:labels`, falling back to the raw `class` string
 * (see `resolveLabel`); neither is ever guessed.
 * `population` and `class` are the raw index columns, exposed so a UI can
 * use them directly (a population badge); both are absent on an index
 * without the column, and `0` is a real population on Who's On First
 * rather than "unknown". `primaryName` is set only on a match against an
 * alt-name row whose primary was cheaply resolvable.
 * @typedef {{
 *   featureId: string,
 *   name: string,
 *   primaryName?: string,
 *   nameNorm?: string,
 *   level: number,
 *   country: string|null,
 *   countryName?: string|null,
 *   parentName?: string|null,
 *   areaKm2?: number|null,
 *   moreCount?: number,
 *   bbox: import('@cngeo/spec').BBox,
 *   source?: string,
 *   score?: number,
 *   rank?: SearchRank,
 *   population?: number,
 *   class?: string,
 *   classLabel?: string|null,
 *   postal?: string|null,
 *   interpolated?: Interpolation,
 *   geometryRef?: { file: string, rowGroup: number, row: number },
 * }} SearchResult
 */

/**
 * What the loaded index turned out to be.
 *
 * `strategy` is `'range'` for an index too big to hold in memory, which is
 * what disables `searchSync()` and the fuzzy fallback's full scan.
 *
 * `prominent` is present only when the manifest declared a prominent
 * index, win or lose -- its `ready` flag is what tells "two-wave search is
 * active" apart from "declared, but its own load failed", without reading
 * internals.
 * @typedef {{
 *   url: string,
 *   rows: number,
 *   levels: number[],
 *   strategy: 'full'|'range',
 *   bytes?: number,
 *   loadMs: number,
 *   source?: string,
 *   indexVersion?: string,
 *   catalogVersion?: string,
 *   attribution: import('@cngeo/spec').AreaAttribution[],
 *   prominent?: { rows?: number, bytes?: number, ready: boolean },
 * }} IndexInfo
 */

/**
 * The events a `Geocoder` emits, as a name-to-payload map.
 *
 * The `area:*` three are the background full-resolution upgrade:
 * `upgrading` fires right after `select`, then exactly one of `upgraded`
 * or `upgrade-cancelled`. Every one of them carries the `result` and the
 * `area` it concerns, so a listener never has to correlate against what it
 * last saw.
 *
 * Two shapes are easy to get wrong from the prose. `area:upgrading`'s
 * cheap `{ bytes, vertices }` size guess is NESTED under `estimate` (and
 * is `{}` when the manifest declares neither), not spread onto the
 * payload. And `index:upgraded` is the range-to-full index swap, which
 * reports only how it went -- it is not a second `IndexInfo`; read
 * `geocoder.info` for that.
 *
 * `results` carries `wave`, which is the two-wave search signal: a
 * `'prominent'` answer is the eager subset and a `'final'` one is the
 * whole index, so a UI can show the first without implying it is all
 * there is.
 * @typedef {{
 *   load: IndexInfo,
 *   state: { state: string },
 *   results: { results: SearchResult[], query: string, elapsedMs: number, wave: 'prominent'|'final' },
 *   select: { area: import('@cngeo/spec').Area, result: SearchResult, elapsedMs: number },
 *   'area:upgrading': {
 *     result: SearchResult,
 *     area: import('@cngeo/spec').Area,
 *     estimate: { bytes?: number, vertices?: number },
 *   },
 *   'area:upgraded': { area: import('@cngeo/spec').Area, result: SearchResult, elapsedMs: number },
 *   'area:upgrade-cancelled': { area: import('@cngeo/spec').Area, result: SearchResult },
 *   'index:upgraded': { strategy: 'full'|'range', loadMs: number },
 *   warning: { code: string, message?: string, detail?: unknown, reason?: string, url?: string },
 *   error: import('@cngeo/spec').CngError,
 * }} GeocoderEvents
 */

/**
 * The manifest contract's column list (AGENTS.md "The manifest contract" /
 * design doc §6.2): required columns `name, name_norm, level, country,
 * feature_id, source, bbox`, plus the columns a client reads when present
 * but never requires -- `parent_name, parent_id, country_name, area_km2,
 * geometry_ref, name_lang, alt_of, class, population, addr_low, addr_high,
 * addr_parity` (the last three only for a catalog that declares address
 * ranges, Recipe 1b).
 *
 * This is the one runtime value this file exports; everything else above
 * is a JSDoc typedef only (see the file header). It is also the projection
 * `index-loader.js`'s range-mode group reads ask `parquetReadObjects` for
 * -- intersected against the file's own top-level schema columns, so a
 * publisher's extras (Overture's `geometry` point column, anything else
 * not on this list) are never decoded -- with `feature_id` requested under
 * whatever name the manifest's `index.feature_id_column` actually renamed
 * it to, and a catalog's declared `gazetteer:range_encoding.columns`
 * renames unioned in on top. Copy this list verbatim when touching it: the
 * e15 ranking corpora depend on `class`/`population` for ranking and on
 * `addr_low`/`addr_high`/`addr_parity` for St. Louis interpolation, and a
 * dropped column breaks either silently. `postal_code` (gazetteer
 * extension v1.1.0) is read straight off the decoded row in geocoder.js's
 * result projection; dropping it here silently hands `postal` back to the
 * catalog's `gazetteer:postal_pattern`, which the range-mode test in
 * postal-code.test.js exists to catch.
 * @type {readonly string[]}
 */
export const CONTRACT_COLUMNS = Object.freeze([
  'name',
  'name_norm',
  'level',
  'country',
  'feature_id',
  'source',
  'bbox',
  'parent_name',
  'parent_id',
  'country_name',
  'area_km2',
  'geometry_ref',
  'name_lang',
  'alt_of',
  'class',
  'population',
  'addr_low',
  'addr_high',
  'addr_parity',
  'postal_code',
]);
