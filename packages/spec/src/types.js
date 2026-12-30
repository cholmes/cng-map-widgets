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
 * What a filter does with the area's geometry.
 *
 * `'bbox'` tests each row against the box alone; `'intersects'` (the
 * default downstream) tests the row's own geometry; `'clip'` is accepted by
 * the spec and refused by this build with `FILTER_REQUIRES_ENGINE`.
 * `includeBboxTouch` is forwarded to `rowMatchesArea`, which reads it to
 * decide whether a row whose bbox only touches the area's edge counts.
 * @typedef {{ mode?: 'bbox'|'intersects'|'clip', includeBboxTouch?: boolean }} SpatialFilter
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
 * How a table's per-row(-group) bounding box can be read, for pruning.
 *
 * Four kinds, all four of which this package's own `conditions.js` reads:
 * `'struct'` names a struct column (`fields` renames its members from the
 * `xmin`/`ymin`/`xmax`/`ymax` default); `'columns'` names four separate
 * top-level columns; `'native'` means the geometry column itself carries
 * per-row-group bounds in the Parquet footer (GeoParquet 2.0's native
 * `GEOMETRY` logical type); `'none'` means there is no readable covering,
 * which no longer implies a full scan now that the native-statistics
 * fallback exists. `bboxWithin` builds SQL from the first two, and
 * `compileConditions` refuses `within` on the other two
 * (`'no-bbox-covering'`).
 *
 * `@cngeo/extract-core` re-exports this rather than declaring its own: its
 * `deriveCovering` is what PRODUCES the `'columns'` kind, and
 * `queryCopy` hands the result straight back to `compileConditions` here,
 * so the two must be the same type or the round trip does not typecheck.
 * @typedef {{
 *   kind: 'struct',
 *   column: string,
 *   fields?: { xmin: string, ymin: string, xmax: string, ymax: string },
 * } | {
 *   kind: 'columns',
 *   xmin: string, ymin: string, xmax: string, ymax: string,
 * } | {
 *   kind: 'native',
 *   column: string,
 * } | {
 *   kind: 'none',
 * }} BboxCovering
 */

/**
 * One node of the predicate tree the engine evaluates and pushes down.
 *
 * A leaf carries `col` and an `op`; `and`/`or` carry `args`, and `not`
 * carries `arg`. This is the one predicate vocabulary in the system: a typed
 * query panel compiles to it, a published CQL2 selection rule parses to it,
 * and both `evaluatePredicate` and the row-group pruner read it.
 *
 * The operand lives in a different field per `op`, which is the trap here:
 * the comparisons and `like` family carry `value`, but `in`/`not_in` carry
 * `values` (an array) and `between` carries `low`/`high`. Putting an `in`
 * list on `value` makes `evaluatePredicate` throw on `predicate.values`
 * and the pruner match nothing -- see `cql2.js`'s parser, which is what
 * emits these, and `predicate.js`'s evaluator, which is what reads them.
 * `is_null`/`is_not_null` carry no operand at all.
 * @typedef {{
 *   col?: string,
 *   op: '='|'!='|'<'|'<='|'>'|'>='|'is_null'|'is_not_null'|'in'|'not_in'
 *      |'between'|'like'|'ilike'|'not_like'|'and'|'or'|'not',
 *   value?: unknown,
 *   values?: (string|number|boolean|null)[],
 *   low?: string|number,
 *   high?: string|number,
 *   args?: Predicate[],
 *   arg?: Predicate,
 * }} Predicate
 */

/**
 * A request to narrow a dataset: `cng-filter/1.0`. Plain JSON.
 *
 * `area` is either an inline `AreaDocument` -- the WIRE form, a GeoJSON
 * Feature, which `downloadRequest` passes through `fromAreaDocument` --
 * or `{ ref: 'area' }`, deferring to the `Area` passed at call time. It is
 * not an `Area`: handing a live `Area` over yields an object with no
 * `bboxes` and an `AREA_EMPTY` refusal.
 *
 * `partitions` is the explicit per-key escape hatch (design doc §2.2),
 * read by `@cngeo/extract-core`'s partition pruning cascade; its values
 * are that package's `PartitionValueFilter`, which this package has no
 * need to name.
 * @typedef {{
 *   spec?: 'cng-filter/1.0',
 *   area?: AreaDocument|{ ref: 'area' }|null,
 *   spatial?: SpatialFilter,
 *   time?: TimeFilter,
 *   where?: Predicate[],
 *   whereSql?: string,
 *   columns?: ColumnProjection,
 *   partitions?: Record<string, unknown>,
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

/**
 * An `Area` in its wire form: a GeoJSON `Feature` whose extras live under
 * namespaced `area:*` properties, snake_cased (design doc §1.6). This is
 * what `toAreaDocument` writes and `fromAreaDocument` validates on the way
 * back in -- and what opens unchanged in geojson.io, QGIS and `ogr2ogr`,
 * which is the whole point of the shape.
 * @typedef {{
 *   type: 'Feature',
 *   bbox: BBox,
 *   geometry: AreaGeometry,
 *   properties: Record<string, unknown>,
 * }} AreaDocument
 */

/** @typedef {import('./bbox.js').BBox} BBox */
/** @typedef {import('./area.js').AreaGeometry} AreaGeometry */
/** @typedef {import('./area.js').AreaAttribution} AreaAttribution */

export {};
