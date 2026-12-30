// @cngeo/stac -- the Iceberg filler for a working copy.
//
// WHY HERE. `@cngeo/extract-core`'s `working-copy.js` is the copy itself: the
// rows, the accounting, the one evaluator, the honesty surface. It knows
// nothing about where rows come from. This file is the other half for one
// format -- it turns an `IcebergTable` into a `CopySource` -- and it lives
// beside the reader it drives (`iceberg-table.js`) because everything it has
// to know is that reader's business: which snapshot, which columns are
// scalars, what `features()` means by `truncated` and by `maxBytes`.
//
// WHAT THE READER CAN AND CANNOT DO, which is what shapes everything below.
// `table.features()` takes `bbox`, `limit`, `maxBytes`, `fields`,
// `snapshotId`, `geometryColumn`, `onFeatures` and `signal`. That is the
// whole surface. There is:
//
//   - NO attribute pushdown. No `where`, nothing that reaches a row group's
//     statistics for a non-geometry column. Every attribute test happens
//     after decode, here.
//   - NO sort. Rows arrive in manifest scan order, then file row order.
//   - NO offset. There is no "rows 5,000 to 10,000 of this snapshot".
//
// Each of the three shows up as a documented judgement at the function that
// has to live with it.

import { CngError, columnKind, compileConditions, conditionColumns } from '@cngeo/spec';
import { evaluateWhere, rowMatchesArea } from '@cngeo/extract-core';
import { geometryBbox } from './iceberg-table.js';

/** @typedef {import('@cngeo/extract-core').CopySource} CopySource */

/** `provenance.sourceId` for every copy this file fills. */
export const ICEBERG_COPY_SOURCE_ID = 'iceberg';

/**
 * Iceberg types that cannot be a feature property, and so are never part of a
 * copy's projection. `features()` drops them too (and names them in
 * `unusableFields`); leaving them out of `describe().columns` keeps the copy's
 * declared width equal to its real width -- see the projection note on
 * `icebergCopySource`.
 */
const NESTED_TYPE = /^(map|struct|list)\b/i;

/**
 * A `CopySource` over one Iceberg table, pinned to one snapshot.
 *
 * ```js
 * const table = await openIcebergTable(METADATA_URL);
 * const { copy } = await fillWorkingCopy(
 *   icebergCopySource(table, { maxBytes: 32 * 1024 * 1024 }),
 *   createCopyDefinition({ area, conditions }),
 * );
 * ```
 *
 * **THE SNAPSHOT IS PART OF THE COPY'S IDENTITY.** Another snapshot is
 * another table: its rows are different rows, and nothing held locally can be
 * recomputed into them. So the id is resolved EAGERLY, here, once --
 * `options.snapshotId` or, for `undefined`/`'latest'`/anything the table does
 * not have, the current one at construction. A source built while `v7` was
 * current keeps reading `v7` after a commit makes `v8` current, and
 * `source.snapshotId` says which. A reader who wants the new commit builds a
 * new source and fills a new copy; there is no in-place upgrade, because
 * there is no honest one.
 *
 * **THE PROJECTION IS FIXED HERE TOO**, and defaults to every scalar column of
 * that snapshot -- not to none, which is `features()`' own default. A working
 * copy exists to be filtered and sorted locally, and a column it did not fetch
 * is a column no local query can touch. `describe().columns` is exactly what
 * the copy will hold, so `queryCopy`'s missing-column check (which compares a
 * filter's columns against `copy.columns`) tells the truth: a filter on a
 * column the copy lacks matches nothing AND says so, rather than matching
 * nothing in silence. Pass `fields` to narrow it, and read the note on
 * conditions in `read` before you do.
 *
 * @param {import('./iceberg-table.js').IcebergTable} table
 * @param {{ snapshotId?: string|number|null, fields?: readonly string[],
 *   geometryColumn?: string, maxBytes?: number }} [options]
 * @returns {CopySource & { snapshotId: string|null, columns: object[], geometryColumn: string|null }}
 */
