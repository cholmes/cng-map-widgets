// @cngeo/extract-core -- the working copy: rows a reader has already paid
// for, held in memory, so that filtering, sorting and narrowing the extent
// cost nothing and answer exactly.
//
// WHY HERE. A copy is data, not map. The two things it must do -- test a row
// against a predicate and test a row against an area -- already live in this
// package, in `predicate.js` and `spatial.js`, and a copy that re-implemented
// either would be a second evaluator with its own null rules and its own
// answer to the same question. §3.1's package-grain rule settles the rest:
// new code grows an existing package.
//
// PROVENANCE. portolan-sdi/portolan-browser PR #201's `workingCopy.js`,
// framework-free and with one abstraction that PR does not have: the browser
// hard-codes the GeoParquet reader and builds the same structure by hand on
// the Iceberg path. Here a format provides a `CopySource` (below) and
// `fillWorkingCopy` is the only function in the file that awaits anything.
//
// WHAT A COPY PROMISES, AND WHAT IT DOES NOT. `provenance` is the whole
// honesty surface: `complete` says whether what is held is everything the
// definition selects, `scope` says what kind of thing it is, `reason` says
// it in a sentence, and `byteLimited`/`rowLimited` say which rail stopped a
// short read. A count taken from a copy is exact -- the copy is the
// denominator -- which is precisely why an incomplete copy must never claim
// to cover a question it merely contains: see `coversBbox`.

import { CngError, CancelledError, compileConditions, columnKind } from '@cngeo/spec';
import { evaluateWhere, columnsUsedByWhere, compareBigIntToNumber } from './predicate.js';
import { rowMatchesArea, bboxIntersectsAny, pointInGeometry, geometriesIntersect } from './spatial.js';
import { bboxOfAnyGeometry } from './wkb-geometry.js';

/** @typedef {import('@cngeo/spec').BBox} BBox */
/** @typedef {import('@cngeo/spec').Area} Area */

/**
 * @typedef {object} CopySource    What a format must provide to fill a copy.
 * @property {string} id           For provenance: 'iceberg' | 'geoparquet' | …
 * @property {() => Promise<{ columns: { name: string, type?: unknown, kind?: string }[], geometryColumn: string, crs?: string, totalRows?: number|null, totalRowsExact?: boolean }>} describe
 * @property {(req: CopyRequest) => Promise<CopyReadResult>} read
 */

/**
 * @typedef {object} CopyRequest
 * @property {CopyDefinition} definition
 * @property {number} budget       Decoded bytes the caller is willing to hold.
 * @property {number} maxRows
 * @property {AbortSignal} [signal]
 * @property {(batch: CopyBatch) => Promise<boolean>} onBatch  Resolves `false` to ask the read to stop short.
 * @property {unknown} [startCursor]
 */

/**
 * @typedef {object} CopyBatch
 * @property {Record<string, unknown>[]} rows        Geometry stripped out.
 * @property {(object|null)[]} geometries           lon/lat GeoJSON, parallel to `rows`.
 */

/**
 * @typedef {object} CopyReadResult
 * @property {boolean} complete
 * @property {unknown} [cursor]
 * @property {number|null} [totalRows]
 * @property {boolean} [totalRowsExact]
 * @property {string} [reason]
 * @property {boolean} [byteLimited]
 * @property {boolean} [rowLimited]
 * @property {number} [bytes]
 */

/** Hold the whole copy under this many decoded bytes. */
export const COPY_BYTES = 50 * 1024 * 1024;
/** The hard ceiling: no caller's `budget` is honoured above it. */
export const COPY_MAX_BYTES = 256 * 1024 * 1024;
/** The row rail: as many rows as one keystroke can filter without a stutter. */
export const COPY_MAX_ROWS = 500_000;

/** Everything the definition selects is held. */
export const SCOPE_ENTIRE = 'entire';
/** Part of a table, and the reader can see the boundary of the part. */
export const SCOPE_SUBSET = 'subset';
/** Part of a table, with nothing to show for the boundary and nothing to promise. */
export const SCOPE_SAMPLE = 'sample';

/** The question lies wholly within what the copy holds, and the copy is complete. */
export const COVERS_INSIDE = 'inside';
/** The question overlaps what the copy holds, but the copy cannot answer it alone. */
export const COVERS_PARTIAL = 'partial';
/** The question lies wholly outside what the copy holds. */
export const COVERS_OUTSIDE = 'outside';

const SCOPES = new Set([SCOPE_ENTIRE, SCOPE_SUBSET, SCOPE_SAMPLE]);

/** How far inside its own edge a box is tested. See `boxInsideGeometry`. */
const EDGE_EPSILON = 1e-9;

// How many rows' worth of bbox a fresh array starts with. Small enough that a
// copy of ten rows is not a 32 KiB allocation, big enough that the doubling
// below runs a handful of times rather than a thousand.
const BBOX_INITIAL_ROWS = 64;

