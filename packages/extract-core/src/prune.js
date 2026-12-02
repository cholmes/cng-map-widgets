// @cngeo/extract-core -- the pruning cascade (design doc §2.6/§2.7's
// "pruning cascade, in order, each stage reported in the estimate").
//
// Metadata-only (O12): every function here reads only parquet footer
// statistics / column-chunk byte sizes, never a data page.

import { boundedExact } from './bounded.js';
import { bboxesIntersect } from '@cngeo/spec';
import { rowGroupBytesForColumns } from './parquet-io.js';
import { compareBigIntToNumber } from './predicate.js';

/** @typedef {import('@cngeo/spec').BBox} BBox */

/** Resolve a `BboxCovering` to the statistics column paths for xmin/ymin/xmax/ymax, or null if `kind: 'none'`. @param {import('./types.js').BboxCovering|undefined} covering */
export function coveringPaths(covering) {
  if (!covering || covering.kind === 'none') return null;
  // A GeoParquet 2.0 / Parquet GEOMETRY column carries its own per-row-group
  // bbox in the footer, so there are no separate statistics columns to name.
  if (covering.kind === 'native') return { native: covering.column };
  if (covering.kind === 'columns') {
    return { xmin: covering.xmin, ymin: covering.ymin, xmax: covering.xmax, ymax: covering.ymax };
  }
  const fields = covering.fields ?? { xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' };
  return {
    xmin: `${covering.column}.${fields.xmin}`,
    ymin: `${covering.column}.${fields.ymin}`,
    xmax: `${covering.column}.${fields.xmax}`,
    ymax: `${covering.column}.${fields.ymax}`,
  };
}

/**
 * Every box a row group's geometry is known to lie in: the boxes a
 * PUBLISHED INDEX split it into when it has them, else the single
 * enclosing box `rowGroupBBoxFromStats` reads.
 *
 * `geometry.bbox_split` (design doc §6.7, decision D8) is the one thing an
 * index can say that a parquet footer cannot. Parquet has no way to record
 * two boxes, so a row group whose footprints cross the antimeridian carries
 * a single bbox that degenerates to -180 … 180 and prunes nothing --
 * measured as 15 of the 825 row groups of the live 2025 Sentinel-2 part.
 * A row group is selected when ANY of its boxes meets the area, so a split
 * only ever narrows the read; it cannot drop a row group the one enclosing
 * box would have kept but which really does reach the area.
 *
 * @param {import('./parquet-io.js').RowGroupInfo} rg
 * @param {ReturnType<typeof coveringPaths>} paths
 * @returns {BBox[]|null}
 */
export function rowGroupBBoxesFromStats(rg, paths) {
  if (paths?.native) {
    const split = rg.columns.get(paths.native)?.geoStats?.split;
    if (Array.isArray(split) && split.length > 0) return split;
  }
  const one = rowGroupBBoxFromStats(rg, paths);
  return one ? [one] : null;
}

/** Read a row group's bbox from its covering-column statistics, or null if any stat is missing. @param {import('./parquet-io.js').RowGroupInfo} rg @param {ReturnType<typeof coveringPaths>} paths @returns {BBox|null} */
export function rowGroupBBoxFromStats(rg, paths) {
  if (!paths) return null;
  if (paths.native) {
    const geo = rg.columns.get(paths.native)?.geoStats;
    if (!geo) return null;
    return [geo.xmin, geo.ymin, geo.xmax, geo.ymax];
  }
  const xminCol = rg.columns.get(paths.xmin);
  const yminCol = rg.columns.get(paths.ymin);
  const xmaxCol = rg.columns.get(paths.xmax);
  const ymaxCol = rg.columns.get(paths.ymax);
  const xmin = xminCol?.statistics?.min_value;
  const ymin = yminCol?.statistics?.min_value;
  const xmax = xmaxCol?.statistics?.max_value;
  const ymax = ymaxCol?.statistics?.max_value;
  if ([xmin, ymin, xmax, ymax].some((v) => v === undefined || v === null)) return null;
  return [Number(xmin), Number(ymin), Number(xmax), Number(ymax)];
}

/**
 * Prune row groups by bbox-covering statistics against the Area's
 * (antimeridian-split) bboxes.
 * @param {import('./parquet-io.js').RowGroupInfo[]} rowGroups
 * @param {import('./types.js').BboxCovering|undefined} covering
 * @param {BBox[]|null} areaBBoxes -- null means "no area": select everything.
 * @param {string} [geometryColumn] -- when the descriptor declares no covering,
 *   fall back to this column's native GeospatialStatistics if the file has
 *   them. GeoParquet 2.0 writers emit these without any covering column, so a
 *   dataset that looks un-prunable from its metadata often is not.
 * @returns {{ selected: import('./parquet-io.js').RowGroupInfo[], stage: import('./types.js').PruneStage, rowGroupBBoxes: Map<number, BBox|null>, coveringUnusable: boolean }}
 *   `coveringUnusable` is the declared covering's verdict against this file's
 *   real footer: declared, readable from no row group, and with no native
 *   statistics standing in for it. `planRequest` downgrades the plan's
 *   covering on it -- the covering columns would otherwise be believed by the
 *   row-level test too, where "no bbox" is not an answer but an absence.
 */
export function pruneRowGroupsByBBox(rowGroups, covering, areaBBoxes, geometryColumn) {
  const before = rowGroups.length;
  let paths = coveringPaths(covering);
  let viaNative = Boolean(paths?.native);
  // Fall back to the geometry column's native GeospatialStatistics when the
  // descriptor declares no covering, OR when the covering it declares turns
  // out to be unusable. The second case is not hypothetical: a STAC-GeoParquet
  // `bbox` column is a LIST ([xmin,ymin,xmax,ymax]), so a `struct` covering
  // inferred from its name reads `bbox.xmin` and gets nothing back -- which
  // used to report "covering bbox" while pruning nothing and suppressing the
  // no-covering warning.
  const hasNative = Boolean(geometryColumn) && rowGroups.some((rg) => rg.columns.get(geometryColumn)?.geoStats);
  const coveringUnusable = Boolean(paths) && !paths.native
    && rowGroups.length > 0 && rowGroups.every((rg) => rowGroupBBoxFromStats(rg, paths) === null);
  if (hasNative && (!paths || coveringUnusable)) {
    paths = { native: /** @type {string} */ (geometryColumn) };
    viaNative = true;
  }
  const rowGroupBBoxes = new Map();

  // Only "unusable" once the native fallback has had its chance above.
  const unusable = coveringUnusable && !viaNative;

  if (!areaBBoxes || !paths) {
    for (const rg of rowGroups) rowGroupBBoxes.set(rg.index, paths ? rowGroupBBoxFromStats(rg, paths) : null);
    return {
      selected: rowGroups,
      rowGroupBBoxes,
      coveringUnusable: unusable,
      stage: {
        stage: 'row-group-bbox',
        before,
        after: before,
        basis: !areaBBoxes ? 'no area supplied' : 'no covering — full scan',
      },
    };
  }

  const selected = [];
  for (const rg of rowGroups) {
    // The map keeps the single ENCLOSING box, which is what the selectivity
    // heuristic models rows with; the selection test uses every box the
    // statistics give, which for a published index may be an antimeridian
    // split (`rowGroupBBoxesFromStats`).
    const bbox = rowGroupBBoxFromStats(rg, paths);
    rowGroupBBoxes.set(rg.index, bbox);
    const boxes = rowGroupBBoxesFromStats(rg, paths);
    if (!boxes) {
      selected.push(rg); // no statistics for this row group: can't prune it, must read it
      continue;
    }
    if (boxes.some((box) => areaBBoxes.some((abox) => bboxesIntersect(box, abox)))) selected.push(rg);
  }
  return {
    selected,
    rowGroupBBoxes,
    coveringUnusable: unusable,
    stage: {
      stage: 'row-group-bbox',
      before,
      after: selected.length,
      basis: viaNative ? 'native geometry statistics' : unusable ? 'no covering — full scan' : 'covering bbox',
    },
  };
}

/**
 * Is this window empty -- can no point in time be in it at all?
 *
 * `[t, t)`, `(t, t]` and `(t, t)` are empty; `[t, t]` is the single instant
 * `t`. A start after its end is empty in every form. The single-column tests
 * get this right by construction (`ms >= t && ms < t` is never true), but the
 * SPAN tests compare a row's two ends against the window's two ends
 * independently -- `hi >= startMs && lo < endMs` is satisfiable when
 * `startMs === endMs` -- so an empty window used to match every interval row
 * whose span contained that instant while matching no instant row at all.
 * @param {number} startMs @param {number} endMs @param {string} closed
 */
function windowIsEmpty(startMs, endMs, closed) {
  if (startMs > endMs) return true;
  return startMs === endMs && closed !== '[]';
}

/**
 * The per-ROW half of a `TimeFilter`: a predicate over one decoded cell of
 * the time column, with exactly the bounds `pruneRowGroupsByTime` uses on
 * row-group statistics (`closed`, default `'[)'`). Pruning alone only
 * discards row groups that lie wholly outside the window; every row of a
 * group that merely OVERLAPS it survives, so without this test a download
 * carried rows from outside the requested window, and two adjacent `[)`
 * windows both carried the rows of any group straddling their boundary.
 *
 * A null/missing time is not inside any window and is rejected. A value
 * that is present but unreadable as a time is KEPT -- the same "cannot
 * decide, so do not drop" rule the statistics prune follows.
 * @param {import('./types.js').TimeFilter|undefined} time
 * @returns {((value: unknown) => boolean)|null} `null` when there is nothing to test.
 */
export function timeRowPredicate(time) {
  if (!time || (!time.start && !time.end)) return null;
  const startMs = time.start ? Date.parse(time.start) : -Infinity;
  const endMs = time.end ? Date.parse(time.end) : Infinity;
  const closed = time.closed ?? '[)';
  return (value) => {
    if (value === null || value === undefined) return false;
    const ms = toEpochMs(value);
    if (ms === null) return true;
    const startOk = closed[0] === '[' ? ms >= startMs : ms > startMs;
    const endOk = closed[1] === ']' ? ms <= endMs : ms < endMs;
    return startOk && endOk;
  };
}

/**
 * The per-row time test for INTERVAL data: rows that carry a start and an end
 * (STAC's `start_datetime` / `end_datetime`), often with a null instant
 * (`datetime`). `timeRowPredicate` rejects a null, so on such a table a time
 * filter matched nothing at all -- OpenAerialMap's item table is exactly this.
 *
 * A row's span is `row[start] ?? row[instant]` … `row[end] ?? row[instant]`,
 * each side falling back on its own. It matches when the span OVERLAPS the
 * window (STAC API's datetime semantics), under the window's `closed`. A row
 * with no time at all is rejected; a value that is present but unreadable as
 * a time is kept ("cannot decide, so do not drop").
 *
 * With only `instant` given it agrees with `timeRowPredicate` exactly.
 * @param {import('./types.js').TimeFilter|undefined} time
 * @param {{ instant?: string|null, start?: string|null, end?: string|null }} columns
 * @returns {((row: Record<string, unknown>) => boolean)|null} `null` when there is nothing to test.
 */
export function timeSpanPredicate(time, columns) {
  if (!time || (!time.start && !time.end)) return null;
  const { instant, start, end } = columns ?? {};
  if (!instant && !start && !end) return null;
  const startMs = time.start ? Date.parse(time.start) : -Infinity;
  const endMs = time.end ? Date.parse(time.end) : Infinity;
  const closed = time.closed ?? '[)';
  const cell = (row, column) => (column ? row?.[column] : undefined) ?? null;
  const empty = windowIsEmpty(startMs, endMs, closed);
  return (row) => {
    if (empty) return false;
    const rawStart = cell(row, start) ?? cell(row, instant);
    const rawEnd = cell(row, end) ?? cell(row, instant);
    if (rawStart === null && rawEnd === null) return false;
    const s = rawStart === null ? null : toEpochMs(rawStart);
    const e = rawEnd === null ? null : toEpochMs(rawEnd);
    if ((rawStart !== null && s === null) || (rawEnd !== null && e === null)) return true;
    const lo = s ?? e;
    const hi = e ?? s;
    const startOk = closed[0] === '[' ? hi >= startMs : hi > startMs;
    const endOk = closed[1] === ']' ? lo <= endMs : lo < endMs;
    return startOk && endOk;
  };
}

/**
 * What a row group's statistics say about one time column:
 *   `{ known: [min, max] }`  usable statistics;
 *   `'empty'`                the column is entirely null in this group, so no
 *                            row's span can come from it;
 *   `'unknown'`              anything else -- no such column, no statistics,
 *                            values that cannot be read as times.
 */
function timeStatsOf(rg, column) {
  const stats = rg.columns.get(column)?.statistics;
  if (!stats) return 'unknown';
  if (stats.min_value === undefined || stats.max_value === undefined || stats.min_value === null || stats.max_value === null) {
    return stats.null_count !== undefined && Number(stats.null_count) >= rg.numRows ? 'empty' : 'unknown';
  }
  const min = toEpochMs(stats.min_value);
  const max = toEpochMs(stats.max_value);
  return min === null || max === null ? 'unknown' : { known: [min, max] };
}

/** Row-group pruning for interval data. Sound for any mix of start/end/instant fallbacks. */
function pruneRowGroupsByTimeSpan(rowGroups, timeColumn, time, interval) {
  const before = rowGroups.length;
  const startMs = time.start ? Date.parse(time.start) : -Infinity;
  const endMs = time.end ? Date.parse(time.end) : Infinity;
  const closed = time.closed ?? '[)';
  const columns = [interval.start, interval.end, ...(timeColumn ? [timeColumn] : [])];
  const empty = windowIsEmpty(startMs, endMs, closed);
  const selected = empty ? [] : rowGroups.filter((rg) => {
    const stats = columns.map((c) => timeStatsOf(rg, c));
    // One column we cannot read is enough: a row's span may come from it.
    if (stats.includes('unknown')) return true;
    const known = stats.filter((s) => s !== 'empty').map((s) => s.known);
    if (!known.length) return true;
    // Every row's span lies within [smallest minimum, largest maximum] of the
    // columns it can draw from, whichever fallback each side took.
    const lo = Math.min(...known.map(([min]) => min));
    const hi = Math.max(...known.map(([, max]) => max));
    const startOk = closed[0] === '[' ? hi >= startMs : hi > startMs;
    const endOk = closed[1] === ']' ? lo <= endMs : lo < endMs;
    return startOk && endOk;
  });
  return {
    selected,
    stage: {
      stage: 'row-group-stats',
      before,
      after: selected.length,
      basis: `time span ${interval.start}…${interval.end}${timeColumn ? ` (or ${timeColumn})` : ''} overlaps [${time.start ?? '-∞'}, ${time.end ?? '+∞'})`,
    },
  };
}

/**
 * Prune row groups by a time column's min/max statistics against a
 * `TimeFilter` window. Stats that are missing or non-comparable leave the
 * row group selected (honest "can't prune" rather than a silent drop).
 *
 * With `interval` (a table whose rows carry start/end columns) a group is
 * dropped only when no row's span can overlap the window.
 * @param {import('./parquet-io.js').RowGroupInfo[]} rowGroups @param {string|null} timeColumn
 * @param {import('./types.js').TimeFilter|undefined} time
 * @param {{ start: string, end: string }|null} [interval]
 */
export function pruneRowGroupsByTime(rowGroups, timeColumn, time, interval) {
  const before = rowGroups.length;
  if (time && (time.start || time.end) && interval) return pruneRowGroupsByTimeSpan(rowGroups, timeColumn, time, interval);
  if (!time || !timeColumn) {
    return { selected: rowGroups, stage: { stage: 'row-group-stats', before, after: before, basis: 'no time filter' } };
  }
  const startMs = time.start ? Date.parse(time.start) : -Infinity;
  const endMs = time.end ? Date.parse(time.end) : Infinity;
  const closed = time.closed ?? '[)';
  const selected = rowGroups.filter((rg) => {
    const col = rg.columns.get(timeColumn);
    const stats = col?.statistics;
    if (!stats || stats.min_value === undefined || stats.max_value === undefined) return true; // 'no-statistics'
    const rgMin = toEpochMs(stats.min_value);
    const rgMax = toEpochMs(stats.max_value);
    if (rgMin === null || rgMax === null) return true;
    const startOk = closed[0] === '[' ? rgMax >= startMs : rgMax > startMs;
    const endOk = closed[1] === ']' ? rgMin <= endMs : rgMin < endMs;
    return startOk && endOk;
  });
  return {
    selected,
    stage: { stage: 'row-group-stats', before, after: selected.length, basis: `time ${timeColumn} ∈ [${time.start ?? '-∞'}, ${time.end ?? '+∞'})` },
  };
}

// ---------------------------------------------------------------------------
// `where[]` predicate pushdown (statistics-only, design doc §2.6-§2.8's
// pruning cascade).
//
// SOUNDNESS IS THE WHOLE POINT. A wrong prune silently drops rows from a
// user's download -- the worst bug this package could have -- so every
// function below answers one question only: do these footer statistics
// *prove* that no row in this row group can match? "Don't know" always
// means "keep the row group", exactly like the `no-statistics` path in
// `pruneRowGroupsByTime` above. Concretely, all of these keep it:
//
//   - no statistics at all for the predicate's column, or no
//     `min_value`/`max_value` (an all-null column chunk, or a writer that
//     emitted none);
//   - a column path with a list subscript (`tags[0]`), which has no
//     column chunk of its own to read statistics from;
//   - a value whose type does not match the statistic's type -- notably
//     any string-vs-number comparison, and any string/number vs timestamp;
//   - non-ASCII strings on either side, because Parquet orders BYTE_ARRAY
//     statistics by unsigned byte and JS `<` orders by UTF-16 code unit;
//     the two agree on ASCII and may disagree outside it;
//   - `like`/`ilike`/`not_like`, and anything under a `not`;
//   - any operator this module does not know.
// ---------------------------------------------------------------------------

/** Operators `predicateExcludesRowGroup` can decide from statistics at all. */
export const STATS_PRUNABLE_OPS = Object.freeze([
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'in',
  'not_in',
  'between',
  'is_null',
  'is_not_null',
]);

/** Classify a statistic/predicate value. `'other'` never compares. */
function statKind(v) {
  if (typeof v === 'number' || typeof v === 'bigint') return 'number';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  if (v instanceof Date) return 'date';
  return 'other';
}

const ASCII_ONLY = /^[\x00-\x7F]*$/;

/**
 * Three-way compare for pruning, or `null` for "not comparable" (which
 * every caller must read as "keep the row group"). Deliberately NOT
 * `predicate.js`'s `compareScalar`: that one coerces a float to a BigInt
 * with `Math.trunc` when the other side is a BigInt, which is fine for
 * row-level filtering but would make `col < 0.5` look like `col < 0`
 * against an INT64 statistic and prune a row group whose rows do match.
 */
function statCompare(a, b) {
  const ka = statKind(a);
  const kb = statKind(b);
  if (ka === 'other' || kb === 'other' || ka !== kb) return null;
  if (ka === 'number') {
    const aBig = typeof a === 'bigint';
    const bBig = typeof b === 'bigint';
    if (aBig && bBig) return a < b ? -1 : a > b ? 1 : 0;
    if (aBig || bBig) {
      // Exact at any magnitude, and exact for a fractional threshold
      // against an INT64 bound -- see compareBigIntToNumber's comment for
      // the truncation bug that made this necessary.
      const cmp = aBig ? compareBigIntToNumber(a, b) : compareBigIntToNumber(b, a);
      return cmp === null ? null : aBig ? cmp : -cmp;
    }
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (ka === 'date') {
    const na = a.getTime();
    const nb = b.getTime();
    if (Number.isNaN(na) || Number.isNaN(nb)) return null;
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (ka === 'boolean') return a === b ? 0 : a ? 1 : -1;
  if (!ASCII_ONLY.test(a) || !ASCII_ONLY.test(b)) return null;
  return a < b ? -1 : a > b ? 1 : 0;
}

const lt = (a, b) => statCompare(a, b) === -1;
const gt = (a, b) => statCompare(a, b) === 1;
const le = (a, b) => [-1, 0].includes(statCompare(a, b));
const ge = (a, b) => [0, 1].includes(statCompare(a, b));

/** `null_count` as a number, or null when absent/unusable. */
function nullCountOf(stats) {
  const raw = stats?.null_count;
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === 'bigint' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/**
 * Do `rg`'s statistics *prove* that no row in it can satisfy `predicate`?
 * `false` is the safe answer and is returned for every unknown.
 * @param {import('./parquet-io.js').RowGroupInfo} rg
 * @param {import('./types.js').Predicate} predicate
 */
export function predicateExcludesRowGroup(rg, predicate) {
  const p = predicate;
  if (!p || typeof p !== 'object') return false;
  const op = p.op;

  // `a AND b` is impossible as soon as either side is; `a OR b` only when
  // every side is. A `not` would need the opposite proof ("the inner
  // predicate always matches"), which min/max cannot give, so it keeps.
  if (op === 'and') return (p.args ?? []).some((a) => predicateExcludesRowGroup(rg, a));
  if (op === 'or') return (p.args ?? []).length > 0 && p.args.every((a) => predicateExcludesRowGroup(rg, a));
  if (op === 'not') return false;

  if (typeof p.col !== 'string' || p.col.includes('[')) return false;
  const stats = rg.columns?.get(p.col)?.statistics;
  if (!stats) return false;

  if (op === 'is_null') return nullCountOf(stats) === 0;
  if (op === 'is_not_null') {
    const nulls = nullCountOf(stats);
    return nulls !== null && nulls === rg.numRows;
  }

  const min = stats.min_value;
  const max = stats.max_value;
  if (min === undefined || min === null || max === undefined || max === null) return false;

  switch (op) {
    // Parquet's min/max exclude nulls, and none of these operators matches
    // a null row (`predicate.js`'s `compareScalar` returns null, which
    // every comparison reads as "no match"), so null counts never make a
    // range prune unsound.
    case '=':
      return gt(min, p.value) || lt(max, p.value);
    case '<':
      return ge(min, p.value);
    case '<=':
      return gt(min, p.value);
    case '>':
      return le(max, p.value);
    case '>=':
      return lt(max, p.value);
    case 'between':
      return lt(max, p.low) || gt(min, p.high);
    case 'in':
      return Array.isArray(p.values) && p.values.length > 0 && p.values.every((v) => gt(min, v) || lt(max, v));
    case '!=':
    case 'not_in': {
      // Only provable when the row group collapses to one value, and every
      // row is that excluded value. A BYTE_ARRAY statistic may be
      // *truncated* by the writer, which can make two different long
      // strings share one bound and fake that collapse -- so this case is
      // restricted to statistic types that are never truncated.
      const kind = statKind(min);
      if (kind !== 'number' && kind !== 'boolean' && kind !== 'date') return false;
      if (statCompare(min, max) !== 0) return false;
      if (op === '!=') return statCompare(min, p.value) === 0;
      return Array.isArray(p.values) && p.values.some((v) => statCompare(min, v) === 0);
    }
    default:
      // like / ilike / not_like, and anything this module has never heard
      // of. A prefix `LIKE 'abc%'` *could* be decided from string bounds,
      // but only under the byte-vs-UTF-16 ordering and truncation caveats
      // above, so it is honestly left unpruned.
      return false;
  }
}

/** Visit every leaf (non-and/or/not) predicate, flagging the ones under a `not`. */
function walkLeaves(p, fn, negated = false) {
  if (!p || typeof p !== 'object') return;
  if (p.op === 'and' || p.op === 'or') {
    for (const a of p.args ?? []) walkLeaves(a, fn, negated);
    return;
  }
  if (p.op === 'not') {
    walkLeaves(p.arg, fn, true);
    return;
  }
  fn(p, negated);
}

/** Short human text for one predicate node, for `PruneStage.basis`. */
function describePredicate(p) {
  if (!p || typeof p !== 'object') return '?';
  if (p.op === 'and' || p.op === 'or') return `(${(p.args ?? []).map(describePredicate).join(` ${p.op.toUpperCase()} `)})`;
  if (p.op === 'not') return `NOT ${describePredicate(p.arg)}`;
  if (p.op === 'is_null' || p.op === 'is_not_null') return `${p.col} ${p.op.replace('_', ' ')}`;
  if (p.op === 'in' || p.op === 'not_in') return `${p.col} ${p.op} (${(p.values ?? []).length} values)`;
  if (p.op === 'between') return `${p.col} between ${JSON.stringify(p.low)} and ${JSON.stringify(p.high)}`;
  return `${p.col} ${p.op} ${JSON.stringify(p.value)}`;
}

/**
 * Prune row groups whose footer statistics prove no row can satisfy the
 * ANDed `filter.where` predicates -- the same metadata-only machinery
 * `pruneRowGroupsByBBox`/`pruneRowGroupsByTime` use, applied to the
 * structured predicate list so that a selective `where` narrows the read
 * *before* it is issued instead of only filtering rows afterwards (the
 * engine still evaluates every predicate per row; pruning never replaces
 * filtering).
 *
 * `decidable` reports whether any statistics-prunable operator was present
 * at all, and `statsSeen` whether the row groups actually carried
 * statistics for those columns -- so the estimate can say "could not
 * prune" honestly rather than implying the predicate was unselective.
 *
 * @param {import('./parquet-io.js').RowGroupInfo[]} rowGroups
 * @param {readonly import('./types.js').Predicate[]|undefined} where
 * @returns {{ selected: import('./parquet-io.js').RowGroupInfo[], stage: import('./types.js').PruneStage, decidable: boolean, statsSeen: boolean }}
 */
export function pruneRowGroupsByWhere(rowGroups, where) {
  const before = rowGroups.length;
  const predicates = (where ?? []).filter((p) => p && typeof p === 'object');
  if (predicates.length === 0) {
    return {
      selected: rowGroups,
      decidable: false,
      statsSeen: false,
      stage: { stage: 'row-group-where', before, after: before, basis: 'no where filter' },
    };
  }

  /** @type {Set<string>} */
  const decidableCols = new Set();
  let decidable = false;
  for (const p of predicates) {
    walkLeaves(p, (leaf, negated) => {
      if (negated) return;
      if (typeof leaf.col !== 'string' || leaf.col.includes('[')) return;
      if (!STATS_PRUNABLE_OPS.includes(leaf.op)) return;
      decidable = true;
      decidableCols.add(leaf.col);
    });
  }
  const statsSeen = decidable && rowGroups.some((rg) => [...decidableCols].some((c) => rg.columns?.get(c)?.statistics !== undefined));

  const selected = decidable && statsSeen ? rowGroups.filter((rg) => !predicates.some((p) => predicateExcludesRowGroup(rg, p))) : rowGroups;

  const summary = predicates.map(describePredicate).join(' AND ');
  const basis = !decidable
    ? `where[] ${summary} — no statistics-prunable operator`
    : !statsSeen
      ? `where[] ${summary} — no statistics`
      : `where[] statistics: ${summary}`;

  return {
    selected,
    decidable,
    statsSeen,
    stage: { stage: 'row-group-where', before, after: selected.length, basis },
  };
}

/**
 * A time value -- footer statistic or decoded row cell -- as epoch ms, or
 * `null` when it cannot be read as one.
 * @param {unknown} v @returns {number|null}
 */
export function toEpochMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/**
 * Average *uncompressed* bytes per row for one top-level column across a
 * set of row groups, from footer metadata alone -- `null` when the column
 * has no chunks in them, or they hold no rows.
 *
 * Uncompressed, not compressed, on purpose: this number exists to model
 * output size (`FormatPlugin.estimateBytes`'s `ctx.avgGeometryBytes`), and
 * what every output format expands from is the *decoded* WKB of a
 * geometry, not whatever the source file's codec happened to squeeze it
 * into. `total_compressed_size` would make the same dataset model a
 * different output size depending on how it was written -- zstd-19 WKB and
 * uncompressed WKB produce identical GeoJSON. There is a small upward bias
 * (page headers and the definition-level bytes of a nullable column are
 * counted in the chunk total but are not geometry), which is the safer
 * direction for a ceiling check.
 *
 * @param {import('./parquet-io.js').RowGroupInfo[]} rowGroups
 * @param {string} columnName - a top-level column name
 * @returns {number|null}
 */
export function avgColumnBytesPerRow(rowGroups, columnName) {
  let bytes = 0;
  let rows = 0;
  let seen = false;
  // Whether ANY chunk of this column, in any row group, actually declared
  // an uncompressed size. A published index built without one (finding 3:
  // `--no-uncompressed`, or statistics a publisher chose to omit) carries
  // `totalUncompressedSize: null` for every chunk, and reading that as `0`
  // used to silently model the column as zero bytes -- a real, different,
  // wrong answer, not "unknown". `null` here propagates that same honesty.
  let sawUncompressed = false;
  for (const rg of rowGroups) {
    let rgBytes = 0;
    let found = false;
    for (const [path, col] of rg.columns ?? []) {
      if (path.split('.')[0] !== columnName) continue;
      found = true;
      if (col.totalUncompressedSize !== null) {
        sawUncompressed = true;
        rgBytes += col.totalUncompressedSize || 0;
      }
    }
    if (!found) continue;
    seen = true;
    bytes += rgBytes;
    rows += rg.numRows;
  }
  if (!seen || rows === 0 || !sawUncompressed) return null;
  return bytes / rows;
}

/**
 * Exact (metadata-derived) read-bytes for a set of selected row groups,
 * given the top-level column names that will actually be fetched.
 * @param {import('./parquet-io.js').RowGroupInfo[]} rowGroups @param {string[]} columnNames
 */
export function readBytesForRowGroups(rowGroups, columnNames) {
  let bytes = 0;
  for (const rg of rowGroups) bytes += rowGroupBytesForColumns(rg, columnNames);
  return boundedExact(bytes);
}
