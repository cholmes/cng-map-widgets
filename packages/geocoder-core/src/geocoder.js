// @cngeo/geocoder-core -- the Geocoder class (design doc §3.2, §6).

import {
  CngError,
  normalizeName,
  buildArea,
  simplifyToVertexCeilingAsync,
  MAX_SYNC_SIMPLIFY_VERTICES,
  computeBBoxes,
  vertexCount as countVertices,
} from '@cngeo/spec';
import { Emitter } from './events.js';
import {
  loadManifest,
  resolveManifestUrl,
  loadFullIndex,
  openRangeIndex,
  searchRangeIndex,
  readRangeGroup,
  findCandidateGroups,
  selectCandidateGroups,
  footerLevelBounds,
  prefixRange,
  DEFAULT_RANGE_GROUP_CONCURRENCY,
  DEFAULT_RANGE_MAX_CANDIDATE_GROUPS,
  DEFAULT_GROUP_CACHE_SIZE,
} from './index-loader.js';
import {
  resolveAliasTable,
  resolveRangeEncoding,
  resolvePostalPattern,
  resolveLabel,
  expandAddressVariants,
  directionalVariants,
  relaxTrailingTokens,
  splitTrailingSuffix,
  streetSuffixSet,
  continuesWithSuffix,
  parseAddressQuery,
  looksLikeAddress,
  rangeFraction,
  interpolateInBbox,
  interpolatedName,
  extractPostal,
} from './address.js';
import { findRangeMatches, addressQueryVariants, DEFAULT_ADDRESS_MAX_GROUPS } from './address-search.js';
import { rankRow, rankFuzzyRow, compareRanked, compareFuzzyRanked, scoreOf, applyDiversity, DEFAULT_EXACT_LEVEL_PROMOTION, DEFAULT_ALT_LEVEL_DEMOTION, DEFAULT_DIVERSITY } from './ranking.js';
import { fuzzyScan, fuzzyScanAsync, resolveFuzzyOptions, VOCABULARY_MAX_CANDIDATES } from './fuzzy.js';
import { resolveGeometry, openBoundaryFile } from './geometry-resolver.js';
import { GenerationGuard } from './generation-guard.js';

/**
 * Schedule `fn` for idle/background execution (task 2's footer prefetch):
 * `requestIdleCallback` in a browser, `setTimeout(fn, 0)` everywhere else
 * (Node test environment, a browser old enough to lack it). Not meant to
 * be precise -- it only needs to run *after* whatever the main thread is
 * doing right now, specifically after `load()`'s own caller has gotten
 * its result and moved on to rendering a dropdown.
 * @param {() => void} fn
 */
function scheduleIdle(fn) {
  if (typeof globalThis.requestIdleCallback === 'function') {
    globalThis.requestIdleCallback(fn, { timeout: 2000 });
  } else {
    setTimeout(fn, 0);
  }
}

/**
 * Two-wave search (task 3): true when `next` contains at least one row
 * `previous` didn't have, by `featureId`. This is the literal "replacing
 * the first only if it adds rows" rule from the second wave's semantics --
 * a final wave that re-ranks the exact same rows (the common case once
 * the prominent index already held every match) never triggers a second
 * `'results'` emission.
 * @param {readonly { featureId: string }[]} previous
 * @param {readonly { featureId: string }[]} next
 * @returns {boolean}
 */
function resultsAddRows(previous, next) {
  const previousIds = new Set(previous.map((r) => r.featureId));
  return next.some((r) => !previousIds.has(r.featureId));
}

/**
 * The exact-size footer read (task 1/manifest contract addition): which of
 * a manifest file-entry's two declared sizes to pass as hyparquet's
 * `initialFetchSize`. **`footer_metadata_bytes` -- the thrift footer
 * alone -- not `footer_bytes`.** `footer_bytes` is the whole trailing
 * span (footer + page index); hyparquet has no sub-chunk read and never
 * reads the page-index bodies at all, so `footer_metadata_bytes` is
 * strictly the smaller, sufficient, correct number for it -- fetching
 * `footer_bytes` worth would just over-fetch page-index bytes nothing in
 * this codebase reads. Falls back to `footer_bytes` on an older manifest
 * that declares only that (pre-dating this distinction), then to
 * `undefined` (the pre-existing default) when neither is declared.
 * @param {{ footer_metadata_bytes?: number, footer_bytes?: number } | undefined} entry
 * @returns {number | undefined}
 */
function initialFetchSizeOf(entry) {
  return entry?.footer_metadata_bytes ?? entry?.footer_bytes;
}

/**
 * Coerce a decoded index-column value to a plain, finite `number`, or
 * `undefined` when it is absent or not a number at all.
 *
 * **This is a load-bearing boundary, not a tidiness nicety.** hyparquet
 * decodes parquet `INT64` as `BigInt`, and a published index is free to
 * type an integer column either way: the live Who's On First index types
 * `population` as `INT64` (so every row arrives as e.g. `2648452n`) while
 * the Overture index types it as a plain integer. A naive `typeof v ===
 * 'number'` test -- what this code did before -- therefore reads the WOF
 * index's `population` column as *absent on every single row*, silently
 * turning `compareRanked`'s whole prominence tiebreak into a no-op on the
 * one shipped index that actually populates it. The same `INT64`-decodes-
 * as-`BigInt` trap is already documented one layer down, on
 * `geometry-resolver.js`'s `toSafeInt`, for `geometry_ref.row`.
 *
 * `BigInt`s beyond `Number.MAX_SAFE_INTEGER` are dropped rather than
 * silently rounded: an imprecise population is worse than a missing one,
 * and no real population or row index is anywhere near 2^53.
 * @param {unknown} value
 * @returns {number|undefined}
 */
function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'bigint') {
    const abs = value < 0n ? -value : value;
    return abs <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
  }
  return undefined;
}

/**
 * Project a decoded `geometry_ref` struct onto the camelCase shape
 * `select()` consumes, **JSON-safe by construction**.
 *
 * `geometry_ref.row` is parquet `INT64` on every index that carries the
 * column, so it decodes as a `BigInt` -- and a `BigInt` anywhere in an
 * object graph makes `JSON.stringify()` *throw* (`TypeError: Do not know
 * how to serialize a BigInt`), not degrade. A `SearchResult` is exactly
 * the kind of value a caller persists to `sessionStorage`, posts to an
 * analytics endpoint, or logs -- so a search result that cannot be
 * serialized is a trap, and it was a documented known issue in the root
 * README before this fix.
 *
 * Both fields convert to plain `number`s whenever they are safely
 * representable, which is every real index (`row` counts rows in a file;
 * `row_group` counts row groups). For the pathological case that is not,
 * the `BigInt` is kept -- precision here decides which row `select()`
 * reads, so rounding it would be worse than useless -- and a
 * non-enumerable `toJSON` keeps `JSON.stringify` working anyway by
 * emitting the decimal string. Non-enumerable specifically so that
 * `deepEqual`/spread/`Object.keys` see exactly the three documented
 * fields and nothing else.
 * @param {{ file?: string, row_group?: number|bigint, row?: number|bigint }|null|undefined} raw
 */
function projectGeometryRef(raw) {
  if (!raw) return undefined;
  const rowGroup = toFiniteNumber(raw.row_group) ?? raw.row_group;
  const row = toFiniteNumber(raw.row) ?? raw.row;
  const ref = { file: raw.file, rowGroup, row };
  if (typeof rowGroup === 'bigint' || typeof row === 'bigint') {
    Object.defineProperty(ref, 'toJSON', {
      enumerable: false,
      value: () => ({ file: raw.file, rowGroup: String(rowGroup), row: String(row) }),
    });
  }
  return ref;
}

/** @typedef {import('@cngeo/spec').BBox} BBox */
/** @typedef {import('@cngeo/spec').AreaAttribution} AreaAttribution */

/**
 * The default index manifest: the **published** geoBoundaries CGAZ names
 * index (design call #10, "Default index URL: the published
 * portolan-mirrors/geoboundaries URLs; `indexUrl` overridable").
 *
 * This was `'./data/index.json'` -- a *relative development* path that
 * only ever resolved inside this repo's own demo directory, and which
 * `.gitignore`'s `data/` rule excludes even there. The practical effect
 * was that a consumer who constructed `new Geocoder()` with no `indexUrl`
 * (or with one of the shapes that silently fall back to this constant, see
 * the constructor) got a 404 against their own site root rather than a
 * working geocoder. An absolute, published, CC-BY-4.0 default is the one
 * that makes the zero-build quickstart true.
 *
 * geoBoundaries, not Overture, deliberately: CC-BY-4.0 carries no
 * share-alike obligation, so a default nobody chose cannot quietly impose
 * ODbL terms on a consumer (design call #11). `indexUrl` overrides it, and
 * an explicit override is unaffected by this change.
 */
export const DEFAULT_INDEX_URL = 'https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json';
export const VERSION = '0.6.0';

/**
 * Resolve the constructor's `indexUrl` option to the one manifest URL this
 * `Geocoder` will load.
 *
 * The design doc types `indexUrl` as `string | readonly string[]`, where an
 * array means "several sources searched together". **Multi-source search
 * is not implemented** (and the doc's own design call #6 puts merging and
 * dedupe across sources out of scope), so it is marked planned in §3.2
 * rather than pretending to work. What it did before was worse than either:
 * any non-string -- an array included -- fell through to
 * `DEFAULT_INDEX_URL` *silently*, so a caller asking for two specific
 * gazetteers got a third one they never named, with no error and no
 * warning. A single-element array is accepted, because there is nothing
 * ambiguous about it; two or more refuse by name.
 * @param {unknown} indexUrl
 * @returns {string}
 */
function resolveIndexUrl(indexUrl) {
  if (typeof indexUrl === 'string') return indexUrl;
  if (indexUrl === undefined || indexUrl === null) return DEFAULT_INDEX_URL;
  if (Array.isArray(indexUrl)) {
    const urls = indexUrl.filter((u) => typeof u === 'string');
    if (urls.length === 1) return urls[0];
    throw new CngError(
      `Multi-source search is not implemented: \`indexUrl\` was given ${urls.length} URLs. Construct one Geocoder per index instead.`,
      'INDEX_MULTI_SOURCE_UNSUPPORTED',
      { context: { indexUrl } },
    );
  }
  throw new CngError(
    `\`indexUrl\` must be a string (the manifest URL); got ${typeof indexUrl}.`,
    'INDEX_MULTI_SOURCE_UNSUPPORTED',
    { context: { indexUrl } },
  );
}

/**
 * Attribution normalization (follow-up task 3): every manifest shipped so
 * far declares each attribution entry's share-alike flag as `share_alike`
 * (snake_case, matching the rest of the manifest's field naming), but the
 * design doc's documented `AreaAttribution` shape (§1.2) names it
 * `shareAlike` (camelCase, matching every other field on the type). Both
 * adapters already defend against either spelling at the point they read
 * it (`a.shareAlike ?? a.share_alike`) -- this is what makes that defense
 * unnecessary going forward: normalize once, here, on ingestion, so
 * `Geocoder#attribution`/`IndexInfo.attribution`/every `Area.provenance.
 * attribution` built from it actually carries the documented camelCase
 * field. The raw entry (including its original `share_alike` key, and
 * anything else a manifest attached) is kept alongside it via a shallow
 * spread -- cheap, and it costs nothing to let an adapter that still reads
 * the raw key keep working.
 * @param {readonly Record<string, unknown>[]} rawAttribution
 * @returns {AreaAttribution[]}
 */
function normalizeAttribution(rawAttribution) {
  return rawAttribution.map((entry) => ({
    ...entry,
    shareAlike: Boolean(entry.shareAlike ?? entry.share_alike ?? false),
  }));
}

// Range-mode progressive search (follow-up task 4, "range-mode query
// latency"): how many of this query's candidate row groups
// `_searchRangeRowsFirstWave` waits for before resolving `search()`'s own
// promise, vs. finishing the rest in the background as a completion wave
// (`_scheduleRangeCompletionWave`). Matches `searchRangeIndex`'s own
// `concurrency`/`maxGroups` defaults exactly -- the point of the first
// wave being "the first `concurrency`-sized batch" is that bounded
// concurrency already makes that batch land in roughly one group's worth
// of latency, not `concurrency` times that.
const RANGE_GROUP_CONCURRENCY = DEFAULT_RANGE_GROUP_CONCURRENCY;
const RANGE_MAX_CANDIDATE_GROUPS = DEFAULT_RANGE_MAX_CANDIDATE_GROUPS;

const DEFAULT_RANKING = {
  viewportBoost: 1,
  nearFactor: 2,
  matchClasses: ['exact', 'prefix', 'word-prefix'],
  exactLevelPromotion: DEFAULT_EXACT_LEVEL_PROMOTION,
  altLevelDemotion: DEFAULT_ALT_LEVEL_DEMOTION,
};

function defaultNormalize(s) {
  return normalizeName(s);
}

/**
 * How many row groups one address retry may read, and how many variants
 * each rung of the ladder may try. Caps, not targets -- see
 * `_addressLadder` for the measured per-query cost.
 */
const DEFAULT_ADDRESS_OPTIONS = Object.freeze({
  maxGroups: DEFAULT_ADDRESS_MAX_GROUPS,
  maxVariants: 6,
  maxDirectionals: 8,
  relaxMinTokens: 2,
  interpolate: true,
  directional: true,
  suffix: true,
  relax: true,
  suggest: true,
});

/**
 * Normalize `GeocoderOptions.addresses`.
 *
 * `'auto'` (the default) means **on when the catalog says addresses are
 * there** -- that is, when it declares `gazetteer:range_encoding`. That
 * declaration is the honest trigger: it is the publisher stating that its
 * rows encode address ranges, which is exactly the fact a client cannot
 * discover without reading data. A gazetteer of countries and provinces
 * (geoBoundaries, Overture divisions, Who's On First) declares none, pays
 * nothing, and behaves exactly as it did before this existed.
 *
 * `true` forces it on for a catalog that declares nothing -- which is
 * what the gazetteers published today need, since the extension fields
 * are a proposal and nobody has republished against them yet. `false`
 * forces it off.
 * @param {boolean|'auto'|Record<string, unknown>|undefined} raw
 */
function resolveAddressOptions(raw) {
  if (raw === false) return { mode: 'off', ...DEFAULT_ADDRESS_OPTIONS };
  if (raw === true) return { mode: 'on', ...DEFAULT_ADDRESS_OPTIONS };
  if (raw === undefined || raw === 'auto') return { mode: 'auto', ...DEFAULT_ADDRESS_OPTIONS };
  if (typeof raw === 'object') {
    const mode = raw.enabled === false ? 'off' : raw.enabled === true ? 'on' : 'auto';
    return { ...DEFAULT_ADDRESS_OPTIONS, ...raw, mode };
  }
  return { mode: 'auto', ...DEFAULT_ADDRESS_OPTIONS };
}

/**
 * Pure decision logic behind `select()`'s resolution handling (design doc
 * §3.2's `GeometryResolverOptions.resolution`, task "If the manifest has
 * no display file for a level, fall back gracefully to 'full' path").
 * Extracted so it's unit-testable without any network/hyparquet
 * dependency.
 * @param {'display'|'full'|'both'|undefined} requested
 * @param {boolean} hasDisplay whether the manifest declares a `display` boundary file for this level.
 * @returns {'display'|'full'|'both'}
 */
export function resolveResolutionMode(requested, hasDisplay) {
  const resolution = requested ?? 'display';
  if ((resolution === 'display' || resolution === 'both') && !hasDisplay) {
    return 'full'; // nothing fast to show first: fall back to the one file that exists
  }
  return resolution;
}

/**
 * ~Bytes of WKB per vertex, used only to turn a cheap byte estimate into a
 * cheap vertex estimate below. Not a measurement of any specific geometry
 * -- it is the same back-of-envelope ratio the design doc's §1.3 limits
 * table already states ("a 10k-vertex ring is ~160 KB of WKB"), reused
 * here rather than invented fresh.
 */
const BYTES_PER_VERTEX_ESTIMATE = 16;

