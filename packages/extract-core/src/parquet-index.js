// @cngeo/extract-core -- the `cng-pqidx/1.0` reader/writer now lives in
// @cngeo/spec (task 7 of the gazetteer-sidecars work: geocoder-core's only
// runtime dependency is @cngeo/spec, and a later sidecar reader there needs
// this module without pulling in extract-core). This file is kept as a
// re-export so every existing internal import (`./parquet-index.js` from
// `parquet-io.js`, `index.js`, and the test helpers/fixtures under
// `test/`) keeps working unchanged. extract-core already depends on
// @cngeo/spec ("0.6.0"), so this adds no new dependency edge.
export { INDEX_SPEC, ParquetIndexError, parseParquetIndex, metadataFromIndex, indexCovers, coverageMisses, indexFromMetadata, jsonableStat } from '@cngeo/spec';
