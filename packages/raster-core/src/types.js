// @cngeo/raster-core -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value. See `@cngeo/spec`'s `types.js` for why this
// file exists; the shape here is read off `plan.js`'s pruning narration.
//
// This package does not depend on `@cngeo/extract-core` (it reads GeoTIFF
// tiles, not Parquet row groups), so even though its `PruneStage` happens
// to share `stage`/`before`/`after`/`basis` with extract-core's own, it is
// its own typedef here rather than a cross-package re-export: the two
// pruning cascades prune different things (overview levels, tile windows,
// bands -- never row groups) and there is no runtime edge between the
// packages to hang a type-only one off.

/**
 * One stage of the raster read plan's pruning narration (the counterpart
 * of `@cngeo/extract-core`'s `PruneStage`, for `Estimate.prune`-style
 * output over a GeoTIFF instead of a Parquet dataset). `before`/`after`
 * count whatever this stage narrows -- pixels for `'overview'`/`'window'`,
 * tiles for `'tile'`, bands for `'band'` -- and `basis` is the short human
 * text explaining why.
 * @typedef {{ stage: 'overview'|'window'|'tile'|'band', before: number, after: number, basis: string }} PruneStage
 */

export {};