export function icebergCopySource(table, options = {}) {
  if (!table || typeof table.features !== 'function' || typeof table.schema !== 'function') {
    throw new CngError('icebergCopySource needs an open IcebergTable.', 'COPY_INVALID', {
      retryable: false,
      context: { field: 'table' },
    });
  }

  // Eager, so "current" cannot drift between construction and the first read,
  // let alone between two reads of one copy.
  const snapshotId = table.resolveSnapshotId(options.snapshotId);
  const schema = table.schema({ snapshotId, geometryColumn: options.geometryColumn });
  const geometryColumn = schema.geometry?.name ?? null;
  const geometryColumns = new Set(schema.geometryColumns ?? []);

  const scalars = (schema.fields ?? []).filter(
    (field) => !geometryColumns.has(field.name) && !NESTED_TYPE.test(String(field.type ?? '')),
  );
  const wanted = options.fields
    ? scalars.filter((field) => options.fields.includes(field.name))
    : scalars;
  /** The attribute columns this source fetches, in schema order. */
  const attributes = wanted.map((field) => field.name);

  /**
   * What the copy holds, each with the `kind` the copy sorts by. The kind is
   * the column's DECLARED type, through the same `columnKind` a filter panel
   * uses, so a text column of digits sorts as text in both places.
   */
  const columns = [
    ...wanted.map((field) => ({ name: field.name, type: field.type, kind: columnKind(field.type) })),
    ...(geometryColumn
      ? [{ name: geometryColumn, type: schema.geometry.type, kind: 'geometry' }]
      : []),
  ];

  const described = {
    columns,
    geometryColumn,
    // The copy holds lon/lat: `features()` reprojects every geometry out of
    // the table's own CRS before it hands it over, and the copy's `bboxes`
    // array and every spatial predicate in `working-copy.js` are lon/lat. So
    // `crs` describes the COPY, not the table. The table's own CRS is
    // `sourceCrs`, for a UI that wants to say where the numbers came from.
    crs: 'OGC:CRS84',
    sourceCrs: schema.geometry?.crs ?? null,
    // The snapshot summary's LIVE row count -- which is not the sum of the
    // data files' record counts when deletion vectors are in play, and is
    // exactly the number a "N of M rows" line should use. A writer that
    // published no summary gives null, and then nothing is exact.
    totalRows: table.rowCount(snapshotId),
    snapshotId,
  };
  described.totalRowsExact = described.totalRows !== null;

  return {
    id: ICEBERG_COPY_SOURCE_ID,
    snapshotId,
    columns,
    geometryColumn,
    /** No network: everything here is already in the table's metadata. */
    describe: async () => described,
    read: (req) => readIntoCopy(table, { snapshotId, attributes, geometryColumn, columns, options }, req),
  };
}

/**
 * Does this predicate read a column the copy does not hold? A predicate is
 * either a leaf (`{ col, op, value? }`) or a group (`{ op: 'and'|'or', args }`)
 * -- a group is dropped when ANY of its leaves is unreadable, because an
 * ANDed group with a missing arm cannot be narrowed and an ORed one cannot be
 * widened.
 * @param {any} predicate @param {Set<string>} missing
 */
function namesMissingColumn(predicate, missing) {
  if (Array.isArray(predicate?.args)) return predicate.args.some((arg) => namesMissingColumn(arg, missing));
  // A covering-struct path (`bbox.xmin`) names its column before the dot.
  const col = typeof predicate?.col === 'string' ? predicate.col : null;
  return col !== null && (missing.has(col) || missing.has(col.split('.')[0]));
}