function throwIfAborted(signal) {
  if (signal?.aborted) throw new CancelledError('Working copy fill cancelled.');
}

/* ------------------------------------------------------------------ *
 * The definition: what the copy is a copy OF.
 * ------------------------------------------------------------------ */

/**
 * The query a copy was taken under: one area and a condition list. Frozen,
 * because it is the thing `provenance` makes claims about -- a definition
 * that changed after the fill would make every claim unverifiable.
 *
 * ONE area, not a list. Two drawn areas is not something a reader can see on
 * a map, and `FilterSpec` carries one.
 *
 * @param {{ area?: Area|null, conditions?: readonly object[] }} [input]
 * @returns {CopyDefinition}
 */
export function createCopyDefinition(input = {}) {
  const area = input.area ?? null;
  if (area && (area.type !== 'Area' || !Array.isArray(area.bboxes))) {
    throw new CngError('A copy definition\'s `area` must be an Area.', 'COPY_INVALID', {
      context: { field: 'area' },
    });
  }
  const conditions = Object.freeze([...(input.conditions ?? [])]);
  return Object.freeze({ area, conditions });
}

/**
 * @typedef {{ area: Area|null, conditions: readonly object[] }} CopyDefinition
 */

/** Does this definition narrow anything at all? @param {CopyDefinition|null|undefined} definition */
export function definitionIsEmpty(definition) {
  if (!definition) return true;
  if (definition.area) return false;
  return (definition.conditions ?? []).length === 0;
}

/**
 * The definition's own box, signed exactly as `Area.bbox` is (`west > east`
 * means it wraps), or null when nothing bounds it. For arithmetic use
 * `definition.area.bboxes`, never this -- pitfall 6.
 * @param {CopyDefinition|null|undefined} definition
 * @returns {BBox|null}
 */
export function definitionBbox(definition) {
  return definition?.area?.bbox ?? null;
}

/* ------------------------------------------------------------------ *
 * The copy itself.
 * ------------------------------------------------------------------ */

/**
 * An empty copy. `rows` and `geometries` are parallel arrays; `bboxes` is a
 * flat `Float64Array`, four lon/lat numbers per row, so that a filter over
 * 100,000 rows touches one contiguous buffer instead of 100,000 objects.
 *
 * **`bboxes.length / 4` is CAPACITY, never the row count.** The count is
 * `rows.length`. Reading the array's length as a count walks whatever the
 * last doubling left spare, which is zeros -- a box at 0/0 that matches a
 * view of the Gulf of Guinea and nothing else, i.e. a bug nobody sees until
 * someone looks there.
 *
 * A row with no geometry carries NaN in all four slots, which fails every
 * overlap test in `spatial.js` rather than matching everything (every
 * comparison against NaN is false, including `<=`). That is load-bearing:
 * zeros would have put it at 0/0.
 *
 * @param {{ definition?: CopyDefinition|null, columns?: readonly object[], geometryColumn?: string|null, crs?: string|null, provenance?: object|null }} [input]
 */
export function createWorkingCopy(input = {}) {
  return {
    definition: input.definition ?? createCopyDefinition(),
    columns: Object.freeze([...(input.columns ?? [])]),
    geometryColumn: input.geometryColumn ?? null,
    crs: input.crs ?? null,
    provenance: input.provenance ?? null,
    /** @type {Record<string, unknown>[]} */
    rows: [],
    /** @type {(object|null)[]} */
    geometries: [],
    bboxes: new Float64Array(0),
  };
}

/**
 * Append a batch and return a NEW WRAPPER over the SAME arrays.
 *
 * The arrays are grown geometrically and appended to in place. Rebuilding
 * them per batch is quadratic in rows: a thousand batches then cost a
 * thousand passes over everything already held, which on the Iceberg path
 * (one batch per row group) is the difference between a table opening and a
 * tab hanging. The wrapper is new so that a caller holding the previous
 * object can tell that something changed; the arrays inside it are not.
 *
 * @param {ReturnType<typeof createWorkingCopy>} copy
 * @param {CopyBatch} batch
 */
export function appendToWorkingCopy(copy, batch) {
  const rows = batch?.rows ?? [];
  const geometries = batch?.geometries ?? [];
  if (rows.length === 0) return { ...copy };

  const start = copy.rows.length;
  const bboxes = growBboxes(copy.bboxes, start + rows.length);

  for (let i = 0; i < rows.length; i++) {
    const geometry = geometries[i] ?? null;
    copy.rows.push(rows[i]);
    copy.geometries.push(geometry);
    const at = (start + i) * 4;
    const box = geometry ? bboxOfGeoJson(geometry) : null;
    if (box) {
      bboxes[at] = box[0];
      bboxes[at + 1] = box[1];
      bboxes[at + 2] = box[2];
      bboxes[at + 3] = box[3];
    } else {
      // Not zeros. See `createWorkingCopy`.
      bboxes[at] = Number.NaN;
      bboxes[at + 1] = Number.NaN;
      bboxes[at + 2] = Number.NaN;
      bboxes[at + 3] = Number.NaN;
    }
  }
  return { ...copy, bboxes };
}