/**
 * Cheap, best-effort estimate for the `'area:upgrading'` event (design doc
 * §1.3/§3.2 amendment, "upgradeDisplay"): **this is the full-resolution
 * boundary *file*'s declared total size divided by its declared row
 * count** -- the average bytes of *one feature in that file*, not this
 * particular feature's own size, which is unknowable without actually
 * fetching it (fetching it in the background is the whole point of the
 * upgrade). `vertices` is derived from that same average byte figure via
 * `BYTES_PER_VERTEX_ESTIMATE`, so it inherits the same "average across the
 * file" caveat. Both come from fields the manifest already declares
 * (`boundaries[].full.size`/`.row_count`, written by every manifest this
 * repo builds) -- no network request, no row-group read, nothing beyond
 * arithmetic on `this._manifest`, which `select()` already has in hand.
 *
 * Neither field is fabricated when the manifest doesn't declare both
 * inputs: an older manifest, or one that genuinely doesn't know its own
 * row count, yields `{}` -- a UI showing the notice falls back to a
 * generic "loading full detail…" with no number, which is honest; a
 * guessed number would not be.
 * @param {{ full?: { size?: number, row_count?: number } }} [entry]
 * @returns {{ bytes?: number, vertices?: number }}
 */
function estimateUpgradeOf(entry) {
  const size = entry?.full?.size;
  const rowCount = entry?.full?.row_count;
  if (typeof size !== 'number' || typeof rowCount !== 'number' || rowCount <= 0) return {};
  const bytes = Math.round(size / rowCount);
  const vertices = Math.round(bytes / BYTES_PER_VERTEX_ESTIMATE);
  return { bytes, vertices };
}

/** The one `spec` value a vocabulary sidecar may declare (task 15). */
export const VOCABULARY_SPEC = 'cng-gazvocab/1.0';

/**
 * Parse and vet a fetched `cng-gazvocab/1.0` document into the entry list
 * `_fuzzyViaVocabulary` scans. Throws on anything it will not use -- the
 * caller turns that into one `VOCABULARY_FAILED` warning.
 *
 * Three refusals, in the order they matter:
 *  - **a `spec` that is not `cng-gazvocab/1.0`.** Same rule as the
 *    manifest's own `INDEX_SCHEMA_MISMATCH`: a document of an unknown
 *    version is not read on a guess.
 *  - **a `source.byte_length` that disagrees with the index's declared
 *    size.** A vocabulary is a statement about one *build* of one
 *    parquet; a republished index invalidates the row-group spans in it.
 *    Checked only when both numbers are actually known, so an index
 *    without a declared `size` is not refused for the sidecar's sake.
 *    (The spans are not read by the client yet -- `_searchRowsPlain`
 *    derives its own candidate groups from the handle's plan -- but the
 *    TOKENS are equally a statement about that build, and a vocabulary
 *    whose provenance cannot be confirmed is exactly the thing this
 *    check exists to refuse.)
 *  - **tokens that are not `[string, number, number]`.** Dropped
 *    individually, not fatally: a partly-malformed vocabulary still
 *    corrects the tokens it got right. A document with no usable token at
 *    all is refused, because that is indistinguishable from the wrong
 *    file.
 *
 * Tokens are taken in the order published (the generator sorts them) and
 * not re-sorted: nothing here binary-searches them, the scan is linear.
 * @param {unknown} doc
 * @param {Record<string, unknown>|null} manifest
 * @returns {{ tokens: { name_norm: string, firstGroup: number, lastGroup: number }[], scope: unknown }}
 */
export function parseVocabulary(doc, manifest) {
  if (!doc || typeof doc !== 'object') throw new Error('not a JSON object');
  if (doc.spec !== VOCABULARY_SPEC) throw new Error(`unsupported spec "${doc.spec}" (expected "${VOCABULARY_SPEC}")`);
  const declaredBytes = toFiniteNumber(manifest?.index?.size);
  const sourceBytes = toFiniteNumber(doc.source?.byte_length);
  if (declaredBytes !== undefined && sourceBytes !== undefined && declaredBytes !== sourceBytes) {
    throw new Error(`describes a ${sourceBytes}-byte index; this catalog declares ${declaredBytes} bytes (republished?)`);
  }
  const raw = Array.isArray(doc.tokens) ? doc.tokens : [];
  const tokens = [];
  for (const entry of raw) {
    if (!Array.isArray(entry)) continue;
    const [token, firstGroup, lastGroup] = entry;
    if (typeof token !== 'string' || !token) continue;
    if (!Number.isFinite(firstGroup) || !Number.isFinite(lastGroup)) continue;
    tokens.push({ name_norm: token, firstGroup, lastGroup });
  }
  if (tokens.length === 0) throw new Error('declares no usable tokens');
  return { tokens, scope: doc.scope ?? null };
}

export class Geocoder {
  /** @param {import('./types.js').GeocoderOptions} [options] */
  constructor(options = {}) {
    this._options = options;
    this._emitter = new Emitter();
    this._fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this._normalize = options.normalize ?? defaultNormalize;
    this._rankingOptions = { ...DEFAULT_RANKING, ...options.ranking };
    this._loadStrategyOption = options.loadStrategy ?? 'auto';
    // Fuzzy fallback (design doc §3.2 amendment, 2026-11-13; adapted from
    // Development Seed's gazet -- see fuzzy.js). `null` when disabled via
    // `fuzzy: false`; defaults applied/overridden otherwise.
    this._fuzzy = resolveFuzzyOptions(options.fuzzy);
    // Candidate C (task 15): the `cng-gazvocab/1.0` vocabulary sidecar,
    // resolved from the manifest in `_doLoad` and fetched lazily on the
    // first fuzzy NEED -- see `_loadVocabulary`. `'absent'` covers both
    // "the catalog declares none" (every published one today) and "it
    // declared one and it did not load", which is why the failure path
    // lands here too rather than in a separate flag.
    this._vocabUrl = null;
    /** @type {'absent'|'unloaded'|'loading'|'ready'} */
    this._vocabState = 'absent';
    this._vocab = null;
    this._vocabPromise = null;
    // The Geocoder's OWN abort handle for the shared vocabulary fetch --
    // never a caller's (see `_loadVocabulary`). `close()` is the only
    // thing that aborts it.
    /** @type {AbortController | null} */
    this._vocabAbort = null;
    this._fullLoadMaxBytes = options.fullLoadMaxBytes ?? 5_242_880;
    this._onVersionSkew = options.onVersionSkew ?? 'error';

    // Address matching (0.5.1). All four of these are resolved in
    // `_doLoad` from whatever the catalog declared, so they are null
    // until then and a `search()` before `load()` cannot read a stale
    // one -- `search()` awaits `load()` first.
    this._addressOptions = resolveAddressOptions(options.addresses);
    this._addressesEnabled = false;
    this._aliasTable = null;
    this._rangeEncoding = null;
    this._postalPattern = null;
    this._labels = null;
    /** Size of the row-group LRU `_doLoad` asks `openRangeIndex` to attach
     *  to `this._range` (`handle.groupCache`, see index-loader.js's
     *  `createGroupCache`) -- shared by the address ladder's repeated
     *  probes into the same neighbourhood of the index (see
     *  `_readAddressRangeGroup`) AND plain search's overlapping
     *  keystroke-to-keystroke row groups (`searchRangeIndex`). One cache
     *  per handle, not two -- so this is NOT an address-only setting
     *  despite where it used to live. `GeocoderOptions.groupCacheSize` is
     *  the top-level field; `addresses.groupCacheSize` is kept working as
     *  an alias (the top-level field wins when both are given), since
     *  that's where published code and the README already point it.
     *  Falls back to `DEFAULT_GROUP_CACHE_SIZE`, not either consumer's
     *  own per-query cap -- see that constant's doc comment (index-loader.js)
     *  for why the two must differ. */
    this._groupCacheSize = options.groupCacheSize ?? options.addresses?.groupCacheSize ?? DEFAULT_GROUP_CACHE_SIZE;

    /** @type {'idle'|'loading'|'ready'|'error'} */
    this._state = 'idle';
    /** @type {import('./types.js').IndexInfo|null} */
    this._info = null;
    /** @type {readonly object[]} */
    this._attribution = [];

    this._manifest = null;
    this._manifestUrl = resolveIndexUrl(options.indexUrl);
    this._full = null; // { rows, nameNorms } -- the main index, once loaded
    this._range = null; // main index's range handle, once opened

    // Two-wave search (manifest contract addition `prominent_index`, task
    // 3): a small subset index, eagerly full-loaded alongside (not after)
    // the main index, so `search()` can answer from it immediately while
    // the main index is still fetching/opening behind it. `_mainReady`
    // flips true once `_full`/`_range` above is actually usable;
    // `_mainReadyPromise` lets `search()` schedule a second wave for a
    // query that only got to answer from `_prominentFull` for its first.
    // All stay at their no-op defaults when the manifest has no
    // `prominent_index` at all.
    this._hasProminent = false;
    this._prominentFull = null;
    this._mainReady = false;
    this._mainReadyPromise = null;

    // Task 9, "plan the range index from a declared cng-pqidx sidecar".
    // `_rangeReopen` remembers everything `_doLoad` handed `openRangeIndex`,
    // so a stale sidecar can be re-planned from the footer without
    // re-reading the manifest; `_planningSource` is what `IndexInfo`
    // reports; `_planningStale` is the fire-once guard (the re-plan carries
    // no sidecar, so nothing can make it fire twice, but a second group read
    // racing the first must not start a second re-plan either);
    // `_replanPromise`/`_replanCount` are how a query in flight when the
    // staleness was found learns to retry itself, exactly once.
    this._rangeReopen = null;
    this._planningSource = undefined;
    this._planningStale = false;
    this._replanPromise = null;
    this._replanCount = 0;

    // Footer prefetch (manifest contract addition `footer_bytes`, task 2):
    // one open-file-handle cache per Geocoder instance, keyed by resolved
    // boundary URL, shared between the background prefetch below and every
    // `select()`'s own `resolveGeometry` call -- this is also the fix for
    // "verify handles are already reused across selects": before this,
    // every `select()` re-opened and re-fetched the footer of its boundary
    // file from scratch, even a second `select()` against the exact same
    // file.
    this._boundaryHandleCache = new Map();
    this._footerPrefetchStarted = false;

    this._loadPromise = null;
    this._searchGeneration = 0;

    // Range-mode progressive search (follow-up task 4): set by
    // `_searchRangeRowsFirstWave` for the duration of one `search()` call
    // only, when that call's first wave didn't cover every (capped)
    // candidate row group -- `search()` reads and clears it immediately
    // after `_runSearch` returns, before anything else can run (no
    // `await` in between), so it is never read stale across calls despite
    // living on `this`.
    this._rangeCompletionPromise = null;

    // Progressive select() (design doc §1/§3.2, task "fetch/attach the
    // full-res geometry in the background"): a background upgrade whose
    // generation no longer matches `_selectGuard`'s current one was
    // superseded and silently drops its result; `_selectGuard` also
    // aborts the superseded upgrade's in-flight fetch/decode/simplify
    // rather than just letting it run to a discarded result. See
    // generation-guard.js.
    this._selectGuard = new GenerationGuard();

    // `upgradeDisplay` (design doc §1.3/§3.2 amendment, "the demo fetches
    // higher-resolution vectors in the background and lets the user
    // cancel"): the generation + controller of the *currently pending*
    // `resolution: 'both'` background upgrade, so `cancelUpgrade()` has
    // something to act on from outside `select()`'s own closure. Scoped
    // deliberately to the full-resolution upgrade only (`_runUpgrade`),
    // not the filter-only vertex-ceiling-degrade upgrade
    // (`_runFilterOnlyUpgrade`): that one never touches the visible
    // outline, so there is nothing a user-facing "loading…/cancel" notice
    // would be describing. Cleared at the top of every `select()` (a new
    // selection always supersedes whatever this described) and again once
    // the upgrade it describes settles, in whichever way that happens.
    this._pendingUpgrade = null;
    // Set by `cancelUpgrade()` to the generation it aborted, so the
    // aborted upgrade's own `.catch` can tell "the user explicitly
    // cancelled this" apart from "a new select() superseded it" (which
    // also aborts the controller, via `GenerationGuard.next()`, but must
    // stay silent exactly as it always has -- see that `.catch` below).
    this._cancelledGeneration = null;

    // Test-only dependency-injection seam (never documented as public
    // API, never set by production callers): `Geocoder#load()`/`select()`
    // can only run end-to-end against a real network and a
    // browser-capable dynamic `import()` of an `https:` URL (hyparquet is
    // loaded from a pinned CDN URL, design doc §4.2), which `node --test`
    // cannot do. `options.__deps` lets the test suite substitute fakes
    // for exactly those calls so the surrounding control flow --
    // resolution selection, event ordering, cancellation -- can be
    // exercised for real.
    this._deps = {
      loadManifest,
      loadFullIndex,
      openRangeIndex,
      resolveGeometry,
      openBoundaryFile,
      simplifyToVertexCeilingAsync,
      ...options.__deps,
    };
  }

  get state() {
    return this._state;
  }
  get info() {
    return this._info;
  }
  get attribution() {
    return this._attribution;
  }

  _setState(state) {
    this._state = state;
    this._emitter.emit('state', { state });
  }

  /** @param {AbortSignal} [signal] */
  load(signal) {
    if (this._loadPromise) return this._loadPromise;
    this._loadPromise = this._doLoad(signal).catch((err) => {
      this._setState('error');
      this._emitter.emit('error', err);
      this._loadPromise = null; // allow retry
      throw err;
    });
    return this._loadPromise;
  }

