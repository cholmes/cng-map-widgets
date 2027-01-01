// @cngeo/geocoder-core -- public entry point.
//
// Same packaging deviation as @cngeo/spec (see its index.js): plain ESM +
// JSDoc, no build step, for this experiment phase. hyparquet itself is
// still externalized to a pinned, exact CDN URL (design doc §4.2) via
// ./cdn.js -- that part of the design is honored even without a bundler.

// The type contracts, re-exported so a consumer can name them. A JSDoc
// typedef is module-scoped: without these lines a cross-package
// annotation naming one resolves to nothing.
/** @typedef {import('./types.js').SearchResult} SearchResult */
/** @typedef {import('./types.js').SearchOptions} SearchOptions */
/** @typedef {import('./types.js').SearchRank} SearchRank */
/** @typedef {import('./types.js').Interpolation} Interpolation */
/** @typedef {import('./types.js').GeocoderOptions} GeocoderOptions */
/** @typedef {import('./types.js').GeocoderEvents} GeocoderEvents */
/** @typedef {import('./types.js').IndexInfo} IndexInfo */
/** @typedef {import('./types.js').GeometryResolverOptions} GeometryResolverOptions */

export { CONTRACT_COLUMNS } from './types.js';
export { Geocoder, DEFAULT_INDEX_URL, VERSION, resolveResolutionMode } from './geocoder.js';
export { resolveJoinKey, geometryRefRowRange, firstMatch, resolveGeometry, openBoundaryFile } from './geometry-resolver.js';
export { CDN, loadHyparquet, setHyparquetModules, clearHyparquetModules } from './cdn.js';
export {
  jaroSimilarity,
  jaroWinklerSimilarity,
  similarityUpperBound,
  scoreFuzzyCandidate,
  fuzzyScan,
  fuzzyScanAsync,
  resolveFuzzyOptions,
  DEFAULT_FUZZY_MIN_SIMILARITY,
  DEFAULT_FUZZY_MIN_QUERY_LENGTH,
} from './fuzzy.js';
export {
  compareRanked,
  compareFuzzyRanked,
  rankFuzzyRow,
  classifyMatch,
  computeViewportRank,
  rankRow,
  scoreOf,
  applyDiversity,
  dedupeByNameCountryLevel,
  capPerCountryLevelGroup,
  MATCH_CLASS_RANK,
  VIEWPORT_RANK,
  DEFAULT_EXACT_LEVEL_PROMOTION,
  DEFAULT_ALT_LEVEL_DEMOTION,
  DEFAULT_DIVERSITY,
  MAX_COLLAPSED_ROWS,
} from './ranking.js';
export {
  prefixRange,
  findCandidateGroups,
  selectCandidateGroups,
  footerLevelBounds,
  POPULATION_THRESHOLD,
  searchRangeIndex,
  readRangeGroup,
  createGroupCache,
  DEFAULT_RANGE_GROUP_CONCURRENCY,
  DEFAULT_RANGE_MAX_CANDIDATE_GROUPS,
  DEFAULT_GROUP_CACHE_SIZE,
} from './index-loader.js';
export {
  BUILT_IN_ALIAS_TABLES,
  DEFAULT_RANGE_ENCODING,
  resolveAliasTable,
  resolveRangeEncoding,
  resolvePostalPattern,
  resolveLabel,
  directionalTokens,
  foldTokens,
  expandAddressVariants,
  directionalVariants,
  relaxTrailingTokens,
  streetSuffixSet,
  splitTrailingSuffix,
  continuesWithSuffix,
  parseAddressQuery,
  parseRangeName,
  parseRangeRow,
  rangeCovers,
  effectiveRangeParity,
  candidateRangeLows,
  rangeFraction,
  interpolateInBbox,
  interpolatedName,
  extractPostal,
  columnPostal,
  looksLikeAddress,
} from './address.js';
export {
  findRangeMatches,
  addressQueryVariants,
  DEFAULT_ADDRESS_MAX_GROUPS,
  DEFAULT_ADDRESS_STAGES,
} from './address-search.js';
export { GenerationGuard } from './generation-guard.js';
