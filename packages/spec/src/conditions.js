// @cngeo/spec -- the condition model: a reader's query as rows of
// `{ column, op, value, kind }`, and its compilation into the ONE predicate
// vocabulary this package defines (design doc §2.2's `Predicate`) and
// `@cngeo/extract-core`'s `predicate.js` executes.
//
// WHY THIS PACKAGE, and not `extract-core` beside the evaluator. This module
// CONSTRUCTS a `FilterSpec`; it never reads a file, evaluates a predicate or
// touches the network, and its only import is this package's own
// `buildArea`. Three things settle it:
//
//   - §3.1's reason for `@cngeo/spec` existing at all, applied to predicates
//     instead of to `Area`: "a page that loads geocoder-core and extract-core
//     from a CDN must get ONE Area implementation, not two". Issue #20 asks
//     for exactly that about the predicate vocabulary, across a query panel,
//     a scene search and a raster layer's default-selection rule.
//   - A UI has to reach it. `@cngeo/maplibre` depends on `@cngeo/spec` and
//     not on `extract-core`, and in a zero-build page a static bare-specifier
//     import is an import-map line the page must carry: putting this in
//     `extract-core` would mean every page that loads `@cngeo/maplibre` --
//     `examples/geocoder-simple`, `address-search`, `geocoder-demo`,
//     `timeline-firms` today -- adds `@cngeo/extract-core` to its import map
//     or stops loading. That is the cost the 2026-11-25 amendment to §4.4
//     records paying once, knowingly, for `@cngeo/timeline`; it is not worth
//     paying again for a few hundred lines of pure functions.
//   - §3.1's package-grain rule ("new code grows an existing package") is
//     satisfied either way: no new package, no new import-map line, no new
//     dependency in any package.json.
//
// `@cngeo/extract-core` re-exports every name here, the way it already
// re-exports `CngError`, so a consumer that only knows that package (the
// parquet viewer, a layer, a store) imports it from one place.
//
// PROVENANCE. This is portolan-browser's GeoParquet/Iceberg query feature,
// moved here: `src/utils/queryBuilder.js` (the condition model, column
// typing, completion and validation) plus the list editing that lived in
// `QueryBuilder.vue`'s `add`/`setColumn`/`update`/`remove` methods. The
// operator vocabulary, the `kind` names and the validation reason strings
// are kept VERBATIM, because the browser's locale keys are built from them
// (`query.operators.<op>`, `query.errors.<reason>`): a Vue wrapper over this
// module needs no new translations.
//
// WHAT CHANGED, AND WHY. The browser compiled a condition list to an SQL
// WHERE fragment (`conditionsToSql`) and ran it through a second engine
// (squirreling) over rows hyparquet had already decoded. That is a parallel
// evaluator: two predicate vocabularies, two sets of null rules, two
// answers to the same question. Here a condition list compiles to
// `FilterSpec.where` -- `Predicate[]`, which `evaluatePredicate` executes
// and `prune.js` pushes down to row-group statistics. There is no second
// evaluator, and no SQL. Where the two disagree, `predicate.js` wins; every
// such case is named in `compileConditions`' doc comment below.
//
// THE SEAM (issue #19, the seamless raster layer). A layer or a store
// consumes this module at three points, none of which need a DOM:
//   - `columnsFromTableColumns(collection['table:columns'])` (or
//     `columnsFromParquetSchema(metadata)`) for what can be filtered;
//   - `compileConditions(conditions, { bbox, geometryColumn })` for the
//     `where`/`area`/`spatial` a query needs;
//   - `filterFromConditions(...)`, which hands back a complete `FilterSpec`
//     ready for `queryRows`/`download`/`estimate`.
// A saved default-selection rule (the raster extension's "latest where
// eo:cloud_cover < 20") is therefore the same object a query panel edits:
// `conditionsKey` identifies one, and `describeCondition` says it in words.
// Nothing here touches the network, the DOM, or a map library.

import { buildArea } from './area.js';

/**
 * The operators a reader can pick, keyed by themselves so a view can use the
 * key as a locale key (`query.operators.gte`). Verbatim from
 * portolan-browser's `queryBuilder.js`.
 * @type {Readonly<Record<string, string>>}
 */
export const OPERATORS = Object.freeze({
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  contains: 'contains',
  starts: 'starts',
  isNull: 'isNull',
  notNull: 'notNull',
  intersects: 'intersects',
  within: 'within',
  geoContains: 'geoContains',
});

const NULL_CHECKS = [OPERATORS.isNull, OPERATORS.notNull];
const ORDERED = [OPERATORS.eq, OPERATORS.ne, OPERATORS.gt, OPERATORS.gte, OPERATORS.lt, OPERATORS.lte, ...NULL_CHECKS];