  async _doLoad(signal) {
    this._setState('loading');
    const t0 = performance.now();
    const manifest = await this._deps.loadManifest(this._manifestUrl, this._fetch);
    this._manifest = manifest;
    signal?.throwIfAborted();
    await this._resolveAddressMetadata(manifest, signal);
    signal?.throwIfAborted();
    // Candidate C (task 15): record the vocabulary sidecar's URL, fetch
    // nothing. Resolved against the manifest's own URL here -- unlike
    // `index.planning_index.url`, which `_doLoad` hands to
    // `openRangeIndex` verbatim and which therefore only works absolute
    // (a real gap, recorded in experiments/e15-gazetteer-sidecars/build.mjs's
    // header). The STAC path has already resolved it; doing it again is a
    // no-op there (`resolveManifestUrl` returns an absolute URL
    // unchanged) and is what makes a relative `vocabulary.url` on a
    // legacy `cnmw-index/1.0` manifest work at all.
    this._vocabUrl = typeof manifest.vocabulary?.url === 'string' && manifest.vocabulary.url
      ? resolveManifestUrl(this._manifestUrl, manifest.vocabulary.url)
      : null;
    this._vocabState = this._vocabUrl ? 'unloaded' : 'absent';

    const declaredBytes = manifest.index?.size ?? 0;
    let strategy = this._loadStrategyOption;
    if (strategy === 'auto') strategy = declaredBytes <= this._fullLoadMaxBytes ? 'full' : 'range';

    const parquetUrl = resolveManifestUrl(this._manifestUrl, manifest.index.url);
    // Not every published index literally has a column named `feature_id`
    // (geoboundaries-catalog's names index calls it `shape_id`) or a
    // `source` column at all (single-source catalogs have no reason to
    // repeat their one source on every row) -- see index-loader.js's
    // `projectRow`/`assertSchema`.
    const indexProjection = {
      featureIdColumn: manifest.index?.feature_id_column ?? 'feature_id',
      defaultSource: manifest.source,
    };

    // Manifest contract addition `footer_bytes`/`footer_metadata_bytes`
    // (task 1): the range path's one footer fetch becomes exactly-sized
    // instead of hyparquet's speculative 512 KB default when the manifest
    // declares it -- `footer_metadata_bytes` preferred over `footer_bytes`,
    // see `initialFetchSizeOf`. Absent on an older manifest -> `undefined`
    // -> `openRangeIndex`'s own default (unchanged).
    const footerBytes = initialFetchSizeOf(manifest.index);
    // Task 3 ("retire the HEAD"): the manifest already declares the
    // index's own byte length (`index.size`, used just above to pick
    // full-vs-range); hand it to `openRangeIndex` too, so hyparquet's
    // `asyncBufferFromUrl` skips the HEAD request it would otherwise issue
    // just to learn what this manifest field already answers.
    // `toFiniteNumber` makes a non-numeric or absent `size` come out
    // `undefined` -- `openRangeIndex`'s own default, today's behavior,
    // unchanged.
    const rangeOptions = {
          ...indexProjection,
          byteLength: toFiniteNumber(manifest.index?.size),
          // Follow-up "plain-search row-group cache": ONE cache per handle
          // (`handle.groupCache`), shared by the address ladder and plain
          // search alike -- see `_groupCacheSize`'s own comment.
          groupCacheSize: this._groupCacheSize,
          // Task 5, "projected group reads": `_resolveAddressMetadata`
          // (above, in `_doLoad`) already resolved `manifest.range_encoding`
          // onto `this._rangeEncoding` -- its `columns`, when a catalog
          // renamed `addr_low`/`addr_high`/`addr_parity` away from the
          // contract's own names, is what a range-mode group read must ask
          // for under those real names instead (`index-loader.js`'s
          // `rangeProjectionColumns`). Absent declaration -> `columns`
          // absent -> `[]` -> no-op, same projection as the contract alone.
          rangeEncodingColumns: Object.values(this._rangeEncoding?.columns ?? {}),
    };
    // Task 9, "plan the range index from a declared cng-pqidx sidecar": task
    // 8 recorded the declaration on the manifest (`index.planning_index`, a
    // `{ url, spec }` or nothing at all); this is the one place that acts on
    // it. Absent -> `sidecar: undefined` -> `openRangeIndex` reads the
    // footer, exactly as it always did. `onStale` is handed down so a read
    // that discovers the described file has been republished can be answered
    // by a footer re-plan rather than by garbage -- see
    // `_onPlanningIndexStale`. `_rangeReopen` is what that re-plan needs.
    const sidecar = manifest.index?.planning_index;
    this._rangeReopen = { url: parquetUrl, footerBytes, options: rangeOptions };
    const mainIndexRaw = strategy === 'full'
      ? this._deps.loadFullIndex(parquetUrl, this._fetch, indexProjection)
      : this._deps.openRangeIndex(parquetUrl, this._fetch, footerBytes, {
          ...rangeOptions,
          ...(sidecar?.url ? { sidecar, onStale: (detail) => this._onPlanningIndexStale(detail) } : {}),
        });

    const applyMainIndex = (handle) => {
      if (strategy === 'full') this._full = handle;
      else this._range = handle;
      this._mainReady = true;
      // Task 9: `openRangeIndex` reports a refused planning sidecar as a
      // warning ON THE HANDLE rather than by throwing -- a broken sidecar
      // costs a footer read, never a failed load. Surfaced here, once,
      // whichever branch below applied the handle, in exactly the shape
      // `PROMINENT_INDEX_FAILED` is surfaced in.
      for (const warning of handle?.warnings ?? []) this._emitter.emit('warning', warning);
      // And the refusal that happens EARLIER than the handle: task 8's
      // discovery records a binding it cannot vouch for as
      // `index.planning_index_ignored` (`{ url, reason }`), and until
      // review finding I2 nothing read it -- so a publisher who bound an
      // `index`-role asset by `cng:indexes` and mistyped `cng:index_spec`
      // got silence, with `planningSource: 'footer'` indistinguishable
      // from "declared no sidecar at all". Same code and shape as the
      // refusals `openRangeIndex` reports, because it is the same
      // outcome: a declared sidecar, not used, footer read instead.
      // `reason: 'spec'` for both discovery cases (an unrecognised
      // `cng:index_spec`, or none at all); the prose says which.
      const ignored = manifest.index?.planning_index_ignored;
      if (ignored?.url) {
        this._emitter.emit('warning', {
          code: 'PLANNING_INDEX_FAILED',
          reason: 'spec',
          message: `Planning index declaration ignored (${ignored.reason}); planning from the parquet footer instead.`,
          url: ignored.url,
          context: { planningIndexUrl: ignored.url, declaredReason: ignored.reason },
        });
      }
      this._planningSource = handle?.planningSource;
      // The prominent branch applies the main handle AFTER `_info` was
      // built and `load()` resolved, so patch the field rather than leave
      // it reporting the value it had before the handle existed.
      if (this._info) this._info = { ...this._info, planningSource: this._planningSource };
      return handle;
    };

    // Two-wave search (manifest contract addition `prominent_index`, task
    // 3). Absent manifest field -> `_hasProminent` stays false and every
    // line below this `if` is dead code for this load -- `search()`'s own
    // two-wave branch is gated on the same flag, so the feature is a
    // complete no-op end to end when the catalog hasn't shipped it yet.
    this._hasProminent = Boolean(manifest.prominent_index?.url);
    if (this._hasProminent) {
      const prominentUrl = resolveManifestUrl(this._manifestUrl, manifest.prominent_index.url);
      const prominentProjection = {
        featureIdColumn: manifest.prominent_index.feature_id_column ?? indexProjection.featureIdColumn,
        defaultSource: manifest.prominent_index.source ?? manifest.source,
      };
      // Eager full-load, started in parallel with (not after) the main
      // index above -- "full-load it eagerly on load()". A failure here
      // is reported as a warning, not a load()-aborting error: the main
      // index is still on its way, and this geocoder stays entirely
      // usable without the fast first wave.
      this._prominentFull = await this._deps
        .loadFullIndex(prominentUrl, this._fetch, prominentProjection)
        .catch((err) => {
          this._emitter.emit('warning', {
            code: 'PROMINENT_INDEX_FAILED',
            message: `Prominent index failed to load; search() will wait for the main index instead. ${err?.message ?? err}`,
            detail: err,
          });
          return null;
        });

      if (this._prominentFull) {
        // The main index keeps loading in the background; `load()`
        // resolves now (right after this method returns) without waiting
        // for it. `_mainReadyPromise` never rejects into an unhandled
        // rejection even though nobody may ever await it (a page that
        // never searches again after its first, prominent-only-answered
        // query): the `.catch` below both reports the failure once and
        // keeps the promise settled for any later `.then` (`search()`'s
        // second-wave branch) to see.
        //
        // This chain is the *only* consumer of `mainIndexRaw` in this
        // branch -- deliberately: `mainIndexRaw` is a single promise, and
        // attaching a second, separate `await mainIndexRaw` below (as an
        // earlier version of this code did, for the `!this._prominentFull`
        // case) would run `applyMainIndex` a second time and race this
        // `.then()`'s own 'index:upgraded' emission against whatever ran
        // after that second await -- a real, if currently silent,
        // idempotency violation. See the `else` branch just below for the
        // one `!this._prominentFull` case, kept as a fully separate
        // single-await path instead.
        this._mainReadyPromise = mainIndexRaw
          .then((handle) => {
            applyMainIndex(handle);
            this._emitter.emit('index:upgraded', { strategy, loadMs: handle.loadMs });
            return handle;
          })
          .catch((err) => {
            this._emitter.emit('error', err);
            return null;
          });
      } else {
        // No usable fast wave at all: behave exactly like the no-prominent
        // `else` branch at the bottom of this `if` -- so this geocoder is
        // still usable once `load()` resolves rather than leaving `state`
        // stuck on `'loading'`. `mainIndexRaw` is awaited exactly once,
        // here, so `applyMainIndex` runs exactly once -- and, since there
        // was never a fast wave to upgrade *from*, no 'index:upgraded'
        // either: that event means "a faster wave's answer just got
        // superseded by a better one", which cannot have happened when
        // there was no faster wave at all.
        const handle = await mainIndexRaw;
        applyMainIndex(handle);
        this._mainReadyPromise = Promise.resolve(handle);
      }
    } else {
      const handle = await mainIndexRaw;
      applyMainIndex(handle);
      this._mainReadyPromise = Promise.resolve(handle);
    }

    const loadMs = performance.now() - t0;
    this._attribution = normalizeAttribution(manifest.attribution ?? []);
    this._info = {
      url: this._manifestUrl,
      source: manifest.source,
      indexVersion: manifest.index_version,
      catalogVersion: manifest.catalog_version,
      rows: manifest.rows,
      levels: manifest.levels ?? [],
      bytes: declaredBytes,
      strategy,
      attribution: this._attribution,
      loadMs,
      // Task 9: `'sidecar'` when the plan came from a declared
      // `cng-pqidx/1.0` planning index, `'footer'` when it came from the
      // parquet's own footer (declared-and-refused included -- the
      // `PLANNING_INDEX_FAILED` warning is what tells those apart), and
      // `undefined` on the full-load path, which plans nothing.
      planningSource: this._planningSource,
      // Present only when the manifest declared a prominent index, win or
      // lose: `ready` is false in the (rare) case its own load failed, so
      // a caller/UI can tell "two-wave search is active" apart from
      // "declared but unavailable" without inspecting internals.
      prominent: this._hasProminent
        ? {
            // The shipped manifest field is `row_count` (matching every
            // other per-file entry's own field name, `boundaries[].full`/
            // `.display` included) -- `rows` is kept as a first try only
            // for a manifest that predates this field-name confirmation.
            rows: manifest.prominent_index.rows ?? manifest.prominent_index.row_count,
            bytes: manifest.prominent_index.size,
            ready: this._prominentFull !== null,
          }
        : undefined,
    };
    this._setState('ready');
    this._emitter.emit('load', this._info);

    // Footer prefetch (manifest contract addition `footer_bytes`, task 2):
    // scheduled once `load()` is about to resolve, regardless of which
    // branch above got us here, so the very first `select()` after this
    // finds its boundary file's footer already warmed in
    // `_boundaryHandleCache` instead of paying for it synchronously.
    this._scheduleFooterPrefetch();

    return this._info;
  }

  /**
   * A group read discovered that the file the planning sidecar describes has
   * been republished (`index-loader.js`'s `staleCheckedFetch`: the range
   * response's total byte length, or its `Last-Modified`, no longer matches
   * what the sidecar declared). The read itself has already failed, before
   * decoding anything -- that is the point of it -- so nothing wrong has
   * been returned to anyone. What is left is to stop planning from that
   * document and answer the query anyway.
   *
   * Re-opens the range index from the parquet's own FOOTER (no `sidecar`,
   * no `onStale`: this handle cannot go stale the same way, and a re-plan
   * that carried the sidecar again could loop), swaps it in, and emits
   * `PLANNING_INDEX_STALE`. Dropping `this._range` drops its row-group LRU
   * with it -- the cache has lived on the handle since the "plain-search
   * row-group cache" follow-up, precisely so that dropping one handle
   * cannot leave another's half-read groups behind.
   *
   * Fires at most once per load: several concurrent group reads can all see
   * the mismatch (`staleCheckedFetch` itself only calls this for the first
   * of them, and `_planningStale` guards the rest, including a read from a
   * different handle).
   * @param {Record<string, unknown>} detail
   */
  _onPlanningIndexStale(detail) {
    if (this._planningStale) return;
    this._planningStale = true;
    this._replanCount += 1;
    this._emitter.emit('warning', {
      code: 'PLANNING_INDEX_STALE',
      message: `The planning index at ${detail?.indexUrl} no longer describes ${detail?.url}; re-planning from the parquet footer.`,
      detail,
    });
    const reopen = this._rangeReopen;
    if (!reopen) {
      this._replanPromise = Promise.resolve(null);
      return;
    }
    // Review finding (Critical 1): the re-plan must NOT reuse
    // `reopen.options.byteLength`. That is the manifest's declared
    // `index.size`, and the staleness signal that fires in practice is
    // precisely "the file's byte length is not that" -- so re-planning with
    // it sends `asyncBufferFromUrl` looking for the footer at the old tail
    // offset, where hyparquet finds no `PAR1` and throws. The re-plan then
    // resolves `null`, the retry below returns `[]`, and `search()` reports
    // "no results" for a query that has an answer, permanently (this
    // handler is fire-once for the Geocoder's lifetime). The handler
    // already knows the truth: `detail.actualBytes`, the total the range
    // response itself reported. When the mismatch was a `Last-Modified`
    // one, or the host does not expose `Content-Range` at all, that is
    // absent -- and `undefined` is then the right answer too: hyparquet
    // HEADs for the size, which costs one request on a path that has
    // already failed once and is the only way to learn a length nothing
    // declared correctly.
    const actualBytes = typeof detail?.actualBytes === 'number' && Number.isFinite(detail.actualBytes)
      ? detail.actualBytes
      : undefined;
    this._replanPromise = this._deps
      .openRangeIndex(reopen.url, this._fetch, reopen.footerBytes, { ...reopen.options, byteLength: actualBytes })
      .then((handle) => {
        this._range = handle;
        this._planningSource = handle?.planningSource;
        if (this._info) this._info = { ...this._info, planningSource: this._planningSource };
        for (const warning of handle?.warnings ?? []) this._emitter.emit('warning', warning);
        return handle;
      })
      .catch((err) => {
        this._emitter.emit('error', err);
        return null;
      });
  }

  /**
   * `_searchRangeRowsFirstWave`, plus the one retry a stale planning sidecar
   * is allowed to cause.
   *
   * A sidecar-planned handle can only be discovered stale while a read is in
   * flight, which means mid-query: the read fails (`staleCheckedFetch`
   * throws rather than let anything decode at the wrong offsets) and
   * `_onPlanningIndexStale` starts a footer re-plan. This waits for that
   * re-plan and runs the query again, once, so the caller gets the answer
   * rather than the failure.
   *
   * Two things make a read this call's business to retry: `_replanCount`
   * moving during this very call (the query that was in flight when the
   * mismatch was found), or the failure itself being the staleness failure
   * (`context.reason: 'index-stale'`). The second is not redundant, and was
   * a review finding (Important 2): a query that STARTS after `onStale`
   * fired but before the re-plan's `.then` has swapped `this._range` reads
   * the old, still-stale handle, fails the same way, and sees an unmoved
   * count -- so, gated on the count alone, every keystroke landing in that
   * 300-800 ms window rejected, mid-recovery, for a condition already being
   * recovered from.
   *
   * Exactly once either way, and only for this cause: the re-planned handle
   * carries neither `sidecar` nor `onStale`, so it can raise neither the
   * count nor that reason a second time. A read that fails for any other
   * reason is rethrown untouched.
   * @param {string} queryNorm
   * @param {{ viewport?: import('@cngeo/spec').BBox }} [options]
   */
  async _searchRangeRowsWithStaleRetry(queryNorm, options = {}) {
    const before = this._replanCount;
    try {
      const rows = await this._searchRangeRowsFirstWave(queryNorm, options);
      if (this._replanCount === before) return rows;
    } catch (err) {
      if (this._replanCount === before && err?.context?.reason !== 'index-stale') throw err;
    }
    const handle = await this._replanPromise;
    if (!handle) return [];
    return this._searchRangeRowsFirstWave(queryNorm, options);
  }