/**
 * One read of one snapshot into one copy.
 *
 * ### The two currencies
 *
 * `req.budget` is DECODED bytes -- what the rows will occupy once they are
 * JavaScript objects and GeoJSON, charged by `decodedBytesOf`. `features()`'
 * `maxBytes` is COMPRESSED bytes PLANNED: the `total_compressed_size` of the
 * row groups the read decides to fetch, summed from each file's footer before
 * a byte of data moves. They are not the same number and neither bounds the
 * other in general: text decodes to UTF-16 and grows, a dictionary-encoded
 * column of repeated strings grows enormously, and a column of doubles
 * compresses to almost nothing and then decodes to eight bytes a value.
 *
 * So they are enforced in two places and reported separately. The compressed
 * rail is passed down (`options.maxBytes`, else `req.budget` as a rough
 * ceiling on the FETCH -- a sensible default, not an equivalence) and
 * `features()` reports `budgetStopped` when it is what ended the read. The
 * decoded rail is `fillWorkingCopy`'s, counted as batches arrive, and shows
 * up as `onBatch` resolving `false`. `byteLimited` below is whichever one
 * actually stopped this read; `fillWorkingCopy` ORs its own finding onto it,
 * so a copy that hit either rail says `byteLimited: true` and a reader is not
 * told "complete" by one accountant because the other one stopped first.
 *
 * ### Attribute conditions are applied HERE, after decode
 *
 * The reader has no attribute pushdown (see this file's header), so a
 * definition's `conditions` can only be tested on rows that have already been
 * read. They are tested anyway, before each batch is handed on, so that the
 * copy holds **the rows the definition selects** rather than everything plus a
 * filter to apply later: a count taken from the copy is then the real count of
 * what the definition selects, which is the whole point of the structure.
 *
 * **The bytes were paid either way.** Filtering here saves memory and makes
 * the copy's claims true; it saves no requests and no download. A condition
 * that rejects 99% of rows still costs the full read, and a reader who wants
 * to pay less must narrow the AREA, which is the one thing the manifests and
 * row-group statistics can prune by.
 *
 * Compilation goes through `compileConditions` and evaluation through
 * `evaluateWhere` -- the one evaluator, the same functions `queryCopy` and a
 * download use. There is no second set of null rules here.
 *
 * A condition that cannot be applied -- `compileConditions` reports it
 * `unsupported`, or it names a column outside this source's projection --
 * makes the copy **incomplete**, and `reason` names it. The copy then holds
 * MORE than the definition selects, which is the one thing a count must never
 * be taken from without being told.
 *
 * ### Resuming is re-reading, and says so
 *
 * `features()` has no offset. There is no "rows 5,000 onward of this
 * snapshot", and no cursor can invent one. So the cursor this returns is
 * honest about what it is: `{ snapshotId, featuresRead, rows }` -- a count,
 * not a position. Handing it back as `startCursor` re-runs the read from the
 * beginning with a bigger limit and discards the first `featuresRead`
 * features before handing anything on. **The bytes of the first read are paid
 * again.** That is not an implementation shortcut to be fixed later; it is
 * what the reader can do.
 *
 * It is at least correct: a snapshot is immutable and the scan order
 * (manifest order, then row order inside a file, then the same row-group
 * narrowing for the same bbox) is deterministic, so feature N of the second
 * read is feature N of the first. A cursor from another snapshot is refused
 * rather than silently read against this one.
 */