/** @param {Float64Array} bboxes @param {number} rowsNeeded */
function growBboxes(bboxes, rowsNeeded) {
  let capacity = bboxes.length / 4;
  if (capacity >= rowsNeeded) return bboxes;
  if (capacity === 0) capacity = BBOX_INITIAL_ROWS;
  while (capacity < rowsNeeded) capacity *= 2;
  const grown = new Float64Array(capacity * 4);
  grown.set(bboxes);
  return grown;
}

/** The row at `i`, or null when `i` is not a row the copy holds. */
export function copyRowAt(copy, i) {
  return i >= 0 && i < copy.rows.length ? copy.rows[i] : null;
}

/** The lon/lat geometry at `i`, or null (which is also what a row with no geometry carries). */
export function copyGeometryAt(copy, i) {
  return i >= 0 && i < copy.rows.length ? (copy.geometries[i] ?? null) : null;
}

/**
 * The box at `i` as a plain `[w, s, e, n]`, read out of the typed array; all
 * four are NaN for a row with no geometry. Null when `i` is not a row --
 * which is a different answer from "a row with no box", and has to be,
 * because the capacity past `rows.length` holds whatever the last doubling
 * left there.
 * @returns {BBox|null}
 */
export function copyBboxAt(copy, i) {
  if (i < 0 || i >= copy.rows.length) return null;
  const at = i * 4;
  return [copy.bboxes[at], copy.bboxes[at + 1], copy.bboxes[at + 2], copy.bboxes[at + 3]];
}

/* ------------------------------------------------------------------ *
 * Provenance.
 * ------------------------------------------------------------------ */

/**
 * What the copy claims about itself. Frozen; a rendering of it is the status
 * line a reader sees.
 *
 * @param {{ complete?: boolean, scope?: string, rows?: number, totalRows?: number|null,
 *   totalRowsExact?: boolean, bytes?: number, byteLimited?: boolean, rowLimited?: boolean,
 *   reason?: string|null, sourceId?: string|null }} [input]
 */
export function createProvenance(input = {}) {
  const scope = input.scope ?? SCOPE_SAMPLE;
  if (!SCOPES.has(scope)) {
    throw new CngError(`Unknown copy scope: ${scope}`, 'COPY_INVALID', { context: { field: 'scope', scope } });
  }
  return Object.freeze({
    complete: input.complete === true,
    scope,
    rows: input.rows ?? 0,
    totalRows: input.totalRows ?? null,
    totalRowsExact: input.totalRowsExact === true,
    bytes: input.bytes ?? 0,
    // The two rails are reported SEPARATELY, and neither is `complete`'s
    // inverse: "the first 2 of 45 rows" reads as a bug until you know those
    // two rows were 30 MB (pitfall 18), and a reader who hit the row rail
    // wants a different next step from one who hit the byte rail.
    byteLimited: input.byteLimited === true,
    rowLimited: input.rowLimited === true,
    reason: input.reason ?? null,
    sourceId: input.sourceId ?? null,
  });
}

/**
 * The scope a copy has, from its definition and whether the read finished.
 *
 * An empty definition read to the end is the ENTIRE table. An area bounds a
 * copy whatever the budget did, so it is a SUBSET: a short read whose
 * boundary the reader can see on the map is a subset, and an unbounded short
 * read is a SAMPLE, because there is nothing to show and nothing to promise.
 *
 * DEVIATION, deliberate: a COMPLETE read under conditions but with no area
 * is a subset here, not a sample. The spec's rule names only the area, which
 * would make a copy holding every row its filter selects report itself as a
 * sample -- the exact class of untrue statement the provenance object exists
 * to prevent. Completeness, not geometry, is what "sample" is about.
 *
 * @param {CopyDefinition|null|undefined} definition @param {boolean} complete
 */
export function copyScope(definition, complete) {
  if (complete) return definitionIsEmpty(definition) ? SCOPE_ENTIRE : SCOPE_SUBSET;
  return definition?.area ? SCOPE_SUBSET : SCOPE_SAMPLE;
}

/* ------------------------------------------------------------------ *
 * Querying a copy. Synchronous, no network, exact.
 * ------------------------------------------------------------------ */

