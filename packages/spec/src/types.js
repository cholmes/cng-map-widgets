// @cngeo/spec -- the shared type contracts, as JSDoc typedefs.
//
// This file declares no runtime value and exports no binding: it exists so
// that `import('./types.js').Area` -- which 160 annotations across ten
// packages already said -- resolves to something. Before it, every one of
// those pointed at a file that did not exist, so the whole type layer was
// decorative: a TypeScript consumer importing `Area` got nothing, and a
// documentation generator could not follow a single signature.
//
// The shapes here are read off the code that builds and validates them
// (`buildArea`/`validateArea` for `Area`, `conditionToPredicate` and
// `evaluatePredicate` for `Predicate`), not invented from the prose. Where
// the two could drift, the runtime is what is right and this file is what
// is wrong.

/**
 * A bounding box as `[west, south, east, north]` in lon/lat degrees.
 *
 * SIGNED: `west > east` means the box wraps the antimeridian, so arithmetic
 * like `east - west` is wrong for Fiji and Russia. Use `Area.bboxes`, which
 * is split so that every entry has `west <= east`.
 * @typedef {[number, number, number, number]} BBox
 */

/**
 * What a filter does with the area's geometry.
 *
 * `'bbox'` tests each row against the box alone; `'intersects'` (the
 * default downstream) tests the row's own geometry; `'clip'` is accepted by
 * the spec and refused by this build with `FILTER_REQUIRES_ENGINE`.
 * @typedef {{ mode?: 'bbox'|'intersects'|'clip' }} SpatialFilter
 */

/**
 * A half-open-by-default window on a time column.
 *
 * `start`/`end` are ISO 8601. A value with no zone is read as UTC, never in
 * the reader's own zone. `column` names the column when the dataset does not
 * declare one. `closed` spells which ends are inclusive.
 * @typedef {{
 *   column?: string,
 *   start?: string|null,
 *   end?: string|null,
 *   closed?: '[)'|'[]'|'()'|'(]',
 * }} TimeFilter
 */

/**
 * Which columns reach the output.
 *
 * `include` is a whitelist and `exclude` a blacklist; the geometry column is
 * added back unless `dropGeometry` is set. `includeBbox` adds the covering's
 * columns, and is a no-op when the dataset's covering is `{ kind: 'none' }`.
 * @typedef {{
 *   include?: string[],
 *   exclude?: string[],
 *   dropGeometry?: boolean,
 *   includeBbox?: boolean,
 * }} ColumnProjection
 */

/**
 * How a table's per-row bounding box can be read, for pruning.
 *
 * `'struct'` names a plain struct column with `xmin`/`ymin`/`xmax`/`ymax`
 * members. `'none'` means there is no readable covering -- which no longer
 * implies a full scan, since a GeoParquet 2.0 geometry column carries
 * per-row-group statistics in the footer instead.
 * @typedef {{ kind: 'struct'|'none', column?: string }} BboxCovering
 */

/**
 * One node of the predicate tree the engine evaluates and pushes down.
 *
 * A leaf carries `col` and an `op`; `and`/`or` carry `args`, and `not`
 * carries `arg`. This is the one predicate vocabulary in the system: a typed
 * query panel compiles to it, a published CQL2 selection rule parses to it,
 * and both `evaluatePredicate` and the row-group pruner read it.
 * @typedef {{
 *   col?: string,
 *   op: '='|'!='|'<'|'<='|'>'|'>='|'is_null'|'is_not_null'|'in'|'not_in'
 *      |'between'|'like'|'ilike'|'not_like'|'and'|'or'|'not',
 *   value?: unknown,
 *   args?: Predicate[],
 *   arg?: Predicate,
 * }} Predicate
 */

/**
 * A request to narrow a dataset: `cng-filter/1.0`. Plain JSON.
 *
 * `area` is either an inline `AreaDocument` or `{ ref: 'area' }`, deferring
 * to the `Area` passed at call time.
 * @typedef {{
 *   spec?: 'cng-filter/1.0',
 *   area?: Area|{ ref: 'area' }|null,
 *   spatial?: SpatialFilter,
 *   time?: TimeFilter,
 *   where?: Predicate[],
 *   whereSql?: string,
 *   columns?: ColumnProjection,
 *   limit?: number|null,
 * }} FilterSpec
 */

/**
 * What simplification did to the filter geometry, when it ran.
 *
 * `degradedToBbox` is the case worth surfacing: the ring could not be
 * brought under the vertex ceiling within `areaDeltaMaxRatio`, so
 * `Area.filterGeometry` is null and filtering falls back to the boxes.
 * @typedef {{
 *   method: string,
 *   toleranceDeg: number,
 *   inputVertices: number,
 *   outputVertices: number,
 *   areaDeltaRatio: number,
 *   degradedToBbox: boolean,
 * }} AreaSimplification
 */

/**
 * Where a place is: the one object every widget here emits or consumes.
 *
 * Everything a consumer needs is already on it -- compute nothing. Two
 * fields are the usual traps. `bbox` is SIGNED and may wrap; do spatial
 * arithmetic on `bboxes`, which never does. And `filterGeometry` can be
 * `null`, a real state rather than an error (see `AreaSimplification`), so
 * dereferencing `.coordinates` crashes on exactly the big countries people
 * search for first.
 *
 * `provenance` carries extra keys a producer adds -- `bboxOnly` and
 * `interpolated` from an address gazetteer, for instance -- which is why it
 * is open rather than sealed.
 * @typedef {{
 *   type: 'Area',
 *   version: number,
 *   id: string,
 *   name: string,
 *   crs: 'EPSG:4326',
 *   bbox: BBox,
 *   bboxes: BBox[],
 *   crossesAntimeridian: boolean,
 *   geometry: AreaGeometry,
 *   displayGeometry?: AreaGeometry,
 *   filterGeometry: AreaGeometry|null,
 *   vertexCount: { display: number, filter: number },
 *   provenance: {
 *     source: 'geocoder'|'upload'|'draw'|'edited',
 *     createdAt: string,
 *     features: Array<Record<string, unknown>>,
 *     combine: 'single'|'collect'|'dissolve',
 *     geometryVariant: 'full'|'display-simplified'|'unknown',
 *     simplification?: AreaSimplification,
 *     attribution: AreaAttribution[],
 *     [key: string]: unknown,
 *   },
 * }} Area
 */

/** @typedef {import('./area.js').AreaGeometry} AreaGeometry */
/** @typedef {import('./area.js').AreaAttribution} AreaAttribution */

export {};