/** The operators each column kind offers, in the order a picker should show them. */
export const OPERATORS_BY_KIND = Object.freeze({
  text: Object.freeze([OPERATORS.eq, OPERATORS.ne, OPERATORS.contains, OPERATORS.starts, ...NULL_CHECKS]),
  number: Object.freeze(ORDERED),
  date: Object.freeze(ORDERED),
  boolean: Object.freeze([OPERATORS.eq, OPERATORS.ne, ...NULL_CHECKS]),
  // A box in lon/lat. See `parseBbox`.
  geometry: Object.freeze([OPERATORS.intersects, OPERATORS.within, OPERATORS.geoContains, ...NULL_CHECKS]),
});

/** The kinds a filterable column can have. `other` means "not offered". */
export const CONDITION_KINDS = Object.freeze(['text', 'number', 'date', 'boolean', 'geometry']);

/** Reasons a condition is not valid. Locale keys under `query.errors` in the browser. */
export const CONDITION_ERROR_NUMBER = 'invalidNumber';
export const CONDITION_ERROR_DATE = 'invalidDate';
export const CONDITION_ERROR_BBOX = 'invalidBbox';

// The type labels each kind answers to. Iceberg's names (`long`,
// `decimal(9,2)`, `timestamptz`) and the labels portolan-browser's parquet
// loader writes are the originals; the Arrow spellings a STAC
// `table:columns` carries (`int64`, `large_string`, `timestamp[us, tz=UTC]`)
// are ADDED here -- strictly more types classified, none reclassified, which
// is what lets `columnsFromTableColumns` read a published collection.
const NUMBER_TYPE = /^(?:u?int(?:8|16|32|64)?|integer|long|bigint|smallint|tinyint|byte|short|float(?:16|32|64)?|half_float|double|number|real|decimal(?:128|256)?(?:\(.*\))?)$/;
const DATE_TYPE = /^(?:date(?:32|64)?(?:\[.*\])?|datetime|timestamp(?:tz)?(?:_ns)?(?:\[.*\])?)$/;
const TEXT_TYPE = /^(?:string|large_string|utf8|large_utf8|varchar(?:\(.*\))?|uuid)$/;
const GEOMETRY_TYPE = /^geometry(?:\((.*)\))?$/;
// The CRS values that mean lon/lat. The box the reader types is in lon/lat,
// so a geometry column is only offered when its coordinates are too.
//
// `SRID:4326` is absent on purpose: a bare `srid:` code does not say which
// authority defines it, so there is nowhere to look it up.
// `sridGeometryColumns` names those columns for a warning instead.
// `LONLAT`, `LON/LAT` and `LONGLAT` are not identifiers any authority issues:
// they are what a host calls its own coordinates when it hands rows over in
// its own words (`createMemoryDataset`'s `crs`). They belong here rather than
// in a second alias table beside the caller, which is where they used to live
// -- that table was case-sensitive, so the documented `'lonlat'` worked and
// `'LONLAT'` was refused outright.
export const LON_LAT_CRS = Object.freeze([
  '', 'OGC:CRS84', 'CRS84', 'EPSG:4326', 'WGS84', 'WGS 84', 'LONLAT', 'LON/LAT', 'LONGLAT',
]);
// `srid:0` says the geometry has no CRS, which GeoParquet recommends for
// that case. A box in the column's own numbers can still filter it.
const NO_CRS = /^SRID:0+$/i;
// The URN spellings of the same two authorities' lon/lat codes. A published
// `geometry(...)` type label or a STAC `proj:code` may carry either.
// Both authorities allow an empty version slot (`OGC::CRS84`, `EPSG::4326`):
// the URN syntax leaves the version optional, and producers write it both
// ways. The two were spelled asymmetrically here, so `OGC::CRS84` was refused
// while `EPSG::4326` was accepted.
const LON_LAT_URN = /^URN:OGC:DEF:CRS:(?:OGC:+(?:1\.3:)?CRS84|EPSG:+4326)$/;