/**
 * The rows of `copy` that match, as indexes into it.
 *
 * Attribute tests go through `evaluateWhere` on the `where` that
 * `compileConditions` produces. **There is no second evaluator** (the rule
 * at `@cngeo/spec`'s conditions.js:42-52): the null semantics a reader sees
 * in a local filter are the same ones a download applies, because they are
 * the same function. Spatial tests go through `spatial.js`'s exact
 * predicates, with the row's own bbox read out of the typed array first.
 *
 * SCOPE RULES, each of which was a bug in the browser this is modelled on:
 *
 *  - A condition naming a column the copy does not hold matches **nothing**,
 *    not everything. A snapshot change can drop a column while a filter
 *    still names it; admitting those rows shows a reader rows the filter
 *    should have removed, with nothing on screen to say so. The names are in
 *    `missingColumns`.
 *  - A condition this predicate model cannot express (`geoContains`, a
 *    `within` with no covering) also matches nothing, and is reported in
 *    `unsupported`. Dropping it silently has the same shape of failure.
 *  - A row with no geometry fails every spatial test: its NaN box makes
 *    every comparison in `bboxIntersectsAny` false.
 *
 * @param {ReturnType<typeof createWorkingCopy>} copy
 * `query.where` is a `Predicate[]` ANDed onto whatever the conditions
 * compile to -- the same composition `filterFromConditions`' `base.where`
 * offers, so a layer's published default rule (a `mosaic:default.filter`
 * parsed by `parseCql2Text`) and a reader's own conditions narrow together
 * instead of replacing each other. It is not a second evaluator: it is more
 * input to the same one.
 *
 * @param {{ conditions?: readonly object[], where?: readonly object[], area?: Area|null, bbox?: BBox|null,
 *   sort?: { column: string, direction?: 'asc'|'desc' }|null,
 *   includeBboxTouch?: boolean, bboxCovering?: object }} [query]
 * @returns {{ indexes: number[], count: number, bounds: BBox|null,
 *   missingColumns: string[], unsupported: object[], warnings: object[] }}
 */
export function queryCopy(copy, query = {}) {
  const compiled = compileConditions(query.conditions, {
    geometryColumn: copy.geometryColumn ?? undefined,
    bbox: query.bboxCovering,
  });

  const combined = [...compiled.where, ...(query.where ?? [])];
  const held = new Set((copy.columns ?? []).map((c) => c.name));
  const missingColumns = held.size
    ? columnsUsedByWhere(combined).filter((name) => !held.has(name))
    : [];
  const blocked = missingColumns.length > 0 || compiled.unsupported.length > 0;

  const base = {
    missingColumns,
    unsupported: compiled.unsupported,
    warnings: compiled.warnings,
  };
  if (blocked) return { indexes: [], count: 0, bounds: null, ...base };

  const area = query.area ?? compiled.area ?? null;
  const mode = area ? (compiled.spatial?.mode ?? 'intersects') : 'intersects';
  const includeBboxTouch = query.includeBboxTouch ?? false;
  const bbox = query.bbox ?? null;
  const where = combined;

  const count = copy.rows.length;
  const boxes = copy.bboxes;
  /** @type {number[]} */
  const indexes = [];
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;

  for (let i = 0; i < count; i++) {
    const at = i * 4;
    const w = boxes[at];
    const s = boxes[at + 1];
    const e = boxes[at + 2];
    const n = boxes[at + 3];

    if (bbox && !bboxIntersectsAny([w, s, e, n], [bbox], includeBboxTouch)) continue;
    if (area) {
      const matches = rowMatchesArea(
        { featureBBox: [w, s, e, n], featureGeometry: copy.geometries[i] ?? null },
        area,
        { mode, includeBboxTouch },
      );
      if (!matches) continue;
    }
    if (where.length && !evaluateWhere(where, copy.rows[i])) continue;

    indexes.push(i);
    // NaN never moves a bound: every comparison against it is false.
    if (w < west) west = w;
    if (s < south) south = s;
    if (e > east) east = e;
    if (n > north) north = n;
  }

  const bounds = Number.isFinite(west) && Number.isFinite(south) && Number.isFinite(east) && Number.isFinite(north)
    ? /** @type {BBox} */ ([west, south, east, north])
    : null;

  return {
    indexes: query.sort ? sortIndexes(copy, indexes, query.sort) : indexes,
    count: indexes.length,
    bounds,
    ...base,
  };
}

/* ------------------------------------------------------------------ *
 * Sorting.
 * ------------------------------------------------------------------ */

/**
 * `indexes`, reordered. A new array; the input is not touched.
 *
 * The column's **declared kind** decides the comparison, never the value's
 * runtime type. A text column holding `'10'`, `'9'`, `'007'`, `'7'` orders as
 * text (`'007' < '10' < '7' < '9'`), which is what a reader looking at a text
 * column expects; sniffing the value would sort four of them numerically and
 * the fifth, `'n/a'`, somewhere arbitrary.
 *
 * Ties fall back to READ ORDER, so re-sorting on the same column does not
 * reshuffle rows the comparison cannot tell apart.
 *
 * A sort on a column the copy does not hold is read order, unchanged: unlike
 * a filter, an unapplied sort shows no row it should have hidden.
 *
 * @param {ReturnType<typeof createWorkingCopy>} copy
 * @param {readonly number[]} indexes
 * @param {{ column: string, direction?: 'asc'|'desc' }|null|undefined} sort
 * @returns {number[]}
 */
