// @cngeo/extract-core -- the `cng-pqidx/1.0` reader/writer lives in
// @cngeo/spec, which is where the pqidx reader that tools and tests import
// belongs (it is pure, browser-safe, and @cngeo/spec is the package every
// other one already depends on). This file is kept as a re-export so every
// existing internal import (`./parquet-index.js` from `parquet-io.js`,
// `index.js`, and the test helpers/fixtures under `test/`) keeps working
// unchanged. extract-core already depends on @cngeo/spec ("0.6.0"), so this
// adds no new dependency edge.
export {
  INDEX_SPEC,
  INDEX_SPEC_1_1,
  specVersionFor,
  widenedBound,
  ParquetIndexError,
  parseParquetIndex,
  metadataFromIndex,
  indexCovers,
  coverageMisses,
  indexFromMetadata,
  jsonableStat,
} from '@cngeo/spec';