async function readIntoCopy(table, source, req) {
  const { snapshotId, attributes, geometryColumn, options } = source;
  const definition = req?.definition ?? { area: null, conditions: [] };
  const held = new Set(source.columns.map((c) => c.name));

  // A table with nothing to draw still makes a usable copy: the columns, the
  // snapshot and the row count are all real, and a reader can see what the
  // table IS. It just holds no rows -- `features()` is the only row reader
  // here and it refuses such a table outright (ICEBERG_NO_GEOMETRY), so this
  // reports the fact instead of raising it. `complete` is false because the
  // table's rows exist and the copy has none of them.
  if (!geometryColumn) {
    const columns = source.columns.map((c) => c.name).join(', ');
    return {
      complete: false,
      cursor: null,
      totalRows: table.rowCount(snapshotId),
      totalRowsExact: table.rowCount(snapshotId) !== null,
      reason: `this table has no geometry or geography column, so no row could be read — its columns: ${columns}`,
      byteLimited: false,
      rowLimited: false,
      bytes: 0,
    };
  }

  const compiled = compileConditions(definition.conditions, { geometryColumn });
  // Conditions naming a column this source did not fetch. With the default
  // projection (every scalar column) there are none; a caller that passed
  // `fields` can create them, and then the filter is UNAPPLIED, not silently
  // satisfied.
  const outside = conditionColumns(definition.conditions).filter((name) => !held.has(name));
  const unapplied = [
    ...compiled.unsupported.map((u) => `${u.column} ${u.op} (${u.reason})`),
    ...outside.map((name) => `${name} (not in this copy's columns)`),
  ];
  // Only the predicates naming a column this source did not fetch are
  // dropped; the rest still run. Dropping the WHOLE list on one unapplicable
  // condition filled the copy with everything -- a superset so wide it was no
  // longer the thing the definition asked for, and the opposite of what
  // `queryCopy` does for the same situation (there a condition naming an
  // absent column matches nothing). Either extreme is wrong on its own; what
  // is right is applying what can be applied and SAYING what could not, which
  // `unapplied` above and `complete: false` below do.
  const missing = new Set(outside);
  const where = compiled.where.filter((predicate) => !namesMissingColumn(predicate, missing));

  // Both areas narrow: the definition's own, and the one a geometry
  // `intersects` condition compiles to (`compileConditions` turns that into an
  // `area`, not a predicate).
  const areas = [definition.area, compiled.area].filter(Boolean);
  // One box for `features()`, which takes one. It is the UNION of every box of
  // every area -- a superset, never a narrowing, so no row the definition
  // selects is pruned away by it. An antimeridian-crossing area is two boxes
  // whose union spans the globe in longitude; that is wasteful and correct,
  // and the row-level test below is what actually bounds the copy.
  const bbox = unionBox(areas.flatMap((area) => area.bboxes ?? []));

  const cursor = req?.startCursor ?? null;
  if (cursor && String(cursor.snapshotId) !== String(snapshotId)) {
    throw new CngError(
      `This copy cursor belongs to snapshot ${cursor.snapshotId}, not ${snapshotId}. Another snapshot is another table.`,
      'COPY_INVALID',
      { retryable: false, context: { field: 'startCursor', snapshotId, cursorSnapshotId: cursor.snapshotId } },
    );
  }
  const skip = Math.max(0, Number(cursor?.featuresRead ?? 0));

  // `features()` counts FEATURES, before any condition of ours is applied, so
  // the limit is raised by what is skipped and by nothing else. When
  // conditions reject rows this limit is a lower bound on what the copy gets,
  // which is the honest consequence of filtering after decode.
  const limit = skip + Math.max(1, req?.maxRows ?? 1);
  const maxBytes = options.maxBytes ?? req?.budget;

  // `features()` AWAITS `onFeatures` and stops when it resolves `false`, so
  // the back-pressure here is real: this handler finishes charging the copy's
  // byte budget before the next data file is fetched, rather than discovering
  // afterwards that it was over. (It did not always: the callback used to be
  // called without being awaited, which left a caller nothing but the abort
  // signal and a race against the next file's read.)
  let featuresSeen = 0;
  let rowsKept = 0;
  let stoppedByCaller = false;

  const handOff = async (batch) => {
    const rows = [];
    const geometries = [];
    for (const feature of batch) {
      featuresSeen += 1;
      if (featuresSeen <= skip) continue;
      const geometry = feature.geometry ?? null;
      // `features()` already put the attributes in `properties` and the
      // geometry outside it, which is the batch shape a copy wants: nothing
      // to strip, nothing to copy.
      const row = feature.properties ?? {};
      if (areas.length && !matchesEveryArea(row, geometry, areas)) continue;
      if (where.length && !evaluateWhere(where, row)) continue;
      rows.push(row);
      geometries.push(geometry);
    }
    // A batch whose every row the conditions rejected is not a reason to
    // stop: the next file may hold matches.
    if (!rows.length) return true;
    rowsKept += rows.length;
    const keep = await req.onBatch({ rows, geometries });
    if (keep === false) {
      stoppedByCaller = true;
      return false;
    }
    return true;
  };

  /** @type {any} */
  const fc = await table.features({
    ...(bbox ? { bbox } : {}),
    limit,
    maxBytes,
    fields: attributes,
    snapshotId,
    ...(options.geometryColumn ? { geometryColumn: options.geometryColumn } : {}),
    ...(req?.signal ? { signal: req.signal } : {}),
    onFeatures: handOff,
  });

  const counts = fc?.counts ?? {};
  const budgetStopped = fc?.budgetStopped === true;
  const truncated = fc?.truncated === true;
  // Rows the table holds that this read could not turn into a feature: bytes
  // that would not decode as WKB, a geometry a reprojection could not place.
  // The copy is missing them, so it is not everything.
  const dropped = (counts.droppedFeatures ?? 0) > 0;

  // `complete` is earned, and only when NOTHING cut the read short: not the
  // row limit, not either byte rail, no file left unread, no condition left
  // unapplied, no row dropped, and the caller never asked to stop. A copy
  // that lies here is a count that lies everywhere downstream.
  const complete =
    !stoppedByCaller &&
    fc?.complete === true &&
    !truncated &&
    !budgetStopped &&
    !dropped &&
    unapplied.length === 0 &&
    (counts.filesRead ?? 0) >= (counts.filesSelected ?? 0);

  return {
    complete,
    cursor: { snapshotId, featuresRead: featuresSeen, rows: skip + rowsKept },
    totalRows: counts.rowsAvailable ?? table.rowCount(snapshotId),
    // `rowsAvailable` is the snapshot summary's live count when there is one,
    // and the sum of the files' record counts when there is not -- which
    // overstates a table with deletion vectors. Only the summary is exact.
    totalRowsExact: table.rowCount(snapshotId) !== null,
    reason: reasonFor({ complete, stoppedByCaller, budgetStopped, truncated, dropped, unapplied, rows: skip + rowsKept, fc }),
    // Whichever rail actually stopped THIS read. `fillWorkingCopy` adds its
    // own decoded-bytes finding on top.
    byteLimited: budgetStopped,
    rowLimited: truncated && !budgetStopped,
    bytes: counts.bytesPlanned ?? 0,
    // Everything the underlying read found, minus the features themselves --
    // the same `{ features, ...rest }` shape `features()` hands a direct
    // caller. A copy is still a READ of a table, and the facts about that
    // read (files pruned, row groups narrowed, the CRS it was reprojected
    // from, columns that could not become properties) are not re-derivable
    // from the copy. `fillWorkingCopy` ignores this field; a caller that
    // wants it takes it off the `CopyReadResult`.
    table: tableFactsOf(fc),
  };
}