export function sortIndexes(copy, indexes, sort) {
  const list = [...(indexes ?? [])];
  if (!sort?.column) return list;
  const column = (copy.columns ?? []).find((c) => c.name === sort.column);
  if (!column) return list;
  const kind = column.kind ?? columnKind(column.type);
  const direction = sort.direction === 'desc' ? -1 : 1;
  const rows = copy.rows;
  list.sort((a, b) => {
    const av = rows[a]?.[sort.column];
    const bv = rows[b]?.[sort.column];
    // Blanks are last in BOTH directions, so `direction` never reaches them:
    // flipping the sort to see the other end of the DATA should not bury it
    // under the rows that have none.
    const aNull = av === null || av === undefined;
    const bNull = bv === null || bv === undefined;
    if (aNull || bNull) return aNull && bNull ? a - b : aNull ? 1 : -1;
    const cmp = compareValues(av, bv, kind);
    // The tiebreak is NOT negated by `direction` either: read order is read
    // order in both, or a descending re-sort would reverse every tied run.
    return cmp !== 0 ? direction * cmp : a - b;
  });
  return list;
}

/**
 * Three-way compare for a sort, by the column's declared `kind`.
 *
 * Null and undefined sort LAST ascending, and `sortIndexes` keeps them last
 * descending too by never handing them here: a reader scanning a sorted table
 * wants the data at the top, and flipping the direction to see the other end
 * of the data should not bury it under the blanks. (This is a sort order, not
 * a predicate -- `evaluatePredicate`'s rule that a null operand makes every
 * comparison false is about matching, and is untouched.)
 *
 * @param {unknown} a @param {unknown} b @param {string} kind
 * @returns {-1|0|1}
 */
export function compareValues(a, b, kind) {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull && bNull ? 0 : aNull ? 1 : -1;
  if (kind === 'geometry') return 0; // nothing to order a shape by
  if (kind === 'number') return compareNumbers(a, b);
  if (kind === 'date') return compareNumbers(toEpoch(a), toEpoch(b));
  if (kind === 'boolean') {
    const an = a ? 1 : 0;
    const bn = b ? 1 : 0;
    return an < bn ? -1 : an > bn ? 1 : 0;
  }
  // text, and anything the schema does not classify: UTF-16 code-unit order,
  // not locale collation, so the order is the same in every runtime.
  const as = String(a);
  const bs = String(b);
  return as < bs ? -1 : as > bs ? 1 : 0;
}

function compareNumbers(a, b) {
  const aBig = typeof a === 'bigint';
  const bBig = typeof b === 'bigint';
  if (aBig && bBig) return a < b ? -1 : a > b ? 1 : 0;
  if (aBig || bBig) {
    // Exactly, past 2^53, through the same helper `predicate.js` compares
    // with -- a copy of an INT64 column must not sort by a rounded double.
    const other = Number(aBig ? b : a);
    const cmp = compareBigIntToNumber(aBig ? a : b, other);
    if (cmp === null) return 0;
    return /** @type {-1|0|1} */ (aBig ? cmp : -cmp);
  }
  const an = Number(a);
  const bn = Number(b);
  if (Number.isNaN(an) || Number.isNaN(bn)) {
    // A value that is not a number in a number column: last, like a null.
    return Number.isNaN(an) && Number.isNaN(bn) ? 0 : Number.isNaN(an) ? 1 : -1;
  }
  return an < bn ? -1 : an > bn ? 1 : 0;
}

