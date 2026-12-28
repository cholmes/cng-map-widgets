// The external-validator runner, shared with @cngeo/format-gpkg's tests
// rather than copied: both packages validate their output with the same
// ogrinfo/ogr2ogr/duckdb, and both need a failure to carry the tool's own
// stderr. See that file for why `execFileSync` alone is not enough.
//
// Re-exported here so each package's tests keep importing their helpers
// from `./helpers/`, the convention everywhere else in this repo.

export { runTool, hasTool } from '../../../format-gpkg/test/helpers/run-tool.js';