  /**
   * Resolve everything address matching needs from the loaded manifest:
   * the folding table, the range encoding, the postal pattern and the
   * label table. Called once per `load()`, before anything can search.
   *
   * The only one that can cost a request is a `gazetteer:aliases` given as
   * an asset reference, and that request is best-effort: a folding table
   * that will not load degrades to the built-in one for its locale (or to
   * none at all, for a locale this package has no table for), reported as
   * a `warning` event. Addresses still resolve -- "4608 St Louis Ave" is
   * an exact prefix match with or without a table; what is lost is the
   * retry that would also have found "4608 Saint Louis Ave".
   * @param {Record<string, unknown>} manifest
   * @param {AbortSignal} [signal]
   */
  async _resolveAddressMetadata(manifest, signal) {
    let declaredAliases = manifest.aliases;
    if (declaredAliases && typeof declaredAliases === 'object' && typeof declaredAliases.href === 'string') {
      try {
        const res = await this._fetch(declaredAliases.href, { signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        declaredAliases = await res.json();
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        this._emitter.emit('warning', {
          code: 'ALIAS_TABLE_FAILED',
          message: `Gazetteer alias table failed to load; falling back to the built-in table. ${err?.message ?? err}`,
          detail: err,
        });
        declaredAliases = undefined;
      }
    }
    // A host may hand in its own table (`addresses: { aliases: … }`) and
    // it wins over the catalog's. That ordering is deliberate: the fields
    // this reads are a *proposal*, so no catalog declares them yet, and a
    // host that knows its own region's spellings ("mlk" is "Martin Luther
    // King" in St. Louis, and no built-in table can know that) needs a way
    // to say so today. Once a catalog declares its own, dropping the
    // override is the whole migration.
    this._aliasTable = resolveAliasTable(this._options.addresses?.aliases ?? declaredAliases, {
      locale: this._options.addresses?.locale,
    });
    this._rangeEncoding = resolveRangeEncoding(manifest.range_encoding);
    this._postalPattern = resolvePostalPattern(manifest.postal_pattern);
    this._labels = manifest.labels ?? null;
    this._addressesEnabled =
      this._addressOptions.mode === 'on' ||
      (this._addressOptions.mode === 'auto' && this._rangeEncoding.declared);
  }

  /**
   * The row-reading seam `findRangeMatches` probes through, in whichever
   * mode this index was loaded.
   * @returns {{ prefixRows?: (p: string) => object[], groupsFor?: (p: string) => number[], readGroup?: (i: number) => Promise<object[]> }|null}
   */
  _addressRowSource() {
    if (this._full) {
      return {
        prefixRows: (prefix) => {
          const [start, end] = prefixRange(this._full.nameNorms, prefix);
          return this._full.rows.slice(start, end);
        },
      };
    }
    if (this._range) {
      return {
        groupsFor: (prefix) => findCandidateGroups(this._range.groups, prefix),
        readGroup: (index) => this._readAddressRangeGroup(index),
      };
    }
    return null;
  }

  /**
   * One row group, decoded, through a small LRU.
   *
   * The ladder probes up to ~100 candidate `low` values whose row groups
   * overlap heavily -- consecutive numbers sort adjacently -- so without a
   * cache the same group is fetched several times per query, and the same
   * groups again on the next keystroke. With it, a widening stage usually
   * costs nothing: its extra candidates land in groups the first stage
   * already read.
   *
   * Follow-up "plain-search row-group cache": the LRU itself moved to
   * `index-loader.js`'s `createGroupCache`, attached by `openRangeIndex`
   * as `this._range.groupCache` -- the SAME cache `searchRangeIndex` now
   * consults for plain search's own overlapping keystrokes. This method
   * is now just `readRangeGroup`'s cache-consulting behavior, named for
   * where the ladder calls it from.
   * @param {number} index
   */
  _readAddressRangeGroup(index) {
    return readRangeGroup(this._range, index);
  }

  /**
   * Rows for one prefix, with no progressive/first-wave machinery.
   *
   * `_searchRows` is the query path and deliberately resolves early with
   * a partial answer, parking the rest on `_rangeCompletionPromise` for
   * `search()` to drain. A ladder rung is not a query -- it is one of
   * several probes whose combined answer is the query -- so it must not
   * touch that side channel, and it wants the complete row set rather
   * than a first wave of it.
   *
   * **Never answered from the prominent index** (task 14b), unlike
   * `_searchRows`, which falls back to it as the deliberate first wave of
   * two-wave search. A prominent index is a *non-address subset by
   * construction* -- the prominent places of a gazetteer, not its 786,159
   * address rows -- so a rung probing it finds nothing, or finds the one
   * accidental row the subset happens to carry, and either way the answer
   * is about which subset a publisher chose rather than about the query.
   * There is no second wave to correct a ladder answer with, either: the
   * ladder is what runs *because* the first wave found nothing, and its
   * output is what `search()` returns. `_runSearch` is where the real
   * index is waited for before any of this runs; this `return []` is the
   * backstop for the one case that wait cannot fix -- a main index that
   * failed to load at all -- where no answer is the honest answer.
   * (`_addressRowSource`, rung 2's seam, has always behaved this way:
   * `null` rather than a prominent-backed source.)
   * @param {string} prefixNorm
   * @returns {Promise<object[]>}
   */
  async _searchRowsPlain(prefixNorm) {
    if (!prefixNorm) return [];
    if (this._full) {
      const [start, end] = prefixRange(this._full.nameNorms, prefixNorm);
      return this._full.rows.slice(start, end);
    }
    if (this._range) {
      return searchRangeIndex(this._range, prefixNorm, {
        concurrency: RANGE_GROUP_CONCURRENCY,
        maxGroups: RANGE_MAX_CANDIDATE_GROUPS,
      });
    }
    return [];
  }

  /**
   * The address retry ladder: what to try when a plain prefix search did
   * not answer an address-shaped query.
   *
   * Five rungs, cheapest first, each stopping the ladder if it produces
   * anything, and each ranked **against the prefix it actually matched**
   * rather than against the raw query -- which matters: `classifyMatch`
   * would score the row "S Skinker Blvd" against the query
   * "skinker blvd" as `substring`, a class the default ranking does not
   * admit, and drop the one correct answer on the floor.
   *
   *  1. **Alias variants** (`expandAddressVariants`): the query folded
   *     toward abbreviations and unfolded toward spellings, plus any
   *     declared `equivalences`. Fixes "4608 Saint Louis Ave" against an
   *     index holding "4608 St Louis Ave", and "1040 Mexico Boulevard"
   *     against "1040 Mexico Blvd".
   *  2. **Range interpolation** (`findRangeMatches` + `interpolateInBbox`):
   *     the big one. A house number inside a published parcel range gets
   *     a synthesized result at its interpolated position along the run.
   *     Measured: 3% -> 92% on the harness's 300 mid-range queries.
   *  3. **Directional retry** (`directionalVariants`): a directional token
   *     the query omits or adds. Fixes "skinker blvd" -> "S Skinker Blvd",
   *     "100 broadway" -> "100 N Broadway".
   *  4. **Suffix retry** (`splitTrailingSuffix` + `continuesWithSuffix`):
   *     the same street under a different suffix. Fixes "olive blvd"
   *     against an index that calls it "Olive St" -- and, because it
   *     requires the stem to be followed by a *suffix token*, it does so
   *     without returning "Olivette", which is what dropping the suffix
   *     and prefix-matching the stem does.
   *  5. **Trailing-token relaxation** (`relaxTrailingTokens`): drop
   *     trailing tokens, longest stem first. Fixes "fox theatre st louis"
   *     and "63116 zip".
   *  6. **The suggestion**: if rungs 1-5 all came up empty but rung 5 saw
   *     *some* candidate below the bar, return the single best one tagged
   *     `rank.suggestion` rather than nothing, so a UI can offer a
   *     did-you-mean instead of a blank dropdown.
   *
   * Takes the *normalized* query only: every rung searches and ranks
   * against a normalized prefix, and the raw string the user typed has no
   * part to play once `_runSearch` has normalized it.
   * @param {string} queryNorm the normalized query
   * @param {import('./types.js').SearchOptions} options
   * @param {number} limit
   * @returns {Promise<import('./types.js').SearchResult[]>}
   */
  async _addressLadder(queryNorm, options, limit) {
    const table = this._aliasTable;
    const opts = this._addressOptions;
    const variants = expandAddressVariants(queryNorm, table, { maxVariants: opts.maxVariants });
    const parsed = parseAddressQuery(queryNorm);

    // Rung 1 -- alias variants. `variants[0]` is the query itself, which
    // the caller already searched.
    for (const variant of variants.slice(1)) {
      options.signal?.throwIfAborted();
      const rows = await this._searchRowsPlain(variant);
      const results = this._rankAndFilter(rows, variant, options, limit);
      if (results.length > 0) return this._tagStage(results, 'alias', variant);
    }

    // Rung 2 -- range interpolation.
    if (opts.interpolate && parsed) {
      const interpolated = await this._interpolateAddress(variants, options, limit);
      if (interpolated.length > 0) return interpolated;
    }

    // Rung 3 -- directional retry, tried for every alias variant's shape.
    if (opts.directional) {
      const tried = new Set(variants);
      for (const base of variants) {
        for (const variant of directionalVariants(base, table, { maxVariants: opts.maxDirectionals })) {
          if (tried.has(variant)) continue;
          tried.add(variant);
          options.signal?.throwIfAborted();
          const rows = await this._searchRowsPlain(variant);
          const results = this._rankAndFilter(rows, variant, options, limit);
          if (results.length > 0) return this._tagStage(results, 'directional', variant);
        }
      }
    }

    // Rung 4 -- suffix retry. Same street, different suffix: "olive blvd"
    // against an index that calls it "Olive St". One probe, and the
    // suffix-token requirement is what stops it degenerating into the
    // truncation below (see `continuesWithSuffix`).
    if (opts.suffix) {
      const split = splitTrailingSuffix(queryNorm, table);
      if (split) {
        const suffixes = streetSuffixSet(table);
        const stemPrefix = `${split.stem} `;
        options.signal?.throwIfAborted();
        const rows = (await this._searchRowsPlain(stemPrefix)).filter((r) => continuesWithSuffix(r.name_norm, split.stem, suffixes));
        const results = this._rankAndFilter(rows, stemPrefix, options, limit);
        if (results.length > 0) return this._tagStage(results, 'suffix', stemPrefix);
      }
    }

    // Rungs 5 and 6 -- relaxation, and the suggestion it leaves behind.
    if (opts.relax) {
      for (const stem of relaxTrailingTokens(queryNorm, { minTokens: opts.relaxMinTokens })) {
        options.signal?.throwIfAborted();
        const rows = await this._searchRowsPlain(stem);
        const results = this._rankAndFilter(rows, stem, options, limit);
        if (results.length > 0) {
          const tagged = this._tagStage(results, 'relaxed', stem);
          return opts.suggest ? tagged.map((r) => ({ ...r, rank: { ...r.rank, suggestion: true } })) : tagged;
        }
      }
    }

    return [];
  }

  /** Annotate which ladder rung answered, and what it actually matched. */
  _tagStage(results, stage, matchedPrefix) {
    return results.map((r) => ({ ...r, rank: { ...r.rank, matchStage: stage, matchedPrefix } }));
  }

  /**
   * Rung 2 of the ladder: synthesize results for a house number that
   * falls inside a published range row.
   *
   * The synthesized row is a real index row with three fields rewritten --
   * `name` (the range replaced by the number asked for), `name_norm` (to
   * match, so ranking sees a genuine prefix match rather than a
   * `substring` it would discard) and `bbox` (one parcel's share of the
   * run, at the interpolated position). `feature_id` keeps the range
   * row's id with the number appended, so it is stable, traceable back to
   * the row it came from, and distinguishable from a real row's id.
   *
   * `result.interpolated` carries the arithmetic -- the range, the
   * fraction, the source feature id -- because a client that shows a
   * geocoded point has to be able to say *why* it is there, and "between
   * 2106 and 2110, 50% along" is the honest answer. This is not a
   * surveyed location.
   * @param {string[]} variants
   */
  async _interpolateAddress(variants, options, limit) {
    const source = this._addressRowSource();
    if (!source) return [];
    const parsedVariants = addressQueryVariants(variants);
    if (!parsedVariants) return [];

    const matches = await findRangeMatches(source, {
      number: parsedVariants.number,
      restVariants: parsedVariants.restVariants,
      encoding: this._rangeEncoding,
      // A structured-column catalog hands the numbers over without the
      // name having to carry them; a textual one does not. Either way the
      // probing is the same, so nothing branches here.
    }, { maxGroups: this._addressOptions.maxGroups, signal: options.signal });

    if (matches.length === 0) return [];

    const encoding = this._rangeEncoding;
    const number = parsedVariants.number;
    const rows = [];
    const details = new Map();
    for (const { row, range } of matches.slice(0, Math.max(1, limit))) {
      const lo = Math.min(range.low, range.high);
      const hi = Math.max(range.low, range.high);
      const fraction = rangeFraction(number, lo, hi);
      // How many addresses the run holds, for the output bbox's size: a
      // parity-preserving range steps by 2.
      const step = encoding.parity === 'preserved' && lo % 2 === hi % 2 ? 2 : 1;
      const count = Math.max(1, Math.floor((hi - lo) / step) + 1);
      const point = interpolateInBbox(row.bbox, fraction, { count });
      if (!point) continue;
      const name = interpolatedName(row.name, number, encoding);
      const synthetic = {
        ...row,
        name,
        name_norm: this._normalize(name),
        // The struct shape every index parquet publishes, because
        // `_rankAndFilter` reads `row.bbox.xmin` -- handing it the array
        // form yields four `undefined`s and a NaN bbox that `select()`
        // then rejects as unusable.
        bbox: { xmin: point.bbox[0], ymin: point.bbox[1], xmax: point.bbox[2], ymax: point.bbox[3] },
        feature_id: `${row.feature_id ?? 'range'}#${number}`,
      };
      rows.push(synthetic);
      details.set(synthetic.feature_id, {
        interpolated: true,
        number,
        low: lo,
        high: hi,
        fraction,
        step,
        sourceFeatureId: row.feature_id ?? null,
        sourceName: row.name,
        structured: range.structured,
        lon: point.lon,
        lat: point.lat,
      });
    }
    if (rows.length === 0) return [];

    // Rank each synthetic row against its own `name_norm`: the whole point
    // of rewriting it was to make it an honest match for the number asked
    // for, and the alias variant that *found* it may not be the query the
    // user typed.
    const out = [];
    for (const row of rows) {
      const ranked = this._rankAndFilter([row], row.name_norm, options, 1);
      for (const r of ranked) {
        out.push({
          ...r,
          rank: { ...r.rank, matchStage: 'interpolated' },
          interpolated: details.get(row.feature_id),
        });
      }
    }
    return out.slice(0, limit);
  }

  /**
   * Background footer prefetch (manifest contract addition `footer_bytes`,
   * task 2): open every declared boundary file's footer in the
   * background, display variants first (the default `resolution`), then
   * full, one at a time via `scheduleIdle` so this never competes with
   * anything the main thread actually needs to do right now. Each opened
   * handle lands in `_boundaryHandleCache`, the same cache `select()`'s
   * `resolveGeometry` calls consult -- so by the time a user actually
   * picks a result, its footer fetch is typically already done.
   *
   * Idempotent (guarded by `_footerPrefetchStarted`) and best-effort: a
   * failed prefetch is removed from the cache so `select()` just performs
   * the real fetch itself, and is never surfaced as a `warning`/`error`
   * event -- nothing the user did caused it, and nothing is actually
   * broken yet.
   */
  _scheduleFooterPrefetch() {
    if (this._footerPrefetchStarted) return;
    this._footerPrefetchStarted = true;
    const boundaries = this._manifest?.boundaries ?? [];
    const queue = [];
    for (const entry of boundaries) if (entry.display?.url) queue.push(entry.display);
    for (const entry of boundaries) if (entry.full?.url) queue.push(entry.full);
    if (queue.length === 0) return;

    const step = () => {
      const next = queue.shift();
      if (!next) return;
      const url = resolveManifestUrl(this._manifestUrl, next.url);
      if (!this._boundaryHandleCache.has(url)) {
        const handlePromise = this._deps.openBoundaryFile(url, this._fetch, undefined, initialFetchSizeOf(next));
        this._boundaryHandleCache.set(url, handlePromise);
        handlePromise.catch(() => {
          this._boundaryHandleCache.delete(url);
        });
      }
      if (queue.length > 0) scheduleIdle(step);
    };
    scheduleIdle(step);
  }

  /**
   * Ranked results. Calls `load()` if needed (which, with a
   * `prominent_index` declared, resolves as soon as that fast wave is
   * ready -- not once the whole main index is).
   *
   * **Two-wave search semantics** (manifest contract addition
   * `prominent_index`, task 3): when this query's results come from the
   * prominent index alone -- the main index isn't `_mainReady` yet --
   * this promise still resolves with that first wave (fast answers,
   * exactly as fast as `search()` always resolves against a `'full'`-
   * strategy index), and the `'results'` event fires once for it, tagged
   * `wave: 'prominent'`. In the background, once the main index finishes
   * loading, the *same query* is re-run against it and a **second**
   * `'results'` event fires, tagged `wave: 'final'` -- but **only if** the
   * final answer actually adds at least one row the first wave didn't
   * already have (by `featureId`); an identical re-ranking of the same
   * rows never re-emits. A query superseded by a later `search()` call
   * before its second wave lands drops that wave silently, matching every
   * other superseded-query rule in this class. When the manifest has no
   * `prominent_index` at all, or the main index is already `_mainReady`
   * by the time this runs, there is only ever one wave, tagged `'final'`
   * -- unchanged behaviour from before this existed.
   *
   * **Range-mode progressive search (follow-up task 4, "range-mode query
   * latency").** Orthogonal to the two-wave mechanism above, and only
   * relevant once the main index is itself `_mainReady` and range-
   * strategy: a low-selectivity prefix can match more candidate row
   * groups than `_searchRangeRowsFirstWave` waits for before resolving
   * this call (see that method and `searchRangeIndex`'s own doc comment
   * for the measured before/after). When that happens, this promise
   * still resolves with the first wave's -- possibly incomplete --
   * answer, the `'results'` event for it is tagged `wave: 'final'` as
   * usual (it *is* the main index answering, just not finished doing so
   * yet), and a **further** `'results'` event (also `wave: 'final'`)
   * fires once every candidate group is in, following the exact same
   * grows-only re-emission rule as the two-wave mechanism: it fires only
   * if the fuller answer actually adds a row the first wave didn't have.
   * If the query's candidate groups exceeded `searchRangeIndex`'s cap,
   * the returned array (and every `'results'` event's `results`) carries
   * an own `truncated: true` property -- absent otherwise -- so a UI can
   * say so rather than silently showing an incomplete list as complete.
   * @param {string} prefix
   * @param {import('./types.js').SearchOptions} [options]
   */
  async search(prefix, options = {}) {
    const generation = ++this._searchGeneration;
    try {
      await this.load(options.signal);
    } catch (err) {
      if (generation !== this._searchGeneration) return [];
      throw err;
    }
    options.signal?.throwIfAborted();
    if (generation !== this._searchGeneration) return []; // superseded: resolve to [], never reject

    const t0 = performance.now();
    let results;
    try {
      results = await this._runSearch(prefix, options);
    } catch (err) {
      // The same treatment `load()` gets four lines up, and for the same
      // documented promise: "a superseded search resolves to `[]`, never
      // rejects" (AGENTS.md recipe 1, this package's README). Range mode
      // made this reachable: `_searchRangeRowsFirstWave` now rejects when
      // its first group read fails, where it used to hang -- so a query
      // whose read 502s while a later keystroke supersedes it would
      // otherwise reject a promise nobody is still interested in.
      if (generation !== this._searchGeneration) return [];
      throw err;
    }
    // Read and clear immediately: nothing else can run between
    // `_runSearch` returning and this line (no `await`), so a
    // same-instance call already in flight for a *different* query can
    // never have overwritten this before it's captured here.
    const rangeCompletion = this._rangeCompletionPromise;
    this._rangeCompletionPromise = null;
    if (generation !== this._searchGeneration) return [];

    const elapsedMs = performance.now() - t0;
    const isFinal = this._mainReady || !this._hasProminent;
    this._emitter.emit('results', { query: prefix, results, elapsedMs, wave: isFinal ? 'final' : 'prominent' });

    if (rangeCompletion) {
      // `isFinal` is always true whenever `rangeCompletion` is set (it is
      // only ever set from the range-mode branch of `_searchRows`, which
      // only runs once `_mainReady`) -- so this and the two-wave
      // `_scheduleSecondWave` branch below are mutually exclusive for any
      // one `search()` call, never double-scheduling a background wave.
      this._scheduleRangeCompletionWave(prefix, options, generation, results, t0, rangeCompletion);
    } else if (!isFinal) {
      this._scheduleSecondWave(prefix, options, generation, results, t0);
    }

    return results;
  }

  /**
   * The background half of two-wave search: wait for the main index to
   * finish loading (`_mainReadyPromise`, set up in `_doLoad`), then re-run
   * the same query against it and emit a second `'results'` event -- but
   * only when doing so would actually change what the caller sees. See
   * `search()`'s doc comment for the full semantics.
   */
  _scheduleSecondWave(prefix, options, generation, wave1Results, t0) {
    this._mainReadyPromise
      ?.then(async (handle) => {
        if (handle === null) return; // the main index itself failed to load; no final wave to offer
        if (generation !== this._searchGeneration) return; // superseded by a later search() call
        options.signal?.throwIfAborted();
        const wave2Results = await this._runSearch(prefix, options);
        // A re-run that itself lands in range mode's own first-wave/
        // completion-wave split schedules its own completion wave via
        // the same side channel `search()` reads -- but nobody is awaiting
        // *this* call's `search()`-level machinery to do that, so drain it
        // here instead, exactly as `search()` itself would.
        const nestedRangeCompletion = this._rangeCompletionPromise;
        this._rangeCompletionPromise = null;
        if (generation !== this._searchGeneration) return;
        if (resultsAddRows(wave1Results, wave2Results)) {
          const elapsedMs = performance.now() - t0;
          this._emitter.emit('results', { query: prefix, results: wave2Results, elapsedMs, wave: 'final' });
        }
        if (nestedRangeCompletion) {
          this._scheduleRangeCompletionWave(prefix, options, generation, wave2Results, t0, nestedRangeCompletion);
        }
      })
      .catch(() => {}); // AbortError (user signal) or an abandoned generation: silently dropped, same as search() itself
  }

  /**
   * The background half of range-mode progressive search (follow-up task
   * 4): wait for every (capped) candidate row group to finish fetching --
   * `rangeCompletionPromise`, the full `searchRangeIndex` call
   * `_searchRangeRowsFirstWave` kicked off -- then re-rank the complete
   * row set and emit a further `'results'` event, but only if it actually
   * adds a row the wave already shown didn't have. Mirrors
   * `_scheduleSecondWave` exactly, just triggered by "the rest of this
   * query's own row groups landed" instead of "the main index finished
   * loading".
   * @param {string} prefix
   * @param {import('./types.js').SearchOptions} options
   * @param {number} generation
   * @param {import('./types.js').SearchResult[]} previousResults
   * @param {number} t0
   * @param {Promise<object[]>} rangeCompletionPromise
   */
  _scheduleRangeCompletionWave(prefix, options, generation, previousResults, t0, rangeCompletionPromise) {
    rangeCompletionPromise
      .then(async (allRows) => {
        if (generation !== this._searchGeneration) return; // superseded by a later search() call
        options.signal?.throwIfAborted();
        const queryNorm = this._normalize(prefix);
        const limit = options.limit ?? this._options.limit ?? 10;
        const finalResults = this._rankAndFilter(allRows, queryNorm, options, limit);
        if (generation !== this._searchGeneration) return;
        if (!resultsAddRows(previousResults, finalResults)) return; // nothing new: never re-emit an identical answer
        const elapsedMs = performance.now() - t0;
        this._emitter.emit('results', { query: prefix, results: finalResults, elapsedMs, wave: 'final' });
      })
      .catch(() => {}); // AbortError (user signal) or an abandoned generation: silently dropped, same as _scheduleSecondWave
  }

  async _runSearch(prefix, options) {
    const minPrefixLength = this._options.minPrefixLength ?? 1;
    if (prefix.length < minPrefixLength) return [];
    const queryNorm = this._normalize(prefix);
    const limit = options.limit ?? this._options.limit ?? 10;
    const rows = await this._searchRows(queryNorm, options);
    const results = this._rankAndFilter(rows, queryNorm, options, limit);

    // Address matching (0.5.1): the retry ladder, when this gazetteer
    // publishes addresses.
    //
    // **Only when the prefix search found nothing**, exactly like the
    // fuzzy fallback below it and for the same reason: a non-empty result
    // list is never reordered or augmented, so no rung of the ladder can
    // demote an answer the plain search already got right. An earlier
    // draft also ran it when the results carried no row for the house
    // number asked for -- but a prefix match on an address query always
    // begins with that number, by construction, so that condition is
    // unreachable, and keeping it would have been three lines of
    // never-executed branch plus a merge order to get wrong.
    // Task 14b, "address probes must not be answered from the prominent
    // index". An empty result here, on a catalog that publishes both a
    // prominent index and address rows, may mean nothing more than "the
    // main index is still opening and the fast wave searched a subset that
    // holds no addresses" -- 1-2s on a live catalog, and the whole window
    // in which a user types an address. Cold, the ladder below is
    // *provably* a no-op: `_searchRowsPlain` and `_addressRowSource` both
    // refuse the prominent rows (see `_searchRowsPlain`), and with neither
    // `_full` nor `_range` set there is nothing else for a rung to read.
    // So the only way to answer an address query inside that window is to
    // wait for the main index and start the query over against it.
    //
    // **But waiting is the expensive answer, and most queries do not need
    // it.** Fix round 1 (review finding): gated on `results.length === 0`
    // alone, this made EVERY cold first-wave miss pay the main footer open
    // -- measured 24ms -> 2893ms median on St. Louis's non-address typos,
    // about 100x, for the same hit rate. Those are exactly the queries the
    // prominent index exists to answer: the prefix search missed, but the
    // Jaro-Winkler fuzzy fallback scanning the prominent rows answers 15 of
    // 16 of them in tens of milliseconds. So the fast wave is given its
    // FULL turn first -- prefix search, then the fuzzy fallback over the
    // prominent rows -- and only a query the prominent subset cannot
    // answer *at all* pays the wait.
    //
    // With one exception, which is the gate below: **a query that opens
    // with a house number never lets the fuzzy scan pre-empt the wait.**
    // `parseAddressQuery` is the test -- the same parse rung 2 runs on --
    // and a leading number is the one unambiguous thing a person types
    // when they mean an address. Without this, "1 Memorial Dr" cold is
    // answered by the prominent street row "S Memorial Dr" at fuzzy
    // similarity rather than by the directional rung's "1 S Memorial Dr,
    // St. Louis, MO 63102", which is requirement 1's hole reopening.
    // Street suffixes are deliberately NOT part of this test, though
    // `looksLikeAddress` (address.js) offers them: on an address
    // gazetteer, a typo'd street NAME carries a suffix too ("oilve st",
    // "gravios ave"), so gating on suffixes puts the whole non-address
    // typo corpus back on the slow path -- the regression this round
    // exists to undo.
    //
    // The gate admits false negatives by design -- a numberless address
    // query ("blanc rd") is treated as a place name -- and each one costs
    // the awaited promise the ladder's better answer. What it does NOT
    // cost is correctness of the two-wave contract: a false negative
    // degrades to exactly the pre-14b behaviour, a fast first wave
    // corrected by the second `'results'` event once the main index lands,
    // and the fuzzy answer it returns meanwhile is a real row of the
    // catalog, not a prominent-derived address. A false negative the
    // prominent rows cannot answer at all still waits, because the wait is
    // below the fuzzy attempt, not instead of it.
    //
    // Re-running `_runSearch` after the wait, rather than just calling the
    // ladder, is deliberate: a plain address hit ("4100 Delmar") is
    // answered by the prefix search, not by any rung, and rung 1
    // deliberately skips `variants[0]` because "the caller already searched
    // it" -- which, cold, the caller searched against the wrong index. The
    // recursion is depth-1 by construction: `_mainReady` is true on
    // re-entry (`_mainReadyPromise` never rejects, and resolving it is what
    // sets the flag), so this branch cannot be taken twice.
    //
    // Superseded-search semantics are unchanged across the wait:
    // `search()`'s own generation check still turns a superseded call into
    // `[]`, and nothing here introduces a rejection path
    // (`_mainReadyPromise` settles, win or lose). `options.signal` is
    // re-checked after the wait for the same reason every rung checks it.
    //
    // **And the generation is re-checked before the re-run** (review
    // finding I1). `search()` does not cancel a superseded call -- it
    // bumps `_searchGeneration` and discards the result -- which is free
    // while each superseded call is cheap. This wait makes them expensive
    // AND synchronises them: every keystroke typed inside the 1-2s open
    // window parks on the same `_mainReadyPromise`, so without this check
    // all of them recurse into a full range search at the instant it
    // resolves (`2108 Blair Ave` is ~12 of them, the short prefixes among
    // them each up to the 24-group cap). Bailing returns the empty
    // `results`, which `search()`'s own check turns into `[]` -- the
    // documented "a superseded search resolves to `[]`, never rejects",
    // unchanged -- and costs the still-current query nothing.
    if (this._addressesEnabled && results.length === 0 && !this._mainReady && this._mainReadyPromise) {
      const generation = this._searchGeneration;
      const numbered = parseAddressQuery(queryNorm) !== null;
      const fast = numbered ? null : await this._fuzzyFallback(queryNorm, options, limit);
      if (fast?.length) return fast;
      await this._mainReadyPromise;
      if (generation !== this._searchGeneration) return results; // superseded mid-wait: do not re-run
      options.signal?.throwIfAborted();
      if (this._mainReady) return this._runSearch(prefix, options);
      // The main index failed to load outright. Nothing below could read a
      // row anyway (the ladder has no row source and `_searchRowsPlain`
      // refuses the prominent rows), so the fuzzy fallback is all that is
      // left -- run it now if the house-number gate above skipped it.
      // `null` from it means it must not run at all, which leaves the
      // (empty) prefix results.
      return (fast ?? (await this._fuzzyFallback(queryNorm, options, limit))) ?? results;
    }

    // Address matching (0.5.1): the retry ladder, when this gazetteer
    // publishes addresses.
    //
    // **Only when the prefix search found nothing**, exactly like the
    // fuzzy fallback below it and for the same reason: a non-empty result
    // list is never reordered or augmented, so no rung of the ladder can
    // demote an answer the plain search already got right. An earlier
    // draft also ran it when the results carried no row for the house
    // number asked for -- but a prefix match on an address query always
    // begins with that number, by construction, so that condition is
    // unreachable, and keeping it would have been three lines of
    // never-executed branch plus a merge order to get wrong.
    if (this._addressesEnabled && results.length === 0) {
      const extra = await this._addressLadder(queryNorm, options, limit);
      if (extra.length > 0) return extra;
    }
    if (results.length > 0) return results;

    const fuzzy = await this._fuzzyFallback(queryNorm, options, limit);
    return fuzzy ?? results;
  }

  /**
   * Fuzzy fallback (design doc §3.2 amendment, 2026-11-13; adapted from
   * Development Seed's gazet, see fuzzy.js): only ever called when the
   * normal prefix search produced NOTHING -- a non-empty result list is
   * never reordered or augmented, so this is zero-risk to the ranking it
   * follows. The async scan yields to the event loop between chunks, so a
   * large in-memory index never blocks the main thread; a search superseded
   * mid-scan still resolves [] via `search()`'s existing generation check,
   * same as every other slow path.
   *
   * `null`, not `[]`, when it must not run at all (`fuzzy: false`, too
   * short a query, nothing resident to scan AND no vocabulary sidecar) --
   * so a caller can tell "the fallback found nothing" from "there was no
   * fallback", which is what `_runSearch`'s cold-address branch decides
   * on.
   * @returns {Promise<import('./types.js').SearchResult[] | null>}
   */
  async _fuzzyFallback(queryNorm, options, limit) {
    const fuzzyRows = this._fuzzyRows(queryNorm);
    // Candidate C (task 15): the third branch, and ONLY from the null
    // case. Nothing resident to scan is exactly the configuration a
    // vocabulary sidecar exists for, and a catalog that has resident rows
    // -- a full-load index, or a prominent subset -- answers from them
    // instead. The prominent index therefore still wins wherever it
    // exists: C has to *beat* it in e15 for that ordering to change, and
    // changing it is a separate edit, not a flag.
    if (!fuzzyRows) return this._fuzzyViaVocabulary(queryNorm, options, limit);
    const candidates = await fuzzyScanAsync(fuzzyRows, queryNorm, this._fuzzy);
    return this._rankFuzzy(candidates, queryNorm, options, limit);
  }

  /**
   * The vocabulary sidecar (`cng-gazvocab/1.0`), fetched once and held --
   * or `null`, permanently, when the catalog declares none or the one it
   * declares cannot be used.
   *
   * Lazy on the first fuzzy NEED, never on `load()`: a catalog's whole
   * reason for a range-mode index is that a user who types one exact name
   * should pay for a footer and two row groups, not for a dictionary.
   * A failure is a `VOCABULARY_FAILED` **warning**, emitted exactly once,
   * and then this returns `null` forever -- the same non-fatal treatment,
   * and the same shape, as `PROMINENT_INDEX_FAILED` and
   * `PLANNING_INDEX_FAILED`. What is lost is the typo correction; every
   * exact query still answers.
   *
   * Concurrent callers share one in-flight fetch (`_vocabPromise`), so
   * "≤ 1 vocab fetch, amortized" holds across a burst of keystrokes as
   * well as across a session. **It takes no CALLER's `AbortSignal` for
   * that exact reason** -- see the comment on the fetch itself -- and it
   * never rejects, so no caller can be failed by another caller's
   * cancellation. It carries the Geocoder's own `AbortController`
   * instead, which only `close()` aborts: the lifecycle of what this
   * loads is the instance's, not any one query's, so the instance is the
   * only thing entitled to cancel it.
   * @returns {Promise<{ tokens: readonly { name_norm: string, firstGroup: number, lastGroup: number }[] } | null>}
   */
  async _loadVocabulary() {
    if (this._vocabState === 'absent') return null;
    if (this._vocabState === 'ready') return this._vocab;
    if (this._vocabPromise) return this._vocabPromise;
    const url = this._vocabUrl;
    this._vocabState = 'loading';
    const abort = new AbortController();
    this._vocabAbort = abort;
    // "Is this load still the instance's current one?" `close()` clears
    // `_vocabAbort`, so every state write below is skipped for a load that
    // settles after a close -- without this, the `AbortError` branch would
    // write `'unloaded'` back over the `'absent'` `close()` just set, and
    // the next fuzzy query would try to fetch the `null` URL it cleared.
    const current = () => this._vocabAbort === abort;
    this._vocabPromise = (async () => {
      try {
        // **Deliberately unsignalled** (review round 1, Important). This
        // fetch is shared: the first caller starts it and every later one
        // awaits the same promise. Passing the FIRST caller's
        // `AbortSignal` therefore makes one keystroke's controller able to
        // reject a different, live keystroke's search -- reproduced, and
        // reachable from ordinary one-controller-per-keystroke typeahead.
        // What this loads is process-wide state, not one caller's answer,
        // so no one caller gets to cancel it; each caller's own
        // `options.signal?.throwIfAborted()` right after the await is what
        // makes an abort that caller's business and nobody else's.
        //
        // The signal below is the GEOCODER's (review finding I4): round 1
        // removed the caller's signal and put nothing in its place, which
        // left the fetch uncancellable by anything, `close()` included.
        // `close()` aborting its own controller lands in the `AbortError`
        // branch below -- not latched, no warning, no cross-caller
        // rejection -- which is exactly the semantics that branch was
        // already written for.
        const res = await this._fetch(url, { cache: 'no-store', signal: abort.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const doc = await res.json();
        const vocab = parseVocabulary(doc, this._manifest);
        if (!current()) return null;
        this._vocab = vocab;
        this._vocabState = 'ready';
        return vocab;
      } catch (err) {
        if (err?.name === 'AbortError') {
          // `close()`'s abort produces this, and so can a host-supplied
          // `fetch` with an abort of its own.
          // Not a failure of the sidecar, so it is not latched: leave the
          // state `'unloaded'` (the cleared `_vocabPromise` lets the next
          // query try again) and emit no warning. Resolved `null` rather
          // than re-thrown, for this method's whole reason to exist --
          // nothing awaiting a shared promise should be rejected by
          // something that happened to another caller. `close()`'s own
          // abort arrives here too, and wants exactly this treatment --
          // except that it has already set the fields, so `current()` is
          // false and the state write is skipped.
          if (current()) this._vocabState = 'unloaded';
          return null;
        }
        if (!current()) return null;
        this._vocab = null;
        this._vocabState = 'absent'; // permanent: one warning, never retried
        this._emitter.emit('warning', {
          code: 'VOCABULARY_FAILED',
          message: `Gazetteer vocabulary failed to load; typo correction is unavailable on this catalog. ${err?.message ?? err}`,
          detail: err,
          context: { vocabularyUrl: url },
        });
        return null;
      } finally {
        this._vocabPromise = null;
        if (this._vocabAbort === abort) this._vocabAbort = null;
      }
    })();
    return this._vocabPromise;
  }

  /**
   * Candidate C: the typo fallback for a range-mode catalog with nothing
   * resident to scan.
   *
   * The shape of the trick: the index is sorted byte-wise by `name_norm`,
   * so the distinct **first tokens** of those names are a tiny, contiguous
   * vocabulary of the catalog's own words. Jaro-Winkler the query's first
   * token against that vocabulary in memory, rewrite the query with the
   * best few tokens, and let the ordinary range search resolve each
   * rewrite. Nothing here reads rows to find a correction -- the
   * correction is found in the sidecar, and only the answer is read.
   *
   * Rules it keeps, each one inherited rather than invented:
   *  - **Only the first token is fuzzed.** It is the one the sort orders
   *    by, and therefore the one a rewrite can turn back into a prefix
   *    search. A typo in a later token ("forest prak") is not corrected,
   *    and saying so is better than a scan that cannot be bounded.
   *  - **`minQueryLength` applies to that token**, not to the whole
   *    query: at two characters nearly every token "matches", which is
   *    the same reason the row scan has the bar at all.
   *  - **Serial, stop on the first non-empty answer** -- the ladder
   *    convention (`_addressLadder`), for the ladder's reason: a later
   *    candidate cannot demote an answer an earlier one got right, and a
   *    query that is answered costs one search, not three.
   *  - **Tagged `rank.matchClass: 'fuzzy'` with the token's own
   *    `similarity`**, so a UI renders a vocabulary correction exactly as
   *    it renders a resident-scan one. The similarity is the *token's*,
   *    which is the honest number: it is what was actually compared.
   *
   * Generation checks around every await, and they are not decorative:
   * this is the one fuzzy path that does I/O, so a superseded keystroke
   * would otherwise spend a vocabulary fetch plus up to three range
   * searches on an answer nobody will read. Bailing returns `null` ("no
   * fallback ran"), which `_runSearch` turns into the empty prefix
   * results and `search()`'s own generation check turns into `[]` --
   * "a superseded search resolves to `[]`, never rejects" is unaffected
   * either way, because nothing here introduces a rejection path that the
   * resident scan did not already have (`options.signal`'s `AbortError`,
   * which every rung raises too).
   * @param {string} queryNorm
   * @param {import('./types.js').SearchOptions} options
   * @param {number} limit
   * @returns {Promise<import('./types.js').SearchResult[] | null>}
   */
  async _fuzzyViaVocabulary(queryNorm, options, limit) {
    if (!this._fuzzy || this._vocabState === 'absent') return null;
    const tokens = queryNorm.split(' ');
    const firstToken = tokens[0];
    if (!firstToken || firstToken.length < this._fuzzy.minQueryLength) return null;
    const generation = this._searchGeneration;

    // Why this waits, and why the wait is free. The only configuration
    // that reaches here is a range-mode catalog with no resident rows,
    // and such a catalog has no `prominent_index` -- so `_doLoad` awaited
    // the main index before `load()` resolved and `_mainReady` is already
    // true. The wait is therefore a no-op today, kept because without it
    // this whole feature would silently answer nothing should that ever
    // stop being true: `_searchRowsPlain` returns `[]` with no handle,
    // and a vocabulary fallback that returns `[]` for the wrong reason is
    // precisely the class of bug this branch exists to avoid. Unlike the
    // cold-address wait in `_runSearch`, latency is not a concern here:
    // vocabulary fuzzy is the last resort, reached only after the prefix
    // search found nothing and there was nothing in memory to scan.
    if (!this._mainReady && this._mainReadyPromise) {
      await this._mainReadyPromise; // never rejects -- see `_doLoad`
      if (generation !== this._searchGeneration) return null;
      options.signal?.throwIfAborted();
    }

    const vocab = await this._loadVocabulary();
    if (generation !== this._searchGeneration) return null;
    options.signal?.throwIfAborted();
    if (!vocab || vocab.tokens.length === 0) return null;

    // `fuzzyScan`, unchanged: a parsed entry carries its token as
    // `name_norm`, the only field the scorer reads (see fuzzy.js).
    // Synchronous rather than chunked because a vocabulary is three to
    // five orders of magnitude smaller than the index it describes --
    // tens of thousands of tokens, not millions of rows.
    const scored = fuzzyScan(vocab.tokens, firstToken, this._fuzzy);
    if (scored.length === 0) return [];
    scored.sort((a, b) => (a.substring === b.substring ? b.similarity - a.similarity : a.substring ? -1 : 1));

    for (const candidate of scored.slice(0, VOCABULARY_MAX_CANDIDATES)) {
      const token = candidate.row.name_norm;
      if (token === firstToken) continue; // the prefix search already tried this exact query
      const rewritten = [token, ...tokens.slice(1)].join(' ');
      const rows = await this._searchRowsPlain(rewritten);
      if (generation !== this._searchGeneration) return null;
      options.signal?.throwIfAborted();
      if (rows.length === 0) continue;
      const fuzzyByRow = new Map();
      for (const row of rows) fuzzyByRow.set(row, { similarity: candidate.similarity, substring: candidate.substring });
      // Ranked against the prefix it actually matched -- the REWRITTEN
      // query -- exactly as every rung of the address ladder is, and for
      // the same reason: `rankFuzzyRow` supplies the rank here, but the
      // raw query is not what these rows matched and nothing downstream
      // should be told that it was.
      const results = this._rankAndFilter(rows, rewritten, options, limit, fuzzyByRow);
      if (results.length > 0) return results;
    }
    return [];
  }

  /**
   * An `Area` built from a search result's own bbox, for a gazetteer that
   * declares no boundary file at this level.
   *
   * The geometry is the bbox rectangle. That is not a stand-in for a
   * polygon nobody fetched -- for an address or POI row it *is* the
   * feature's extent as published, and `provenance.geometryVariant:
   * 'unknown'` plus `provenance.bboxOnly: true` say so without
   * overclaiming. A consumer filtering a dataset with this gets exactly
   * what the gazetteer knows, and `area.provenance` lets it tell that
   * apart from a resolved outline.
   * @param {import('./types.js').SearchResult} result
   * @param {Record<string, unknown>} manifest
   * @param {string} resolution
   * @returns {object|null} `null` when the result has no usable bbox
   */
  _bboxOnlyArea(result, manifest, resolution) {
    const bbox = result?.bbox;
    if (!Array.isArray(bbox) || bbox.length < 4) return null;
    const [w, s, e, n] = bbox.map(Number);
    if (![w, s, e, n].every(Number.isFinite)) return null;
    // A degenerate bbox (a point row, which most POI rows are) would be a
    // zero-area ring, which is not a valid Polygon. Give it a nominal
    // extent -- ~1 m at the equator -- rather than refusing it: the caller
    // asked for an area around a point, and a 1 m square is the honest
    // minimum, not a guess at the parcel's real size.
    const eps = 1e-5;
    const x0 = e - w < eps ? w - eps / 2 : w;
    const x1 = e - w < eps ? e + eps / 2 : e;
    const y0 = n - s < eps ? s - eps / 2 : s;
    const y1 = n - s < eps ? n + eps / 2 : n;
    return buildArea({
      name: result.name,
      geometry: {
        type: 'Polygon',
        coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
      },
      source: 'geocoder',
      features: [
        {
          featureId: result.featureId,
          name: result.name,
          level: result.level,
          country: result.country,
          bbox: result.bbox,
        },
      ],
      combine: 'single',
      geometryVariant: 'unknown',
      attribution: this._attribution,
      provenanceExtra: {
        resolution,
        pendingUpgrade: false,
        bboxOnly: true,
        ...(result.interpolated ? { interpolated: result.interpolated } : {}),
        geocoder: {
          indexUrl: this._manifestUrl,
          indexSource: manifest.source,
          indexVersion: manifest.index_version,
          catalogVersion: manifest.catalog_version,
          boundaryUrl: null,
          matchedName: result.name,
        },
      },
    });
  }

  /**
   * The in-memory rows the fuzzy fallback may scan for this query, or
   * `null` when it must not run at all: disabled (`fuzzy: false`), query
   * too short (`minQueryLength`, default 3 -- at one or two characters
   * nearly every short name "matches"), or nothing is fully resident in
   * memory to scan. **The fallback never triggers range reads**: in range
   * mode it scans the eagerly-loaded prominent index when the manifest
   * shipped one -- which is exactly the prominent places a typo'd query
   * most plausibly means -- and is skipped entirely on a range-mode index
   * without one. Honest limitation, documented in the design amendment.
   * @param {string} queryNorm
   * @returns {readonly object[] | null}
   */
  _fuzzyRows(queryNorm) {
    if (!this._fuzzy || queryNorm.length < this._fuzzy.minQueryLength) return null;
    if (this._full) return this._full.rows;
    if (this._prominentFull) return this._prominentFull.rows;
    return null;
  }

  /**
   * Rank fuzzy-scan candidates into normal `SearchResult`s: the same
   * projection/filter/diversity pipeline as `_rankAndFilter`, with
   * `rankFuzzyRow` supplying each row's rank (`matchClass: 'fuzzy'`,
   * plus `similarity`/`substring` on `rank`) and `compareFuzzyRanked`
   * supplying the order (substring > similarity > the usual comparator).
   * @param {{ row: object, similarity: number, substring: boolean }[]} candidates
   */
  _rankFuzzy(candidates, queryNorm, options, limit) {
    const fuzzyByRow = new Map();
    for (const c of candidates) fuzzyByRow.set(c.row, c);
    return this._rankAndFilter(candidates.map((c) => c.row), queryNorm, options, limit, fuzzyByRow);
  }

  /**
   * Which loaded source answers a query right now: the main index once
   * it's `_mainReady`, else the prominent index (two-wave search) when
   * the manifest declared one and it loaded, else nothing -- which can
   * only happen while `_doLoad` itself is still running (never after
   * `load()` has resolved to its caller).
   * @param {string} queryNorm
   * @param {{ viewport?: import('@cngeo/spec').BBox }} [options]
   */
  async _searchRows(queryNorm, options = {}) {
    if (this._mainReady) {
      if (this._full) {
        const [start, end] = prefixRange(this._full.nameNorms, queryNorm);
        return this._full.rows.slice(start, end);
      }
      if (this._range) return this._searchRangeRowsWithStaleRetry(queryNorm, options);
    }
    if (this._prominentFull) {
      const [start, end] = prefixRange(this._prominentFull.nameNorms, queryNorm);
      return this._prominentFull.rows.slice(start, end);
    }
    return [];
  }

  /**
   * Range-mode row fetch for one query, bounded-concurrency and
   * progressive (follow-up task 4, "range-mode query latency" -- see
   * `searchRangeIndex`'s doc comment in index-loader.js for the measured
   * before/after this whole mechanism is built on). Resolves as soon as
   * the first `RANGE_GROUP_CONCURRENCY`-sized batch of this query's
   * candidate row groups has landed (or every one of them, if there are
   * fewer than that, or none at all) -- which, thanks to bounded
   * concurrency, lands in roughly one group's own fetch latency, not
   * `RANGE_GROUP_CONCURRENCY` times that. If candidate groups remain
   * after that first batch, sets `this._rangeCompletionPromise` to the
   * underlying `searchRangeIndex` call's full promise, which `search()`
   * reads immediately afterward to schedule the background completion
   * wave (`_scheduleRangeCompletionWave`) that fills in the rest.
   *
   * Task 11, "bounded selection in the client": which candidate groups get
   * read, and in what order, is no longer blind name order.
   * `selectCandidateGroups` (index-loader.js) decides both the read order
   * and, when the candidate count exceeds `RANGE_MAX_CANDIDATE_GROUPS`,
   * the membership -- exact-match groups first, however many there are,
   * then the rest ranked by `footerLevelBounds`' `minLevel`, then (task
   * 12) `maxPopulation` and bbox overlap when a sidecar's
   * `computed_statistics`/`geometry` declare them -- a 1.0-manifest
   * catalog, or a catalog whose sidecar declares neither, still gets
   * `maxPopulation`/`bbox` `undefined` on `bounds`, exactly as before this
   * task -- and, when `options.viewport` is given, bbox overlap. Per the
   * design doc's resolution 3 ("when candidates <= cap, B changes read
   * order only"), a bound source reorders the read sequence EVEN BELOW
   * the cap -- so a better-bounded group can land in this very first wave
   * sooner, with the same final row set either way; only with no usable
   * bound at all does this reduce to blind name order
   * (`selectCandidateGroups`'s rules (a)/(c)). With no usable bound at all
   * (`footerLevelBounds` returns `null` for every handle in this
   * package's own tests, and for any catalog whose footer happens not to
   * carry `level` statistics and whose sidecar declares no
   * `computed_statistics`/`geometry`), both below and above the cap
   * reduce to exactly what `searchRangeIndex` always did.
   * @param {string} queryNorm
   * @param {{ viewport?: import('@cngeo/spec').BBox }} [options]
   * @returns {Promise<object[]>}
   */
  _searchRangeRowsFirstWave(queryNorm, options = {}) {
    const handle = this._range;
    const allCandidates = findCandidateGroups(handle.groups, queryNorm);
    const bounds = footerLevelBounds(handle);
    const order = selectCandidateGroups(handle.groups, allCandidates, {
      cap: RANGE_MAX_CANDIDATE_GROUPS,
      queryNorm,
      bounds,
      viewport: options.viewport,
    });
    const totalGroups = order.length; // `searchRangeIndex` recomputes `truncated` itself, against this same `order`.
    const firstBatchTarget = Math.min(RANGE_GROUP_CONCURRENCY, totalGroups);

    if (totalGroups === 0) {
      this._rangeCompletionPromise = null;
      return Promise.resolve([]);
    }

    let settledFirst = false;
    let resolveFirst;
    let rejectFirst;
    const firstWavePromise = new Promise((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    });

    const donePromise = searchRangeIndex(handle, queryNorm, {
      concurrency: RANGE_GROUP_CONCURRENCY,
      maxGroups: RANGE_MAX_CANDIDATE_GROUPS,
      order,
      onBatch: (rowsSoFar, info) => {
        if (settledFirst || info.completed < firstBatchTarget) return;
        settledFirst = true;
        const snapshot = rowsSoFar.slice();
        if (info.truncated) snapshot.truncated = true;
        resolveFirst(snapshot);
      },
    });
    // `searchRangeIndex` itself never rejects for "no match" (an empty
    // array is a normal result, not an error) -- only for a genuine fetch
    // failure. Leaving that unhandled here (nothing has awaited
    // `donePromise` yet if the first wave never settles) would surface as
    // an unhandled rejection; `search()`'s own `.catch` on the scheduled
    // completion wave handles it once something *does* await it, but the
    // first-wave path above may never reach that await at all if
    // `searchRangeIndex` itself throws before calling `onBatch` enough
    // times. This mirrors `_mainReadyPromise`'s `.catch` in `_doLoad`.
    // ...and when it throws BEFORE the first wave could settle, that
    // failure is this promise's only possible outcome: `onBatch` will never
    // be called `firstBatchTarget` times, so without this the caller awaits
    // forever (task 9 found this: a stale planning sidecar makes the very
    // first group read fail, and `_searchRangeRowsWithStaleRetry` has to see
    // that to be able to re-plan and retry). A failure arriving AFTER the
    // first wave settled stays swallowed, exactly as before -- `search()`'s
    // own `.catch` on the scheduled completion wave owns it from there.
    donePromise.catch((err) => {
      if (settledFirst) return;
      settledFirst = true;
      rejectFirst(err);
    });

    this._rangeCompletionPromise = firstBatchTarget < totalGroups ? donePromise : null;
    return firstWavePromise;
  }

  /**
   * Zero-await typeahead (design doc §3.2, O4): available only when fully
   * loaded. Throws `GEOCODER_NOT_LOADED` otherwise.
   * @param {string} prefix
   * @param {Omit<import('./types.js').SearchOptions, 'signal'>} [options]
   */
  searchSync(prefix, options = {}) {
    if (this._state !== 'ready' || !this._full) {
      throw new CngError(
        'searchSync requires a fully-loaded index; call load() (or use search()) first.',
        'GEOCODER_NOT_LOADED',
      );
    }
    const minPrefixLength = this._options.minPrefixLength ?? 1;
    if (prefix.length < minPrefixLength) return [];
    const queryNorm = this._normalize(prefix);
    const limit = options.limit ?? this._options.limit ?? 10;
    const [start, end] = prefixRange(this._full.nameNorms, queryNorm);
    const rows = this._full.rows.slice(start, end);
    const results = this._rankAndFilter(rows, queryNorm, options, limit);
    if (results.length > 0) return results;

    // Fuzzy fallback, synchronous flavor: `searchSync` is only reachable
    // in full-load mode (guarded above), where the whole index is already
    // in memory -- one synchronous scan measures ~11-23 ms at
    // geoBoundaries scale (52K rows, query-length dependent; see the
    // design amendment's table). That honors this method's *zero-await*
    // contract, which is what it promises -- a caller that can't afford
    // the occasional >10 ms no-match frame should use `search()`, whose
    // chunked async scan never blocks longer than one ~16K-row slice.
    const fuzzyRows = this._fuzzyRows(queryNorm);
    if (!fuzzyRows) return results;
    const candidates = fuzzyScan(fuzzyRows, queryNorm, this._fuzzy);
    return this._rankFuzzy(candidates, queryNorm, options, limit);
  }

  _rankAndFilter(rows, queryNorm, options, limit, fuzzyByRow = null) {
    const levels = options.levels ?? this._options.levels;
    const countries = options.countries ?? this._options.countries;
    const rankOpts = { ...this._rankingOptions, viewport: options.viewport };

    // `primaryName` resolution (follow-up task 1): an alt row's `alt_of`
    // column holds its primary row's `feature_id`. Resolved honestly,
    // from data already in memory for *this* call -- never a per-result
    // network round trip:
    //  - `localNameById` indexes every row this query already fetched
    //    (both full- and range-load mode). This rarely contains an alt
    //    row's primary, though: an alt spelling's own `name_norm` (what
    //    this query matched) usually sorts nowhere near its primary
    //    name's, so the two are seldom in the same fetched slice/row
    //    group -- but it costs nothing to check first when they are.
    //  - `fullNameById` is the full-load-mode fallback: when the whole
    //    index is already resident in memory anyway (`this._full` set),
    //    a lazily-built, cached `feature_id -> name` map over *all* of it
    //    is also free to consult -- see `_getFullIdToNameMap`. There is
    //    no equivalent fallback in range mode: a primary outside the row
    //    group(s) this query happened to fetch is left `undefined`,
    //    exactly as documented on `SearchResult.primaryName` -- adding
    //    one would mean a second network fetch per alt result, which the
    //    task is explicit this must not do.
    const localNameById = new Map();
    for (const row of rows) localNameById.set(row.feature_id, row.name);
    const fullNameById = this._full ? this._getFullIdToNameMap() : null;

    const ranked = [];
    for (const row of rows) {
      if (levels && !levels.includes(row.level)) continue;
      if (countries && !countries.includes(row.country)) continue;
      const rowBBox = [row.bbox.xmin, row.bbox.ymin, row.bbox.xmax, row.bbox.ymax];
      const areaKm2 = toFiniteNumber(row.area_km2);
      // `population`/`class` (ranking-residual follow-up, task 5) are no
      // longer the "pending columns on every shipped index" this comment
      // used to claim: the published Overture divisions index populates
      // both, the Who's On First names index populates `population` (and
      // has no `class` column), and a geoBoundaries CGAZ index populates
      // neither. Read through `toFiniteNumber`, which is what makes
      // `population` arrive at all on WOF -- it types the column as
      // parquet `INT64`, and the `typeof === 'number'` test this line used
      // before read every BigInt-decoded value as absent, silently
      // reducing `compareRanked`'s whole prominence tiebreak to a measured
      // no-op on the one index that most needed it. See `toFiniteNumber`.
      //
      // `isAlt` is derived from `alt_of` (already-shipped, E8) rather than
      // passed through verbatim: `rankRow`/`compareRanked` only need to
      // know "primary or alt", not which primary this alt row points at.
      const population = toFiniteNumber(row.population);
      const placeClass = typeof row.class === 'string' ? row.class : undefined;
      const isAlt = row.alt_of != null;
      const primaryName = isAlt ? localNameById.get(row.alt_of) ?? fullNameById?.get(row.alt_of) : undefined;
      // Fuzzy fallback rows (and only those -- `fuzzyByRow` is null on
      // every normal search) are ranked by `rankFuzzyRow`: same rank
      // shape, `matchClass: 'fuzzy'`, plus `similarity`/`substring`.
      const fuzzy = fuzzyByRow?.get(row);
      const rankInput = { nameNorm: row.name_norm, level: row.level, bbox: rowBBox, featureId: row.feature_id, areaKm2, population, class: placeClass, isAlt };
      const rank = fuzzy ? rankFuzzyRow(rankInput, fuzzy, rankOpts) : rankRow(rankInput, queryNorm, rankOpts);
      if (rank === null) continue;
      ranked.push({
        featureId: row.feature_id,
        name: row.name,
        // **Added by the follow-up "primaryName on alt matches" task.**
        // The primary row's display name, present only for a match
        // against an alt-name row (`isAlt`) whose primary was cheaply
        // resolvable (see above) -- `undefined` otherwise, including
        // every non-alt row, for which this is simply inapplicable.
        primaryName,
        nameNorm: row.name_norm,
        level: row.level,
        country: row.country,
        // Optional context columns (design doc §3.2 amendment, "Index
        // columns"): Overture's division names index carries `parent_name`
        // (e.g. "Rajasthan" for a locality), geoBoundaries' CGAZ names
        // index carries `country_name` (e.g. "India" alongside the ISO
        // `country` code). Both are `undefined` when the loaded index has
        // neither column -- `hyparquet`'s decoded row object simply won't
        // have the key, so this is a plain `undefined`, not a parse error.
        parentName: row.parent_name ?? undefined,
        countryName: row.country_name ?? undefined,
        areaKm2,
        // **Added by the ranking-residual follow-up (task 5).** Exposed
        // here (as `areaKm2` already is) so a UI can use them directly,
        // e.g. a population badge. `population` is real data on the
        // Overture and WOF indexes (and `0` is a real value on WOF, not
        // "unknown"); `class` is still unpopulated everywhere, and both
        // are `undefined` on an index without the column.
        population,
        class: placeClass,
        // **Added with address matching (0.5.1).** Both are catalog-driven
        // or absent -- never invented here:
        //  - `classLabel` comes from the catalog's declared
        //    `gazetteer:labels`, falling back to the raw `class` string.
        //    It replaces the client-side kind-label map every consumer of
        //    this package was otherwise writing itself, which is wrong in
        //    two ways at once: one language, and one catalog's classes.
        //  - `postal` is extracted with the catalog's declared
        //    `gazetteer:postal_pattern` and is `null` when there is none.
        //    Guessing is how the code this generalizes shipped a San
        //    Antonio ZIP prefix into a St. Louis deployment; see
        //    `resolvePostalPattern`.
        classLabel: resolveLabel(this._labels, { class: placeClass, level: row.level }, { language: options.language }),
        postal: extractPostal(this._postalPattern, row.name, row.parent_name),
        bbox: rowBBox,
        source: row.source,
        rank,
        score: scoreOf(rank),
        // JSON-safe by construction: `geometry_ref.row` is parquet
        // `INT64`, so it decodes as a `BigInt`, and one `BigInt` anywhere
        // in the object graph makes `JSON.stringify(result)` *throw*. See
        // `projectGeometryRef`.
        geometryRef: projectGeometryRef(row.geometry_ref),
      });
    }
    ranked.sort(fuzzyByRow ? compareFuzzyRanked : compareRanked);

    // Result diversity (design doc §3.2 amendment, "Result diversity"):
    // collapse (nameNorm, country, level) duplicates to one row annotated
    // with `moreCount`, then cap at `maxPerGroup` rows per (country, level)
    // before the final slice to `limit` -- so a capped-out group makes room
    // for the next-ranked *distinct* group rather than just shrinking the
    // result count. This is what turns "eight identical Bag/IND/ADM4 rows"
    // into one "Bag (+7 more)" row, freeing up slots for Baghdad.
    const diversityOptions = { ...DEFAULT_DIVERSITY, ...this._options.diversity, ...options.diversity };
    const diversified = applyDiversity(ranked, diversityOptions);

    const limited = diversified.slice(0, limit);
    // Range-mode group cap (follow-up task 4, "range-mode query latency"):
    // `rows` carries its own `truncated` flag (set by `searchRangeIndex`/
    // `_searchRangeRowsFirstWave` below) when this query's candidate row
    // groups exceeded `RANGE_MAX_CANDIDATE_GROUPS` and were capped rather
    // than all fetched. Propagated onto the *returned* array -- not any
    // one row -- since it describes the completeness of the result set as
    // a whole, not any particular result. `undefined`/absent (every
    // full-load and prominent-only query, and any range query that never
    // hit the cap) leaves `limited.truncated` simply unset.
    if (rows.truncated) limited.truncated = true;
    return limited;
  }

  /**
   * Lazily build and cache a `feature_id -> name` map over the *entire*
   * full-loaded index, for `primaryName` resolution above when the
   * current query's own matched-rows slice doesn't happen to include an
   * alt row's primary (the common case: an alt spelling's own
   * `name_norm` rarely shares the query's prefix with its primary
   * name's). Only reachable in `'full'` load mode, where the whole index
   * is already resident in memory anyway -- this is one linear pass over
   * data already paid for, not a new fetch, and it is built at most once
   * per `load()` (cached on the handle itself), not once per query.
   * @returns {Map<string, string>|null}
   */
  _getFullIdToNameMap() {
    if (!this._full) return null;
    if (!this._full._idToNameMap) {
      const map = new Map();
      for (const row of this._full.rows) map.set(row.feature_id, row.name);
      this._full._idToNameMap = map;
    }
    return this._full._idToNameMap;
  }

  /**
   * Resolve `result`'s geometry and build its `Area` (design doc §1/§3.2).
   *
   * `resolution: 'display'` (the default) and `'full'` each fetch one
   * boundary file and return a complete `Area`. `resolution: 'both'`
   * returns as soon as the small display-simplified geometry is in hand
   * -- fast enough that a 500K-vertex ADM0 feature (e.g. Canada) no
   * longer blocks the main thread at all -- then, in the background,
   * fetches the full-resolution geometry and rebuilds just
   * `filterGeometry` from it (chunked/yielding decode + simplification,
   * so that background work never blocks the main thread either),
   * emitting `'area:upgraded'` with the result. `Area.geometry` (the
   * display variant) never changes during an upgrade -- **unless
   * `options.upgradeDisplay` (or `GeocoderOptions.geometry.upgradeDisplay`)
   * is `true`**, in which case the upgraded `Area` also swaps `geometry`
   * to the full-resolution geometry, keeping the pre-upgrade display
   * geometry available on `displayGeometry` for a consumer that wants to
   * revert. Default `false`; unset, behavior is identical to before this
   * option existed.
   *
   * Right before the background fetch starts, `'area:upgrading'` fires
   * with `{ result, area, estimate }` (`area` is the just-returned display
   * `Area`; `estimate` is `{ bytes?, vertices? }`, a cheap manifest-derived
   * guess, present only when the manifest declares enough to compute one
   * -- see `estimateUpgradeOf`). Call `cancelUpgrade()` any time before
   * `'area:upgraded'` fires to abort it and keep the display `Area`
   * exactly as it is; that fires `'area:upgrade-cancelled'` instead once
   * the abort is actually observed.
   *
   * A boundary level with no declared `display` file in the manifest
   * falls back to the `'full'` path for `'display'` and `'both'` alike --
   * there is nothing fast to show first (and therefore no
   * `'area:upgrading'`/`'area:upgraded'`/`cancelUpgrade()` either: there is
   * nothing pending to cancel).
   *
   * Calling `select()` again before a pending `'both'` upgrade has
   * finished supersedes it: the superseded fetch/decode/simplify is
   * aborted and its result (if any slips through before the abort is
   * observed) is dropped rather than emitted -- silently, same as always;
   * `'area:upgrade-cancelled'` is reserved for an explicit
   * `cancelUpgrade()` call, never for this.
   *
   * @param {import('./types.js').SearchResult} result
   * @param {import('./types.js').GeometryResolverOptions & { signal?: AbortSignal, upgradeDisplay?: boolean }} [options]
   */
  async select(result, options = {}) {
    // Supersede any previous pending background upgrade *before* awaiting
    // anything below, so a rapid double-select never races the two.
    const generation = this._selectGuard.next();
    this._pendingUpgrade = null;
    this._cancelledGeneration = null;

    await this.load(options.signal);
    const t0 = performance.now();
    const manifest = this._manifest;
    const entry = manifest.boundaries?.find((b) => b.level === result.level);
    if (!entry) {
      // **A gazetteer with no boundary file for this level is a normal,
      // shippable gazetteer, not a broken one** -- the `gazetteer`
      // extension exists precisely so a publisher can ship name search to
      // a bbox without producing any boundary file at all, and both
      // gazetteers published against it today (St. Louis, Bexar County)
      // declare zero. An address row has no polygon to resolve *in
      // principle*, not merely in this catalog: a parcel point is a point.
      //
      // So: build the `Area` from the bbox the index row already carries,
      // which is the complete answer for such a row, and keep throwing
      // only when there is not even that. Before this, `select()` threw
      // `GEOMETRY_NOT_FOUND` for every result from such a catalog, which
      // made the whole class of gazetteer unusable past `search()`.
      const area = this._bboxOnlyArea(result, manifest, resolveResolutionMode(options.resolution ?? this._options.geometry?.resolution, false));
      if (area) {
        const elapsedMs = performance.now() - t0;
        this._emitter.emit('select', { result, area, elapsedMs });
        return area;
      }
      throw new CngError(`No boundary file declared for level ${result.level}, and the result carries no usable bbox.`, 'GEOMETRY_NOT_FOUND', {
        context: { level: result.level },
      });
    }

    const requested = options.resolution ?? this._options.geometry?.resolution;
    const resolution = resolveResolutionMode(requested, Boolean(entry.display?.url));

    const onVersionSkew = options.onVersionSkew ?? this._onVersionSkew;
    const filterVertexCeiling = options.filterVertexCeiling ?? this._options.geometry?.filterVertexCeiling ?? 10_000;
    const displayVertexCeiling = options.displayVertexCeiling ?? this._options.geometry?.displayVertexCeiling ?? 200_000;
    const onWarning = (warning) => this._emitter.emit('warning', warning);

    // `maxSyncInputVertices`: opt in to @cngeo/spec's vertex-count guard on
    // every synchronous build below (fix history, "Canada ADM0 select()
    // blocks the main thread for ~24s" -- buildArea's filter-geometry pass
    // ran an O(m^2) search directly on the 68,973-vertex display geometry).
    // A build whose input is small enough simplifies for real, exactly as
    // before; one that isn't degrades straight to `filterGeometry: null`
    // (bboxes-only, design doc §1.3's `degradedToBbox`) instead of ever
    // running the slow search -- see `kickFilterOnlyUpgrade` below for how
    // that gap is closed without ever blocking the main thread.
    const buildSelectedArea = (geometry, bbox, variantKey, boundaryUrl, pendingUpgrade) =>
      buildArea({
        name: result.name,
        geometry,
        source: 'geocoder',
        features: [
          {
            featureId: result.featureId,
            name: result.name,
            level: result.level,
            country: result.country,
            bbox: bbox ?? result.bbox,
          },
        ],
        combine: 'single',
        geometryVariant: variantKey === 'display' ? 'display-simplified' : 'full',
        attribution: this._attribution,
        filterVertexCeiling,
        displayVertexCeiling,
        maxSyncInputVertices: MAX_SYNC_SIMPLIFY_VERTICES,
        provenanceExtra: {
          resolution,
          pendingUpgrade,
          geocoder: {
            indexUrl: this._manifestUrl,
            indexSource: manifest.source,
            indexVersion: manifest.index_version,
            catalogVersion: manifest.catalog_version,
            boundaryUrl,
            matchedName: result.name,
          },
        },
      });

    // Shared by the 'full' and 'display' branches below: when the
    // synchronous build above degraded `filterGeometry` to `null` (the
    // vertex-count guard tripped, or a genuine area-delta failure), kick a
    // *filter-only* background upgrade -- the async O(m log m) simplifier
    // (design doc task: "the main thread never blocks >50ms") run on the
    // geometry already in hand, no extra network fetch. This is the choice
    // documented in the task's item 2 for 'display'-only resolution
    // (rather than leaving it permanently bbox-degraded): 'display' is the
    // default resolution, so leaving every largeish selection's
    // filterGeometry bbox-only forever would be a correctness regression
    // for any `extract-core` consumer filtering against this Area, not
    // just a performance one. The same gap exists for 'full' resolution
    // (its input can be just as large), so it gets the identical fix. Mirrors
    // `_runUpgrade`'s cancellation/generation handling but skips
    // `resolveGeometry` entirely, since there is nothing new to fetch.
    const kickFilterOnlyUpgradeIfNeeded = (area, geometry) => {
      if (!area.provenance.pendingUpgrade) return area;
      const controller = new AbortController();
      this._selectGuard.attach(controller);
      this._runFilterOnlyUpgrade(result, geometry, area, generation, controller, {
        filterVertexCeiling,
        userSignal: options.signal,
      }).catch((err) => {
        if (!this._selectGuard.isCurrent(generation)) return; // superseded: silent
        if (err?.name === 'AbortError' || err?.code === 'CANCELLED') return;
        this._emitter.emit('error', err);
      });
      return area;
    };

    if (resolution === 'full') {
      const boundaryUrl = resolveManifestUrl(this._manifestUrl, entry.full.url);
      const { geometry, bbox } = await this._deps.resolveGeometry(result, boundaryUrl, manifest.catalog_version, this._fetch, onVersionSkew, onWarning, {
        decodeAsync: true,
        signal: options.signal,
        entry,
        footerBytes: initialFetchSizeOf(entry.full),
        handleCache: this._boundaryHandleCache,
      });
      let area = buildSelectedArea(geometry, bbox, 'full', boundaryUrl, false);
      if (area.filterGeometry === null) {
        area = { ...area, provenance: { ...area.provenance, pendingUpgrade: true } };
      }
      const elapsedMs = performance.now() - t0;
      this._emitter.emit('select', { result, area, elapsedMs });
      return kickFilterOnlyUpgradeIfNeeded(area, geometry);
    }

    if (resolution === 'display') {
      const boundaryUrl = resolveManifestUrl(this._manifestUrl, entry.display.url);
      const { geometry, bbox } = await this._deps.resolveGeometry(result, boundaryUrl, manifest.catalog_version, this._fetch, onVersionSkew, onWarning, {
        entry,
        footerBytes: initialFetchSizeOf(entry.display),
        handleCache: this._boundaryHandleCache,
      });
      let area = buildSelectedArea(geometry, bbox, 'display', boundaryUrl, false);
      if (area.filterGeometry === null) {
        area = { ...area, provenance: { ...area.provenance, pendingUpgrade: true } };
      }
      const elapsedMs = performance.now() - t0;
      this._emitter.emit('select', { result, area, elapsedMs });
      return kickFilterOnlyUpgradeIfNeeded(area, geometry);
    }

    // resolution === 'both': return the display Area immediately, then
    // upgrade filterGeometry from the full-resolution file in the background.
    const displayUrl = resolveManifestUrl(this._manifestUrl, entry.display.url);
    const { geometry: displayGeometry, bbox: displayBbox } = await this._deps.resolveGeometry(
      result,
      displayUrl,
      manifest.catalog_version,
      this._fetch,
      onVersionSkew,
      onWarning,
      { entry, footerBytes: initialFetchSizeOf(entry.display), handleCache: this._boundaryHandleCache },
    );
    const area = buildSelectedArea(displayGeometry, displayBbox, 'display', displayUrl, true);
    const elapsedMs = performance.now() - t0;
    this._emitter.emit('select', { result, area, elapsedMs });

    // `upgradeDisplay` (design doc §1.3/§3.2 amendment): default false,
    // which keeps every line below this exactly as it behaved before --
    // `Area.geometry` never changes during an upgrade. `true` is what the
    // "fetch higher-res vectors, then show them" demo flow opts into.
    const upgradeDisplay = Boolean(options.upgradeDisplay ?? this._options.geometry?.upgradeDisplay ?? false);

    const controller = new AbortController();
    this._selectGuard.attach(controller);
    this._pendingUpgrade = { generation, controller, result };
    // Emitted synchronously, right after 'select' and before the upgrade's
    // own fetch has done anything -- a listener sees "the background fetch
    // is starting" at the same point `select()`'s caller sees the display
    // Area, not some arbitrary moment later. `estimateUpgradeOf` is pure
    // manifest arithmetic (no I/O), so this costs nothing to compute here.
    this._emitter.emit('area:upgrading', { result, area, estimate: estimateUpgradeOf(entry) });
    this._runUpgrade(result, entry, manifest, area, generation, controller, {
      filterVertexCeiling,
      onVersionSkew,
      onWarning,
      userSignal: options.signal,
      upgradeDisplay,
    }).catch((err) => {
      if (this._pendingUpgrade?.generation === generation) this._pendingUpgrade = null;
      if (!this._selectGuard.isCurrent(generation)) return; // superseded: silent
      if (err?.name === 'AbortError' || err?.code === 'CANCELLED') {
        // Two different things abort this same controller: a superseding
        // select() (via GenerationGuard.next(), handled -- silently -- by
        // the isCurrent() check just above) and an explicit
        // cancelUpgrade() call, which is the only path that ever sets
        // `_cancelledGeneration`. Only the latter is user-facing.
        if (this._cancelledGeneration === generation) {
          this._cancelledGeneration = null;
          this._emitter.emit('area:upgrade-cancelled', { result, area });
        }
        return;
      }
      this._emitter.emit('error', err);
    });

    return area;
  }

  /**
   * Cancel the currently pending `resolution: 'both'` background upgrade,
   * if one is in flight (design doc §1.3/§3.2 amendment,
   * "upgradeDisplay"/cancellation). The `Area` already returned by
   * `select()` -- display geometry, and `geometry` itself when
   * `upgradeDisplay` was set -- is left exactly as it is: nothing is
   * un-done, because nothing was ever done to it; the background work is
   * simply stopped before it produces a result. Once the aborted
   * fetch/decode/simplify actually notices (at its next `await`
   * boundary), `'area:upgrade-cancelled'` fires with the Area unchanged.
   *
   * A no-op, returning `false`, when there is nothing pending: no
   * `select({ resolution: 'both' })` ever ran, its upgrade already
   * finished (`'area:upgraded'` already fired) or failed, a later
   * `select()` already superseded it, or `cancelUpgrade()` was already
   * called for it. Never throws.
   * @returns {boolean} true if a pending upgrade was found and aborted.
   */
  cancelUpgrade() {
    if (!this._pendingUpgrade) return false;
    this._cancelledGeneration = this._pendingUpgrade.generation;
    this._pendingUpgrade.controller.abort();
    this._pendingUpgrade = null;
    return true;
  }

  /**
   * Background half of `select({ resolution: 'both' })`: fetch the
   * full-resolution boundary, decode + simplify it off the synchronous
   * path (chunked/yielding throughout -- see `@cngeo/spec`'s
   * `wkbToGeoJsonAsync` / `simplifyToVertexCeilingAsync`), and emit
   * `'area:upgraded'` with a copy of `baseArea` whose `filterGeometry`
   * and `vertexCount.filter` now reflect the full-resolution geometry.
   * `baseArea.geometry` (the display variant) is never touched.
   * @param {import('./types.js').SearchResult} result
   * @param {object} entry
   * @param {object} manifest
   * @param {import('@cngeo/spec').Area} baseArea
   * @param {number} generation
   * @param {AbortController} controller
   * @param {{ filterVertexCeiling: number, onVersionSkew: 'error'|'warn'|'ignore', onWarning: Function, userSignal?: AbortSignal }} opts
   */
  async _runUpgrade(result, entry, manifest, baseArea, generation, controller, opts) {
    const t0 = performance.now();
    const abortSignal = controller.signal;
    const fullUrl = resolveManifestUrl(this._manifestUrl, entry.full.url);
    const { geometry: fullGeometry, bbox: fullBbox } = await this._deps.resolveGeometry(
      result,
      fullUrl,
      manifest.catalog_version,
      this._fetch,
      opts.onVersionSkew,
      opts.onWarning,
      { decodeAsync: true, signal: abortSignal, entry, footerBytes: initialFetchSizeOf(entry.full), handleCache: this._boundaryHandleCache },
    );
    opts.userSignal?.throwIfAborted();
    if (!this._selectGuard.isCurrent(generation)) return; // superseded while fetching

    const filterResult = await this._deps.simplifyToVertexCeilingAsync(fullGeometry, {
      vertexCeiling: opts.filterVertexCeiling,
      areaDeltaMaxRatio: 0.05,
      signal: abortSignal,
    });
    opts.userSignal?.throwIfAborted();
    if (!this._selectGuard.isCurrent(generation)) return; // superseded while simplifying

    const filterGeometry = filterResult.degradedToBbox ? null : filterResult.geometry;
    const upgraded = {
      ...baseArea,
      filterGeometry,
      vertexCount: { ...baseArea.vertexCount, filter: filterGeometry ? filterResult.outputVertices : 0 },
      provenance: {
        ...baseArea.provenance,
        resolution: 'full',
        pendingUpgrade: false,
        simplification: {
          method: filterResult.method,
          toleranceDeg: filterResult.toleranceDeg,
          inputVertices: filterResult.inputVertices,
          outputVertices: filterResult.outputVertices,
          areaDeltaRatio: filterResult.areaDeltaRatio,
          degradedToBbox: filterResult.degradedToBbox,
        },
      },
    };

    // `upgradeDisplay` (design doc §1.3/§3.2 amendment): swap the *visible*
    // geometry to full resolution too, not just filterGeometry. The
    // pre-upgrade display geometry is kept on `displayGeometry` -- a new,
    // additive `Area` field, see §1.2 -- so a consumer that wants to
    // revert ("keep the simplified outline") still has it without
    // re-fetching anything. bbox/bboxes/crossesAntimeridian are
    // recomputed from the full geometry via the same `computeBBoxes` a
    // normal `buildArea()` call uses, rather than reused from the display
    // variant -- a feature's real extent is defined by its full-resolution
    // geometry, and `filterGeometry` already gets a correctly-derived bbox
    // from that geometry everywhere else in this file (`buildSelectedArea`
    // for the 'full' resolution path). This never moves the map's camera
    // on its own: nothing in this class or `GeocoderControl`'s
    // `'area:upgraded'` handler calls `fit()` in response to an upgrade.
    if (opts.upgradeDisplay) {
      const { bbox, bboxes, crossesAntimeridian } = computeBBoxes(fullGeometry);
      upgraded.geometry = fullGeometry;
      upgraded.displayGeometry = baseArea.geometry;
      upgraded.bbox = fullBbox ?? bbox;
      upgraded.bboxes = bboxes;
      upgraded.crossesAntimeridian = crossesAntimeridian;
      upgraded.vertexCount = { ...upgraded.vertexCount, display: countVertices(fullGeometry) };
      upgraded.provenance = { ...upgraded.provenance, geometryVariant: 'full' };
    }

    if (this._pendingUpgrade?.generation === generation) this._pendingUpgrade = null;
    this._selectGuard.detach(controller);
    const elapsedMs = performance.now() - t0;
    this._emitter.emit('area:upgraded', { result, area: upgraded, elapsedMs });
  }

  /**
   * Filter-only background upgrade for the 'full' and 'display' resolution
   * paths (see `kickFilterOnlyUpgradeIfNeeded` in `select()`): same shape
   * as `_runUpgrade`, but there is no boundary file to fetch -- `geometry`
   * is whatever `select()` already resolved (the full-resolution geometry
   * for 'full', the display-simplified geometry for 'display') -- so this
   * goes straight to the async simplifier. Used only when the synchronous
   * build's vertex-count guard (or a genuine area-delta failure) left
   * `filterGeometry: null`.
   * @param {import('./types.js').SearchResult} result
   * @param {GeoJSON.Polygon|GeoJSON.MultiPolygon} geometry the geometry to re-simplify (already in hand).
   * @param {import('@cngeo/spec').Area} baseArea
   * @param {number} generation
   * @param {AbortController} controller
   * @param {{ filterVertexCeiling: number, userSignal?: AbortSignal }} opts
   */
  async _runFilterOnlyUpgrade(result, geometry, baseArea, generation, controller, opts) {
    const t0 = performance.now();
    const abortSignal = controller.signal;

    const filterResult = await this._deps.simplifyToVertexCeilingAsync(geometry, {
      vertexCeiling: opts.filterVertexCeiling,
      areaDeltaMaxRatio: 0.05,
      signal: abortSignal,
    });
    opts.userSignal?.throwIfAborted();
    if (!this._selectGuard.isCurrent(generation)) return; // superseded while simplifying

    const filterGeometry = filterResult.degradedToBbox ? null : filterResult.geometry;
    const upgraded = {
      ...baseArea,
      filterGeometry,
      vertexCount: { ...baseArea.vertexCount, filter: filterGeometry ? filterResult.outputVertices : 0 },
      provenance: {
        ...baseArea.provenance,
        pendingUpgrade: false,
        simplification: {
          method: filterResult.method,
          toleranceDeg: filterResult.toleranceDeg,
          inputVertices: filterResult.inputVertices,
          outputVertices: filterResult.outputVertices,
          areaDeltaRatio: filterResult.areaDeltaRatio,
          degradedToBbox: filterResult.degradedToBbox,
        },
      },
    };
    this._selectGuard.detach(controller);
    const elapsedMs = performance.now() - t0;
    this._emitter.emit('area:upgraded', { result, area: upgraded, elapsedMs });
  }

  /**
   * @template {keyof import('./types.js').GeocoderEvents} K
   * @param {K} event
   * @param {(payload: import('./types.js').GeocoderEvents[K]) => void} handler
   */
  on(event, handler) {
    return this._emitter.on(event, handler);
  }

  close() {
    this._searchGeneration++; // invalidate any in-flight search
    this._selectGuard.cancelAll(); // invalidate/cancel any pending background upgrade
    this._pendingUpgrade = null;
    this._cancelledGeneration = null;
    this._full = null;
    this._range = null;
    this._manifest = null;
    this._loadPromise = null;
    this._hasProminent = false;
    this._prominentFull = null;
    this._mainReady = false;
    this._mainReadyPromise = null;
    this._boundaryHandleCache = new Map();
    this._footerPrefetchStarted = false;
    this._rangeCompletionPromise = null;
    this._rangeReopen = null;
    this._planningSource = undefined;
    this._planningStale = false;
    this._replanPromise = null;
    // Candidate C's vocabulary is in-memory index-derived state -- 0.24 MiB
    // on Bexar, 1.5 MiB on St. Louis, tens of MiB on an Overture-shaped
    // catalog -- so `close()`'s documented "drops the in-memory index"
    // covers it (review finding I4). Aborting first means an in-flight
    // fetch cannot resolve into the fields this clears: the shared
    // promise lands in `_loadVocabulary`'s `AbortError` branch, which
    // resolves `null` without latching `'absent'` and without warning, so
    // a later `load()` is free to try again. `_vocabState` goes back to
    // `'absent'` rather than `'unloaded'` because `_doLoad` rewrites it
    // from the next manifest, and until then there is no URL to load.
    this._vocabAbort?.abort();
    this._vocabAbort = null;
    this._vocabPromise = null;
    this._vocabUrl = null;
    this._vocabState = 'absent';
    this._vocab = null;
    this._setState('idle');
  }
}