function toEpoch(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' || typeof value === 'bigint') return value;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

/* ------------------------------------------------------------------ *
 * Coverage: can this copy answer that question by itself?
 * ------------------------------------------------------------------ */

/**
 * Whether `bbox` is a question the copy can answer alone.
 *
 * `COVERS_INSIDE` is a promise: every row of the table inside this box is in
 * the copy, so a count taken from the copy is the real count. **An incomplete
 * copy never says INSIDE**, however the geometry works out -- a boundary that
 * geometrically contains the question still only holds the rows a short read
 * got to, and inside would be a promise it cannot keep. `COVERS_OUTSIDE`
 * needs no such care: a box that does not touch the copy's area holds none of
 * its rows whether the read finished or not.
 *
 * @param {ReturnType<typeof createWorkingCopy>} copy @param {BBox} bbox
 * @returns {'inside'|'partial'|'outside'}
 */
export function coversBbox(copy, bbox) {
  const area = copy?.definition?.area ?? null;
  const complete = copy?.provenance?.complete === true;

  // A SIGNED box -- `w > e`, the antimeridian-wrapping form `Area.bbox` keeps
  // and `Area.bboxes` does not (AGENTS.md pitfall 6) -- means nothing to the
  // unsigned comparisons below: `a[0] <= b[2] && a[2] >= b[0]` is simply
  // false for one, so a box wrapping the Pacific over a copy of Fiji came
  // back OUTSIDE, which is as much of a promise as INSIDE is. Split it into
  // the two boxes it really is and combine the answers the way `coversArea`
  // does over an area's own split boxes.
  if (Array.isArray(bbox) && bbox[0] > bbox[2]) {
    const halves = [[bbox[0], bbox[1], 180, bbox[3]], [-180, bbox[1], bbox[2], bbox[3]]];
    const answers = halves.map((half) => coversBbox(copy, /** @type {BBox} */ (half)));
    if (answers.every((a) => a === COVERS_INSIDE)) return COVERS_INSIDE;
    if (answers.every((a) => a === COVERS_OUTSIDE)) return COVERS_OUTSIDE;
    return COVERS_PARTIAL;
  }

  if (!area) {
    // Nothing bounds the copy: it is a copy of the whole table, so every box
    // is inside it -- once the read has finished.
    return complete ? COVERS_INSIDE : COVERS_PARTIAL;
  }
  if (!bboxIntersectsAny(bbox, area.bboxes, true)) return COVERS_OUTSIDE;
  // A box that lies in a NOTCH of a concave boundary -- inside the area's
  // bbox, outside its outline -- holds none of the copy's rows, and saying
  // PARTIAL there would send a reader to the network for nothing.
  // Both outline tests need RINGS -- `geometriesIntersect` walks them and so
  // does `boxInsideGeometry`. A filter geometry is entitled to be something
  // else (a GeometryCollection, which `pointInGeometry` happily answers for),
  // and walking `coordinates` there threw. Such an area is answered from its
  // boxes alone: PARTIAL where the outline would have decided, which is the
  // conservative reading of both tests.
  const polygonal = isPolygonal(area.filterGeometry);
  if (polygonal && !geometriesIntersect(boxPolygon(bbox), area.filterGeometry)) return COVERS_OUTSIDE;
  if (!complete) return COVERS_PARTIAL;
  if (!area.bboxes.some((box) => bboxContains(box, bbox))) return COVERS_PARTIAL;
  if (area.filterGeometry && !(polygonal && boxInsideGeometry(bbox, area.filterGeometry))) return COVERS_PARTIAL;
  return COVERS_INSIDE;
}

/**
 * The same question for an `Area`, answered over the area's own
 * (possibly antimeridian-split) boxes rather than its outline -- a box is a
 * superset of the shape inside it, so this only ever makes INSIDE harder to
 * earn, never easier.
 * @param {ReturnType<typeof createWorkingCopy>} copy @param {Area} area
 * @returns {'inside'|'partial'|'outside'}
 */
export function coversArea(copy, area) {
  const answers = (area?.bboxes ?? []).map((box) => coversBbox(copy, box));
  if (answers.length === 0) return COVERS_OUTSIDE;
  if (answers.every((a) => a === COVERS_INSIDE)) return COVERS_INSIDE;
  if (answers.every((a) => a === COVERS_OUTSIDE)) return COVERS_OUTSIDE;
  return COVERS_PARTIAL;
}

/** Has this geometry rings the exact tests in `spatial.js` can walk? */
function isPolygonal(geometry) {
  return geometry?.type === 'Polygon' || geometry?.type === 'MultiPolygon';
}

/** A box as a closed Polygon ring, for the exact tests in `spatial.js`. */
function boxPolygon([w, s, e, n]) {
  return { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] };
}

/** Does `outer` contain `inner`, closed? Both unsigned (`w <= e`). */
function bboxContains(outer, inner) {
  return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}

/**
 * Is the box wholly inside the polygon?
 *
 * Every corner inside, AND no vertex of the polygon inside the box. The
 * second clause is what rules out an edge slicing through: an edge that
 * enters and leaves the box without a vertex inside it separates at least one
 * corner from the rest, and the separated corner is then on the outside of
 * that edge -- so the corner test has already failed. Built from
 * `spatial.js`'s `pointInGeometry` alone, rather than a second
 * segment-intersection routine.
 */
