// @cngeo/geocoder-core -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value. See `@cngeo/spec`'s `types.js` for why this
// file exists; the shapes here are read off `Geocoder`, `ranking.js` and
// `address.js`.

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
 * @typedef {{
 *   indexUrl?: string|string[],
 *   limit?: number,
 *   levels?: number[],
 *   countries?: string[],
 *   language?: string,
 *   viewport?: import('@cngeo/spec').BBox,
 *   geometry?: GeometryResolverOptions,
 *   addresses?: boolean|'auto'|Record<string, unknown>,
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
 * @typedef {{
 *   matchClass?: 'prefix'|'fuzzy'|string,
 *   matchStage?: 'alias'|'interpolated'|'directional'|'suffix'|'relaxed',
 *   matchedPrefix?: string,
 *   similarity?: number,
 *   viewportRank?: number,
 *   suggestion?: boolean,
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
 *   sourceFeatureId: string,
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
 * "(+N more)". `postal` and `classLabel` stay null unless the catalog
 * declares the fields that give them meaning; neither is ever guessed.
 * @typedef {{
 *   featureId: string,
 *   name: string,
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
 * @typedef {{
 *   rows: number,
 *   levels: number[],
 *   strategy: 'full'|'range',
 *   source?: string,
 *   catalogVersion?: string,
 *   attribution?: import('@cngeo/spec').AreaAttribution[],
 * }} IndexInfo
 */

/**
 * The events a `Geocoder` emits, as a name-to-payload map.
 *
 * The `area:*` four are the background full-resolution upgrade: `upgrading`
 * fires right after `select` with a cheap size estimate, then exactly one
 * of `upgraded` or `upgrade-cancelled`.
 * @typedef {{
 *   load: IndexInfo,
 *   state: { state: string },
 *   results: { results: SearchResult[], query: string },
 *   select: { area: import('@cngeo/spec').Area, result: SearchResult },
 *   'area:upgrading': { bytes?: number, vertices?: number },
 *   'area:upgraded': { area: import('@cngeo/spec').Area },
 *   'area:upgrade-cancelled': { reason?: string },
 *   'index:upgraded': IndexInfo,
 *   warning: { code: string, message?: string, context?: unknown },
 *   error: import('@cngeo/spec').CngError,
 * }} GeocoderEvents
 */

export {};
