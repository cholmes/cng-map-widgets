// @cngeo/upload-core -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value. See `@cngeo/spec`'s `types.js` for why this
// file exists at all; the shapes here are read off `buildUploadResult`,
// `repairFeatures` and `geoJsonReader`.

/**
 * A reader for one file format: the seam `registerReader()` exists for.
 *
 * Core registers GeoJSON and nothing else, so a host that wants shapefile
 * or GeoPackage upload hands in its own rather than making this package
 * depend on a parser. `read()` is loose on purpose: it may return bare
 * geometries as well as features, and the repair pass accepts both.
 *
 * The resolved key is `features`, which `areaFromFile` destructures and
 * renames (`const { features: rawFeatures, declaredCrs } = await
 * reader.read(...)`). A reader that resolves `{ rawFeatures }` instead
 * hands over `undefined` and fails as `AREA_EMPTY`, which names nothing
 * about the real mistake -- so the key matters more than its looseness.
 * @typedef {{
 *   id: string,
 *   extensions: string[],
 *   mediaTypes: string[],
 *   read: (file: File, signal?: AbortSignal) => Promise<{
 *     features: unknown[],
 *     declaredCrs?: string|null,
 *   }>,
 * }} GeometryReader
 */

/**
 * One repair the pipeline made, with how many times it applied.
 *
 * These are reported, never silent: a ring this package closed or a
 * coordinate it clamped is a difference between what the user handed over
 * and what gets filtered, and they are entitled to see it.
 * @typedef {{
 *   kind: 'dropped-non-areal'|'closed-ring'|'rewound-ring'|'dropped-empty'
 *       |'dropped-z'|'clamped-coordinate'|'deduped-points'|'dropped-feature',
 *   count: number,
 *   types?: string[],
 *   axis?: 'lon'|'lat',
 *   reason?: string,
 * }} AreaRepair
 */

/**
 * Something worth telling the user about an upload that still succeeded.
 *
 * `degraded-to-bbox` is the one that changes results rather than
 * presentation: the area's `filterGeometry` is null, so filtering falls
 * back to the bounding boxes.
 * @typedef {{
 *   code: 'repaired'|'overlapping-features'|'simplified'|'degraded-to-bbox'|'assumed-4326',
 *   count?: number,
 *   detail?: unknown,
 *   declared?: string|null,
 *   repairs?: AreaRepair[],
 * }} UploadWarning
 */

/**
 * How to read an upload.
 *
 * `onForeignCrs` defaults to `'reject'`: a file declaring a CRS that is not
 * lon/lat fails rather than being silently reinterpreted. `'assume-4326'`
 * opts into the reinterpretation and records it as a warning.
 * `unionMode: 'dissolve'` additionally requires `dissolver`, since this
 * package ships no geometry engine.
 * @typedef {{
 *   maxFeatures?: number,
 *   maxBytes?: number,
 *   onForeignCrs?: 'reject'|'assume-4326',
 *   unionMode?: 'single'|'collect'|'dissolve',
 *   dissolver?: (geometries: import('@cngeo/spec').AreaGeometry[]) => import('@cngeo/spec').AreaGeometry,
 *   filterVertexCeiling?: number,
 *   signal?: AbortSignal,
 * }} UploadOptions
 */

/**
 * An uploaded file as an `Area`, plus what the reader had to say about it.
 *
 * Always report `warnings`. An `Area` from here is interchangeable with one
 * from a gazetteer -- nothing downstream branches on where it came from.
 * @typedef {{
 *   area: import('@cngeo/spec').Area,
 *   warnings: UploadWarning[],
 * }} UploadResult
 */

/** Removes a listener that `attachDropTarget` installed. @typedef {() => void} Unsubscribe */

export {};