function boxInsideGeometry(bbox, geometry) {
  const [w, s, e, n] = bbox;
  // The corners are tested slightly INSET, because a point exactly on the
  // ring is not "in" the polygon by a strict ray cast -- and the commonest
  // question of all is a box identical to the area the copy was read for
  // (a reader re-reads for this view, then asks about this view). Without the
  // inset that answered `partial`, and the panel told them to refresh the
  // thing they had just refreshed. The inset is a billionth of a degree:
  // about a tenth of a millimetre on the ground, far below any geometry's
  // own precision, and it can only ever make INSIDE harder to earn for a box
  // that genuinely straddles an edge.
  const dx = Math.min(EDGE_EPSILON, (e - w) / 4);
  const dy = Math.min(EDGE_EPSILON, (n - s) / 4);
  const corners = [[w + dx, s + dy], [e - dx, s + dy], [e - dx, n - dy], [w + dx, n - dy]];
  for (const corner of corners) {
    if (!pointInGeometry(/** @type {[number, number]} */ (corner), geometry)) return false;
  }
  // Only a Polygon or a MultiPolygon has rings to scan. `pointInGeometry`
  // also answers for a GeometryCollection (and for points and lines, which
  // contain nothing), and a filter geometry is entitled to be one -- walking
  // `coordinates` there read `undefined` and threw. The conservative answer
  // is the one this function's caller turns into COVERS_PARTIAL: a box whose
  // corners are all in the geometry may still straddle an edge, and without
  // the vertex scan there is no way to know.
  if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') return false;
  const polygons = geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates];
  for (const rings of polygons) {
    for (const ring of rings) {
      for (const [x, y] of ring) {
        if (x > w && x < e && y > s && y < n) return false;
      }
    }
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * Accounting.
 * ------------------------------------------------------------------ */

/**
 * What a row costs to hold, in bytes.
 *
 * A geometry is charged what it would occupy as WKB -- `9 + 16 * positions`,
 * a byte-order flag, a type word, and two doubles a position -- and each
 * value is charged `2 * length + 8` for text (UTF-16 plus a header), 8 for a
 * number, bigint or Date, 4 for a boolean, 32 for anything else.
 *
 * It is a model, not a measurement, and that is the point: **two formats
 * must charge the same thing or their copies cannot be compared.** An Iceberg
 * table states no decoded size anywhere, so there is nothing to read it from;
 * what matters is that the Iceberg path and the GeoParquet path agree on what
 * 50 MB means.
 *
 * @param {Record<string, unknown>|null|undefined} row
 * @param {object|null|undefined} [geometry]
 */
export function decodedBytesOf(row, geometry) {
  let bytes = 0;
  if (geometry) bytes += 9 + 16 * countPositions(geometry);
  for (const value of Object.values(row ?? {})) {
    if (typeof value === 'string') bytes += 2 * value.length + 8;
    else if (typeof value === 'number' || typeof value === 'bigint' || value instanceof Date) bytes += 8;
    else if (typeof value === 'boolean') bytes += 4;
    else bytes += 32;
  }
  return bytes;
}

/* ------------------------------------------------------------------ *
 * Geometry helpers: one walk, two answers.
 * ------------------------------------------------------------------ */

/**
 * The bbox of any GeoJSON geometry a copy can hold.
 *
 * `bboxOfAnyGeometry` covers the four types the download path decodes
 * (Point, MultiPoint, Polygon, MultiPolygon); a copy can also hold a
 * LineString, a MultiLineString or a GeometryCollection, which a published
 * GeoParquet file is perfectly entitled to contain, so those fall through to
 * a generic walk rather than to an exception.
 * @param {object} geometry @returns {BBox|null}
 */
function bboxOfGeoJson(geometry) {
  const type = geometry?.type;
  if (type === 'Point' || type === 'MultiPoint' || type === 'Polygon' || type === 'MultiPolygon') {
    const box = bboxOfAnyGeometry(/** @type {any} */ (geometry));
    return box && box.every(Number.isFinite) ? box : null;
  }
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  visitPositions(geometry, (x, y) => {
    if (x < west) west = x;
    if (x > east) east = x;
    if (y < south) south = y;
    if (y > north) north = y;
  });
  return Number.isFinite(west) && Number.isFinite(south) ? [west, south, east, north] : null;
}

/** @param {object} geometry */
function countPositions(geometry) {
  let n = 0;
  visitPositions(geometry, () => {
    n += 1;
  });
  return n;
}

/** Every `[x, y]` of any GeoJSON geometry, GeometryCollection included. */
function visitPositions(geometry, visit) {
  if (!geometry) return;
  if (geometry.type === 'GeometryCollection') {
    for (const g of geometry.geometries ?? []) visitPositions(g, visit);
    return;
  }
  walkCoordinates(geometry.coordinates, visit);
}

function walkCoordinates(node, visit) {
  if (!Array.isArray(node) || node.length === 0) return;
  if (typeof node[0] === 'number') {
    visit(node[0], node[1]);
    return;
  }
  for (const child of node) walkCoordinates(child, visit);
}

/* ------------------------------------------------------------------ *
 * Filling a copy: the one function here that awaits anything.
 * ------------------------------------------------------------------ */

/**
 * Read a `CopySource` into a copy, under two rails.
 *
 * `budget` is decoded bytes the copy may hold (`COPY_BYTES`, never above
 * `COPY_MAX_BYTES`) and `maxRows` is the row rail (`COPY_MAX_ROWS`). Both are
 * enforced HERE, over `decodedBytesOf`, as well as being passed to the
 * source: a source's own budget is in whatever currency it reads (the Iceberg
 * path's is compressed bytes off the wire), and the two numbers are not the
 * same number. The first batch is always kept, however big, so a table of
 * megabyte rows shows a feature rather than nothing.
 *
 * `waitToContinue` is the pause primitive: one awaited gate between batches.
 * **The abort signal is re-checked after the gate resolves**, so stop beats
 * resume -- a reader who pauses, thinks, and then cancels must not have the
 * read continue because the resume won the race.
 *
 * @param {CopySource} source
 * @param {CopyDefinition} definition
 * @param {{ budget?: number, maxRows?: number, signal?: AbortSignal,
 *   onProgress?: (p: { rows: number, bytes: number, byteLimited: boolean, rowLimited: boolean }) => void,
 *   startCursor?: unknown, waitToContinue?: () => unknown }} [options]
 * @returns {Promise<{ copy: ReturnType<typeof createWorkingCopy>, cursor: unknown }>}
 */
export async function fillWorkingCopy(source, definition, options = {}) {
  if (!source || typeof source.describe !== 'function' || typeof source.read !== 'function') {
    throw new CngError('A CopySource needs `describe()` and `read()`.', 'COPY_INVALID', {
      context: { field: 'source', id: source?.id },
    });
  }
  const signal = options.signal;
  const budget = Math.min(options.budget ?? COPY_BYTES, COPY_MAX_BYTES);
  const maxRows = options.maxRows ?? COPY_MAX_ROWS;

  throwIfAborted(signal);
  const described = await source.describe();
  throwIfAborted(signal);

  let copy = createWorkingCopy({
    definition,
    columns: described?.columns ?? [],
    geometryColumn: described?.geometryColumn ?? null,
    crs: described?.crs ?? null,
  });

  let bytes = 0;
  let byteLimited = false;
  let rowLimited = false;
  /** A batch that was actually CUT SHORT, as against a rail merely reached. */
  let rowsWereCut = false;

  const result = await source.read({
    definition,
    budget,
    maxRows,
    signal,
    startCursor: options.startCursor,
    onBatch: async (incoming) => {
      throwIfAborted(signal);
      const batch = clampBatch(incoming, maxRows - copy.rows.length);
      if (batch.rows.length < (incoming?.rows?.length ?? 0)) {
        rowLimited = true;
        rowsWereCut = true;
      }

      copy = appendToWorkingCopy(copy, batch);
      for (let i = 0; i < batch.rows.length; i++) {
        bytes += decodedBytesOf(batch.rows[i], batch.geometries[i] ?? null);
      }
      if (bytes >= budget) byteLimited = true;
      if (copy.rows.length >= maxRows) rowLimited = true;

      options.onProgress?.({ rows: copy.rows.length, bytes, byteLimited, rowLimited });

      if (options.waitToContinue) {
        await options.waitToContinue();
        // Stop beats resume.
        throwIfAborted(signal);
      }
      throwIfAborted(signal);
      return !byteLimited && !rowLimited;
    },
  });

  // A rail REACHED is not a rail that stopped anything. The two tests above
  // are `>=` so that the NEXT batch is never fetched, which means a read that
  // ended exactly on a rail trips them: a table of exactly `maxRows` rows,
  // read to its last row, reported `complete: false` and scope `sample` while
  // holding every row it has. So when the source says the read finished and
  // nothing was actually cut short -- no batch clamped here, no limit the
  // source itself hit -- completeness wins, and neither rail is reported
  // (`defaultReason` would otherwise say "stopped at the row limit" about a
  // read that stopped at the end of the table).
  const cutShort = rowsWereCut || result?.byteLimited === true || result?.rowLimited === true;
  const complete = result?.complete === true && !cutShort;
  byteLimited = complete ? false : byteLimited || result?.byteLimited === true;
  rowLimited = complete ? false : rowLimited || result?.rowLimited === true;
  const rows = copy.rows.length;
  const totalRows = result?.totalRows ?? null;

  copy = {
    ...copy,
    provenance: createProvenance({
      complete,
      scope: copyScope(definition, complete),
      rows,
      totalRows,
      totalRowsExact: result?.totalRowsExact === true,
      bytes,
      byteLimited,
      rowLimited,
      reason: result?.reason ?? defaultReason({ complete, rows, totalRows, bytes, byteLimited, rowLimited, definition }),
      sourceId: source.id ?? null,
    }),
  };
  return { copy, cursor: result?.cursor ?? null };
}

/** `batch`, cut to at most `allowance` rows. */
function clampBatch(batch, allowance) {
  const rows = batch?.rows ?? [];
  const geometries = batch?.geometries ?? [];
  if (allowance >= rows.length) return { rows, geometries };
  const keep = Math.max(0, allowance);
  return { rows: rows.slice(0, keep), geometries: geometries.slice(0, keep) };
}

/**
 * A sentence for a copy whose source offered none. It says WHICH rail
 * stopped the read, because "the first 2 of 45 rows" reads as a bug until
 * you know those two rows were 30 MB.
 */
function defaultReason({ complete, rows, totalRows, bytes, byteLimited, rowLimited, definition }) {
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  if (byteLimited) return `${rows} rows is what ${mb} MB of this table holds — the rest was not read`;
  if (rowLimited) return `the first ${rows} rows, stopped at the row limit`;
  if (complete) {
    return definitionIsEmpty(definition)
      ? `every row of the table: ${rows}`
      : `every row the filter selects: ${rows}`;
  }
  return totalRows === null
    ? `${rows} rows, and the read did not finish`
    : `${rows} of ${totalRows} rows, and the read did not finish`;
}