/**
 * True when a CRS identifier names lon/lat on WGS84 -- the system an `Area`
 * is always in (`area.js`: `crs: 'EPSG:4326'`, the only legal value), and
 * the one every format writer in this project can write.
 *
 * An EMPTY or absent value counts as lon/lat: GeoParquet says a column with
 * no `crs` key "MUST use longitude, latitude based on the WGS84 datum", so
 * absence is an assertion, not an unknown. An explicit `null` is the
 * opposite ("CRS is undefined or unknown") and does NOT count -- normalize
 * that to a marker before asking (`normalizeDeclaredCrs` in
 * `@cngeo/extract-core`), because `null` stringifies to a falsy empty
 * value here.
 *
 * `SRID:0` does not count either: "no CRS assigned" is not lon/lat, even
 * though `columnKind` still offers such a column for filtering in the
 * column's own numbers.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isLonLatCrs(value) {
  if (value == null) return value === undefined;
  const label = String(value).trim().toUpperCase();
  return LON_LAT_CRS.includes(label) || LON_LAT_URN.test(label);
}

/**
 * The kind of a column from its type label. Returns `text`, `number`,
 * `date`, `boolean`, or `geometry` for a geometry column whose CRS is
 * lon/lat. A column that cannot be filtered -- a geometry in another CRS, a
 * geography, a struct, a list, raw binary -- has the kind `other`.
 *
 * A `geography` column is deliberately not offered: its edges follow the
 * sphere and every engine here measures on a plane.
 * @param {unknown} type
 * @returns {'text'|'number'|'date'|'boolean'|'geometry'|'other'}
 */
export function columnKind(type) {
  const label = (typeof type === 'string' ? type : '').trim().toLowerCase();
  if (NUMBER_TYPE.test(label)) return 'number';
  if (DATE_TYPE.test(label)) return 'date';
  if (TEXT_TYPE.test(label)) return 'text';
  if (label === 'boolean' || label === 'bool') return 'boolean';
  const geometry = label.match(GEOMETRY_TYPE);
  if (geometry) {
    const declared = (geometry[1] ?? '').trim().toUpperCase();
    if (LON_LAT_CRS.includes(declared) || NO_CRS.test(declared)) return 'geometry';
  }
  return 'other';
}

/**
 * The geometry columns whose type names its CRS with a bare `srid:` code,
 * with the `EPSG:` spelling to recommend for each. Neither a box filter nor
 * a map can place these, so a view warns about them by name.
 *
 * `srid:0` is not one of them: it names no code to resolve, `columnKind`
 * does offer such a column, and `EPSG:0` does not exist.
 * @param {readonly { name: string, type?: unknown }[]|undefined} fields
 * @returns {{ name: string, crs: string, recommend: string }[]}
 */