/** `features()`' own result, without the features. Null when nothing was read. */
function tableFactsOf(fc) {
  if (!fc) return null;
  const { features: _features, ...rest } = fc;
  return rest;
}

/** Every area must match: two narrowings are an AND, as `queryCopy` reads them. */
function matchesEveryArea(row, geometry, areas) {
  const featureBBox = geometry ? geometryBbox(geometry) : null;
  for (const area of areas) {
    if (!rowMatchesArea({ featureBBox, featureGeometry: geometry }, area, { mode: 'intersects' })) return false;
  }
  return true;
}

/**
 * One unsigned `[w, s, e, n]` covering every box handed in, or null for none.
 * A superset by construction: `features()` prunes files and row groups by it,
 * so it must never be smaller than what the definition selects.
 */
function unionBox(boxes) {
  if (!boxes.length) return null;
  return boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
}

/** A sentence that names what stopped the read, since `complete: false` alone says nothing useful. */
function reasonFor({ complete, stoppedByCaller, budgetStopped, truncated, dropped, unapplied, rows, fc }) {
  if (stoppedByCaller) return `${rows.toLocaleString()} rows, and the read was stopped before it finished`;
  if (unapplied.length) {
    return `${rows.toLocaleString()} rows, holding more than the filter selects: ${unapplied.join('; ')} could not be applied to a copy`;
  }
  // `features()`' own sentence already says bytes-or-rows in its own terms,
  // and it knows numbers this does not (how many of how many files).
  if ((budgetStopped || truncated) && fc?.reason) return fc.reason;
  if (dropped) return `${rows.toLocaleString()} rows; ${fc.counts.droppedFeatures} more could not be decoded as geometry`;
  if (complete) return null; // `fillWorkingCopy` writes the complete case
  return fc?.reason ?? `${rows.toLocaleString()} rows, and the read did not finish`;
}