export function sridGeometryColumns(fields) {
  const columns = [];
  for (const field of fields ?? []) {
    const label = (typeof field.type === 'string' ? field.type : '').trim();
    const match = label.match(/^(?:geometry|geography)\((?:\s*)(SRID:(\d+))/i);
    if (match && Number(match[2]) !== 0) {
      columns.push({ name: field.name, crs: match[1].toUpperCase(), recommend: `EPSG:${match[2]}` });
    }
  }
  return columns;
}

/**
 * The columns a builder offers: those it can filter, in schema order.
 * @param {readonly { name: string, type?: unknown }[]|undefined} fields
 * @returns {{ name: string, type: unknown, kind: string }[]}
 */
export function filterableColumns(fields) {
  return (fields ?? [])
    .map((field) => ({ name: field.name, type: field.type, kind: columnKind(field.type) }))
    .filter((column) => column.kind !== 'other');
}

/**
 * A STAC `table:columns` list (or a `DatasetTable.columns`) as
 * `{ name, type, kind }`. Duplicates are collapsed, first spelling wins: a
 * `table:columns` that describes more than one file lists them one after
 * another (see `@cngeo/stac`'s `imageryProfile`).
 * @param {readonly { name: string, type?: unknown }[]|undefined} tableColumns
 * @returns {{ name: string, type: unknown, kind: string }[]}
 */
export function columnsFromTableColumns(tableColumns) {
  const seen = new Set();
  const out = [];
  for (const column of tableColumns ?? []) {
    if (!column || typeof column.name !== 'string' || seen.has(column.name)) continue;
    seen.add(column.name);
    out.push({ name: column.name, type: column.type, kind: columnKind(column.type) });
  }
  return out;
}

/** A thrift `SchemaElement` -> the type label `columnKind` reads. */
function parquetTypeLabel(el, isGroup, geometryColumn) {
  if (el.name === geometryColumn) return 'geometry';
  const logical = el.logical_type?.type;
  const converted = el.converted_type;
  // GeoParquet 2.0 / parquet-format native geometry carries its CRS in the
  // logical type; an absent one means lon/lat, per that spec.
  if (logical === 'GEOMETRY') return `geometry(${el.logical_type?.crs ?? ''})`;
  if (logical === 'GEOGRAPHY') return 'geography';
  if (isGroup) return logical === 'LIST' || converted === 'LIST' ? 'list' : logical === 'MAP' || converted === 'MAP' ? 'map' : 'struct';
  if (logical === 'TIMESTAMP' || converted === 'TIMESTAMP_MILLIS' || converted === 'TIMESTAMP_MICROS') return 'timestamp';
  if (logical === 'DATE' || converted === 'DATE') return 'date';
  if (el.type === 'INT96') return 'timestamp'; // the legacy timestamp
  if (logical === 'UUID') return 'uuid';
  if (logical === 'DECIMAL' || converted === 'DECIMAL') return 'decimal';
  if (logical === 'STRING' || converted === 'UTF8' || converted === 'ENUM' || logical === 'ENUM') return 'string';
  if (el.type === 'BOOLEAN') return 'boolean';
  if (el.type === 'INT32') return 'int32';
  if (el.type === 'INT64') return 'int64';
  if (el.type === 'FLOAT') return 'float32';
  if (el.type === 'DOUBLE') return 'double';
  return 'binary';
}

/**
 * A parquet footer's own schema as `{ name, type, kind }`, one entry per
 * TOP-LEVEL column -- the same walk `estimate.js` uses, so a `bbox` struct
 * is one column here exactly as it is to a read projection.
 *
 * GeoParquet 1.x stores geometry as plain WKB `BYTE_ARRAY`, which no schema
 * can tell from any other binary column: pass `options.geometryColumn` (the
 * descriptor's `table.geometryColumn`, or the `geo` metadata's
 * `primary_column`) to have that one typed `geometry`. A 2.0 native
 * `GEOMETRY` logical type is recognised without it.
 * @param {{ schema: readonly object[] }} metadata A hyparquet `FileMetaData`.
 * @param {{ geometryColumn?: string }} [options]
 * @returns {{ name: string, type: string, kind: string }[]}
 */
export function columnsFromParquetSchema(metadata, options = {}) {
  return topLevelSchemaElements(metadata?.schema ?? []).map((c) => {
    const type = parquetTypeLabel(c.el, c.isGroup, options.geometryColumn);
    return { name: c.name, type, kind: columnKind(type) };
  });
}

/**
 * Top-level columns of a parquet schema, with each one's own
 * `SchemaElement`. A deliberately small copy of `estimate.js`'s private
 * `topLevelSchemaColumns` walk: that one answers a read projection's
 * question (is this a plain struct? what are its fields?) and this one
 * answers a type question, and importing it would make this module depend on
 * the whole estimate/plan graph for a tree walk.
 * @param {readonly { name: string, num_children?: number }[]} schema
 */
function topLevelSchemaElements(schema) {
  function subtreeSize(index) {
    const numChildren = schema[index].num_children ?? 0;
    let size = 1;
    let seen = 0;
    while (seen < numChildren) {
      size += subtreeSize(index + size);
      seen += 1;
    }
    return size;
  }
  const out = [];
  let i = 1; // schema[0] is the synthetic root
  while (i < schema.length) {
    const el = schema[i];
    out.push({ name: el.name, isGroup: (el.num_children ?? 0) > 0, el });
    i += subtreeSize(i);
  }
  return out;
}

/** Does `op` need a value beside it? @param {string} op */
export function needsValue(op) {
  return !NULL_CHECKS.includes(op);
}

// Row ids, so a view can key its rows and keep focus across a rebuild. Not
// part of the model's identity: `conditionsKey` ignores them.
let nextId = 0;

/**
 * A new condition on `column`, with that kind's first operator and an empty
 * value (`'true'` for a boolean, which has no empty state). Port of
 * `QueryBuilder.vue`'s `add()`.
 * @param {{ name: string, type?: unknown, kind?: string }} column
 * @returns {{ id: number, column: string, kind: string, op: string, value: string }}
 */
export function newCondition(column) {
  const kind = column.kind ?? columnKind(column.type);
  return { id: ++nextId, column: column.name, kind, op: OPERATORS_BY_KIND[kind][0], value: defaultValue(kind) };
}

function defaultValue(kind) {
  return kind === 'boolean' ? 'true' : '';
}

/** `conditions` with one more row, on the first filterable column. No columns: unchanged. */
export function addCondition(conditions, columns) {
  const column = (columns ?? [])[0];
  if (!column) return [...(conditions ?? [])];
  return [...(conditions ?? []), newCondition(column)];
}

/** `conditions` with row `index` removed. */
export function removeCondition(conditions, index) {
  return (conditions ?? []).filter((_, at) => at !== index);
}

/** `conditions` with `patch` merged into row `index`. */
export function patchCondition(conditions, index, patch) {
  return (conditions ?? []).map((condition, at) => (at === index ? { ...condition, ...patch } : condition));
}

/**
 * Point row `index` at another column, keeping the operator and the value
 * when the new column takes them. Port of `QueryBuilder.vue`'s `setColumn()`.
 * An unknown column name leaves the list alone.
 */
export function retargetCondition(conditions, index, name, columns) {
  const column = (columns ?? []).find((c) => c.name === name);
  const current = (conditions ?? [])[index];
  if (!column || !current) return [...(conditions ?? [])];
  const kind = column.kind ?? columnKind(column.type);
  const operators = OPERATORS_BY_KIND[kind];
  const keep = current.kind === kind && operators.includes(current.op);
  return patchCondition(conditions, index, {
    column: name,
    kind,
    op: keep ? current.op : operators[0],
    value: keep ? current.value : defaultValue(kind),
  });
}

/**
 * The columns a view should offer for one row. A column of an earlier
 * snapshot may be gone from this one; the row keeps naming it, so the reader
 * still sees what the query reads. Port of `QueryBuilder.vue`'s
 * `columnsFor()`.
 */
export function columnsForCondition(condition, columns) {
  const list = columns ?? [];
  if (!condition?.column || list.some((column) => column.name === condition.column)) return list;
  return [...list, { name: condition.column, type: condition.kind, kind: condition.kind }];
}

/** A condition the reader has finished. An unfinished row is a row in progress, and a run leaves it out. */
export function isCompleteCondition(condition) {
  if (!condition?.column || !condition.op) return false;
  if (!needsValue(condition.op)) return true;
  return String(condition.value ?? '').trim() !== '';
}

/** Only the finished conditions, in order. */
export function completeConditions(conditions) {
  return (conditions ?? []).filter(isCompleteCondition);
}

function parseNumber(value) {
  const text = String(value).trim();
  const number = Number(text);
  return text !== '' && Number.isFinite(number) ? number : null;
}

/**
 * A box from text: `xmin, ymin, xmax, ymax` in lon/lat, split by commas or
 * spaces. Returns the four numbers, or null when the text is not a box.
 * @param {unknown} value
 * @returns {number[]|null}
 */
export function parseBbox(value) {
  const parts = String(value).trim().split(/[\s,]+/);
  if (parts.length !== 4) return null;
  const box = parts.map(Number);
  if (!box.every(Number.isFinite)) return null;
  const [xmin, ymin, xmax, ymax] = box;
  return xmin <= xmax && ymin <= ymax ? box : null;
}

// A date the platform can parse, and that reads as a date rather than as
// something `Date.parse` merely tolerates (`Jan 5 2024`, `2024/03/01`).
// Requiring the ISO prefix is portolan-browser's rule, kept: it is the
// shape every form the compiler below resolves to a timestamp starts with
// (`2024-03-01`, `2024-03-01T10:30:00`, `2024-03-01 10:30:00`, an ISO
// string with a zone).
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function parseDate(value) {
  const text = String(value).trim();
  if (!ISO_DATE_PREFIX.test(text)) return null;
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

/**
 * The first problem in `conditions`, or null: `{ index, reason }` with a
 * `CONDITION_ERROR_*` reason, so a view can name the row. `index` counts
 * COMPLETE conditions, as portolan-browser's did. The compilers below assume
 * the conditions passed this check.
 * @param {readonly object[]|undefined} conditions
 * @returns {{ index: number, reason: string }|null}
 */
export function validateConditions(conditions) {
  const list = completeConditions(conditions);
  for (let index = 0; index < list.length; index++) {
    const { kind, op, value } = list[index];
    if (!needsValue(op)) continue;
    if (kind === 'number' && parseNumber(value) === null) return { index, reason: CONDITION_ERROR_NUMBER };
    if (kind === 'date' && parseDate(value) === null) return { index, reason: CONDITION_ERROR_DATE };
    if (kind === 'geometry' && parseBbox(value) === null) return { index, reason: CONDITION_ERROR_BBOX };
  }
  return null;
}

/** The columns `conditions` read, once each. */
export function conditionColumns(conditions) {
  return [...new Set(completeConditions(conditions).map((condition) => condition.column))];
}

/**
 * One string for a condition list, so a cache (or a saved selection rule)
 * can tell two queries apart. Row ids are not part of it.
 */
export function conditionsKey(conditions) {
  return JSON.stringify(completeConditions(conditions).map(({ column, op, value }) => [column, op, value ?? '']));
}

const COMPARE_OPS = Object.freeze({
  [OPERATORS.eq]: '=',
  [OPERATORS.ne]: '!=',
  [OPERATORS.gt]: '>',
  [OPERATORS.gte]: '>=',
  [OPERATORS.lt]: '<',
  [OPERATORS.lte]: '<=',
});

// LIKE's own metacharacters. A reader typing them into a "contains" or
// "starts with" box means them literally; `predicate.js`'s `likeToRegExp`
// reads them as wildcards and offers no escape. `compileConditions` reports
// this as a warning rather than silently changing what the query means.
const LIKE_WILDCARDS = /[%_]/;

/**
 * The operators that compile to a LIKE, and so carry the reader's text into
 * a pattern unescaped. Kept as a set beside `conditionToPredicate`'s two
 * `ilike` branches so that adding a third there without warning about its
 * wildcards is a test failure, not a silent one: `starts` shipped exactly
 * that way -- `foo_bar` matched `fooXbar` and nothing said so.
 */
const LIKE_OPS = Object.freeze([OPERATORS.contains, OPERATORS.starts]);

/** A decimal literal that names a whole number, as an exact BigInt, or null. */
function integerLiteral(text) {
  const match = /^([+-]?\d+)(?:\.0*)?$/.exec(text);
  return match ? BigInt(match[1].replace(/^\+/, '')) : null;
}

/**
 * Does this value lose digits on its way to a JavaScript `number`?
 *
 * Asked of the PARSED value rather than of a `/^-?\d+$/` spelling, which
 * missed `9007199254740993.0` and `+9007199254740993` -- both round, and
 * both used to compile silently.
 *
 * An integer literal is compared with the double EXACTLY, through BigInt, so
 * a large value that happens to be representable does not warn. Past that,
 * the test is magnitude: a literal in exponent notation above the
 * exactly-representable integer range warns even when it is representable
 * (`1e20`), which is the safe direction for a warning. A fraction INSIDE
 * that range is an ordinary double and is not what this is about.
 */
function losesPrecision(value) {
  const text = String(value ?? '').trim();
  const n = parseNumber(text);
  if (n === null || Number.isSafeInteger(n)) return false;
  const exact = integerLiteral(text);
  if (exact !== null) return exact !== BigInt(n);
  return Math.abs(n) > Number.MAX_SAFE_INTEGER;
}

/** The scalar a condition's text stands for, by kind. @returns {string|number|boolean} */
function scalarValue(condition) {
  const text = String(condition.value ?? '').trim();
  if (condition.kind === 'number') return parseNumber(text) ?? Number.NaN;
  // Case-folded: the value is `'true'`/`'false'` when it comes from this
  // package's own `defaultValue`/a `<select>`, but a saved rule, a URL
  // parameter or a non-JavaScript producer can spell it `True`, which
  // `=== 'true'` would read as FALSE -- the opposite of what was asked.
  if (condition.kind === 'boolean') return text.toLowerCase() === 'true';
  // Epoch milliseconds, NOT the text: hyparquet decodes a DATE/TIMESTAMP
  // column to a `Date`, and `compareScalar` compares a Date against a
  // number. Against a string it would compare a number with a string, which
  // in JavaScript is false in BOTH directions -- `compareScalar` would
  // report "equal" and `=` would match every row. See `compileConditions`.
  if (condition.kind === 'date') return parseDate(text) ?? Number.NaN;
  return text;
}

/**
 * One attribute condition -> one `Predicate`, or null when the operator is
 * not an attribute test (a geometry box; see `compileConditions`).
 * @param {{ column: string, kind: string, op: string, value?: unknown }} condition
 * @returns {import('./types.js').Predicate|null}
 */
export function conditionToPredicate(condition) {
  const col = condition.column;
  if (condition.op === OPERATORS.isNull) return { col, op: 'is_null' };
  if (condition.op === OPERATORS.notNull) return { col, op: 'is_not_null' };
  if (condition.op === OPERATORS.contains) return { col, op: 'ilike', value: `%${String(condition.value ?? '')}%` };
  if (condition.op === OPERATORS.starts) return { col, op: 'ilike', value: `${String(condition.value ?? '')}%` };
  const compare = COMPARE_OPS[condition.op];
  if (!compare) return null;
  return { col, op: compare, value: scalarValue(condition) };
}

/** `where` for a condition list: every attribute condition, ANDed (FilterSpec.where is ANDed). */
export function whereFromConditions(conditions) {
  return compileConditions(conditions).where;
}

/** The four comparisons that say "this row's bbox lies inside `box`". */
function bboxWithin(covering, box) {
  const [xmin, ymin, xmax, ymax] = box;
  const path = (field) => {
    if (covering.kind === 'struct') {
      const fields = covering.fields ?? { xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' };
      return `${covering.column}.${fields[field]}`;
    }
    return covering[field];
  };
  return {
    op: 'and',
    args: [
      { col: path('xmin'), op: '>=', value: xmin },
      { col: path('ymin'), op: '>=', value: ymin },
      { col: path('xmax'), op: '<=', value: xmax },
      { col: path('ymax'), op: '<=', value: ymax },
    ],
  };
}

/**
 * A condition list -> what a `FilterSpec` needs: the ANDed `where`, the
 * `area`/`spatial` a geometry box asks for, and an honest account of
 * anything this predicate model cannot say.
 *
 * Run `validateConditions` first; an invalid value compiles to `NaN`, which
 * `compareScalar` refuses (every comparison false), so a query would quietly
 * return nothing.
 *
 * HOW THE BROWSER'S OPERATORS MAP. Eleven of thirteen are exact:
 *
 * | condition      | predicate                   | |
 * |---|---|---|
 * | `eq`/`ne`/`gt`/`gte`/`lt`/`lte` | `=`/`!=`/`<`/`<=`/`>`/`>=` | 1:1, including SQL's null rule: `compareScalar` returns `null` for a null operand and every comparison on it is false, exactly as `col <> 'x'` on a NULL row is NULL and excludes it. |
 * | `isNull`/`notNull` | `is_null`/`is_not_null` | 1:1, on a column of any kind, geometry included. |
 * | `starts`        | `ilike` `value%`            | Case-insensitive, as the browser's `STRPOS(LOWER(..)) = 1` was -- but see divergence 1, which it shares with `contains`. |
 * | `within`        | four comparisons on the bbox covering | 1:1 and EXACT: a geometry lies inside an axis-aligned box exactly when its bounding box does. Needs `options.bbox`; without a covering it is unsupported. |
 * | `intersects`    | `area` + `spatial.mode: 'intersects'` | 1:1, and better: the engine's bbox prune plus an exact edge test, not a box-against-box guess. Only one area per `FilterSpec`, so only the first `intersects` compiles. |
 *
 * Two diverge, and `predicate.js` wins:
 *
 *  1. `contains` and `starts` become `ilike` `%value%` and `value%`. The
 *     browser used `STRPOS(LOWER(col), LOWER(text))`, where a `%` or `_` in
 *     the text matches itself. `likeToRegExp` reads both as wildcards and
 *     has no escape. Adding one would mean a new operator in the shared
 *     predicate vocabulary -- which `prune.js`, the Python reader and the
 *     serialized `FilterSpec` all have to agree on -- for a character almost
 *     no reader types. So the compile is the plain `ilike`, and a value
 *     containing either character comes back as a `like-wildcards` warning
 *     for a view to show. BOTH operators warn: `starts` shipped with the
 *     same unescaped pattern and no warning at all, so `foo_bar` matched
 *     `fooXbar` silently. `LIKE_OPS` is the list, beside the two branches in
 *     `conditionToPredicate` that build the patterns.
 *  2. A `number` condition becomes a JSON `number`. The browser emitted a
 *     BigInt SQL literal for an integer past 2^53 so that
 *     `9007199254740993` did not match `…92`. `ScalarValue` is
 *     `string|number|boolean|null` by design -- a `FilterSpec` is embedded
 *     in a shareable `DownloadRequest` and must survive `JSON.stringify` --
 *     so the exactness is lost here, and such a value comes back as a
 *     `number-precision` warning. The test is `losesPrecision`, which asks
 *     the PARSED value, not the spelling: `9007199254740993.0` and
 *     `+9007199254740993` round exactly as the bare digits do. (A caller
 *     that needs the exactness can put a `BigInt` into the compiled `where`:
 *     both `evaluatePredicate` and `prune.js`'s `predicateExcludesRowGroup`
 *     compare BigInts exactly. It is the serialized form, not the evaluator,
 *     that rules it out.)
 *
 * And one has no predicate at all: `geoContains` ("the geometry contains
 * this box") is a real containment test on decoded geometry, which neither
 * `predicate.js` nor `SpatialFilter` offers. It is reported as unsupported
 * rather than approximated -- a bbox-level answer would be WRONG, not
 * merely loose, for any concave shape.
 *
 * @param {readonly object[]|undefined} conditions
 * @param {{ bbox?: import('./types.js').BboxCovering, geometryColumn?: string, areaName?: string }} [options]
 *   `bbox` is the dataset's covering (`table.bbox`), which `within` needs.
 *   `geometryColumn` is the dataset's own geometry column: an `intersects`
 *   on any OTHER geometry column is unsupported, because `SpatialFilter`
 *   applies to the dataset's geometry, not to a column of the query's choice.
 * @returns {{
 *   where: import('./types.js').Predicate[],
 *   area: import('@cngeo/spec').Area|null,
 *   spatial: { mode: 'intersects' }|null,
 *   warnings: { index: number, column: string, code: string }[],
 *   unsupported: { index: number, column: string, op: string, reason: string }[],
 * }}
 */
export function compileConditions(conditions, options = {}) {
  const list = completeConditions(conditions);
  /** @type {import('./types.js').Predicate[]} */
  const where = [];
  const warnings = [];
  const unsupported = [];
  let area = null;

  list.forEach((condition, index) => {
    const { column, kind, op } = condition;
    const note = (code) => warnings.push({ index, column, code });
    const refuse = (reason) => unsupported.push({ index, column, op, reason });

    if (LIKE_OPS.includes(op) && LIKE_WILDCARDS.test(String(condition.value ?? ''))) note('like-wildcards');
    if (kind === 'number' && needsValue(op) && losesPrecision(condition.value)) note('number-precision');

    if (kind !== 'geometry' || op === OPERATORS.isNull || op === OPERATORS.notNull) {
      const predicate = conditionToPredicate(condition);
      if (predicate) where.push(predicate);
      else refuse('unknown-operator');
      return;
    }

    const box = parseBbox(condition.value);
    if (!box) return refuse('invalid-box'); // validateConditions should have caught this
    if (op === OPERATORS.within) {
      const covering = options.bbox;
      if (!covering || covering.kind === 'none' || covering.kind === 'native') return refuse('no-bbox-covering');
      where.push(bboxWithin(covering, box));
      return;
    }
    if (op === OPERATORS.intersects) {
      if (options.geometryColumn && column !== options.geometryColumn) return refuse('not-the-geometry-column');
      if (area) return refuse('one-area-per-filter');
      area = buildArea({
        name: options.areaName ?? 'Query box',
        geometry: { type: 'Polygon', coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]] },
        source: 'draw',
        features: [],
      });
      return;
    }
    refuse('no-predicate');
  });

  return { where, area, spatial: area ? { mode: 'intersects' } : null, warnings, unsupported };
}

/**
 * A complete `FilterSpec` (plus the `Area` it wants) for a condition list --
 * the seam a layer, a store or an example hands straight to `queryRows`,
 * `estimate` or `download`.
 *
 * `options.base` is a FilterSpec to extend: its own `where` is kept and the
 * conditions are ANDed onto it, so a layer's default-selection rule and a
 * reader's extra conditions compose instead of replacing each other. An
 * `area` the conditions ask for wins over `options.area`, because the reader
 * typed it last.
 *
 * @param {readonly object[]|undefined} conditions
 * @param {{
 *   base?: import('./types.js').FilterSpec,
 *   bbox?: import('./types.js').BboxCovering,
 *   geometryColumn?: string,
 *   area?: import('@cngeo/spec').Area|null,
 *   limit?: number,
 *   columns?: import('./types.js').ColumnProjection,
 *   time?: import('./types.js').TimeFilter,
 * }} [options]
 * @returns {{ filter: import('./types.js').FilterSpec, area: import('@cngeo/spec').Area|null, warnings: object[], unsupported: object[] }}
 */
export function filterFromConditions(conditions, options = {}) {
  const compiled = compileConditions(conditions, options);
  const base = options.base ?? {};
  const where = [...(base.where ?? []), ...compiled.where];
  const spatial = compiled.spatial ?? base.spatial ?? { mode: 'intersects' };
  /** @type {any} */
  const filter = {
    ...base,
    spec: 'cng-filter/1.0',
    spatial,
    ...(where.length ? { where } : {}),
  };
  const time = options.time ?? base.time;
  if (time) filter.time = time;
  const columns = options.columns ?? base.columns;
  if (columns) filter.columns = columns;
  const limit = options.limit ?? base.limit;
  if (limit !== undefined) filter.limit = limit;
  return {
    filter,
    area: compiled.area ?? options.area ?? null,
    warnings: compiled.warnings,
    unsupported: compiled.unsupported,
  };
}

const OPERATOR_WORDS = Object.freeze({
  eq: 'is',
  ne: 'is not',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  contains: 'contains',
  starts: 'starts with',
  isNull: 'is empty',
  notNull: 'is not empty',
  intersects: 'intersects',
  within: 'is within',
  geoContains: 'contains',
});

/**
 * One condition in words, for a status line, a layer's subtitle or a saved
 * rule's label. English only and deliberately so: a localized view
 * (portolan-browser) builds its own text from `op` as a locale key.
 * @param {{ column: string, op: string, value?: unknown }} condition
 */
export function describeCondition(condition) {
  const word = OPERATOR_WORDS[condition.op] ?? condition.op;
  if (!needsValue(condition.op)) return `${condition.column} ${word}`;
  return `${condition.column} ${word} ${String(condition.value ?? '').trim()}`;
}

/** A condition list in words, ANDed. Empty list: an empty string. */
export function describeConditions(conditions) {
  return completeConditions(conditions).map(describeCondition).join(' and ');
}
