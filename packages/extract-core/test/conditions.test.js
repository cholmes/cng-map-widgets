// @cngeo/extract-core -- the condition model (@cngeo/spec's conditions.js),
// tested HERE, beside the evaluator it compiles for.
//
// The point of this file is the CONVERGENCE: every test that compiles a
// condition also EVALUATES the predicate it compiled to, with
// `evaluatePredicate`, against a row. A mapping that type-checks but answers
// the question differently from the browser it came from would pass a
// compile-only test and fail here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPERATORS,
  OPERATORS_BY_KIND,
  CONDITION_ERROR_NUMBER,
  CONDITION_ERROR_DATE,
  CONDITION_ERROR_BBOX,
  columnKind,
  isLonLatCrs,
  sridGeometryColumns,
  filterableColumns,
  columnsFromTableColumns,
  columnsFromParquetSchema,
  needsValue,
  newCondition,
  addCondition,
  removeCondition,
  patchCondition,
  retargetCondition,
  columnsForCondition,
  isCompleteCondition,
  completeConditions,
  parseBbox,
  validateConditions,
  conditionColumns,
  conditionsKey,
  conditionToPredicate,
  whereFromConditions,
  compileConditions,
  filterFromConditions,
  describeConditions,
} from '@cngeo/spec';
import { evaluatePredicate, evaluateWhere } from '../src/predicate.js';
import { predicateExcludesRowGroup, STATS_PRUNABLE_OPS } from '../src/prune.js';

/** One finished condition. */
const cond = (column, kind, op, value) => ({ id: 1, column, kind, op, value });

/** Compile one condition and evaluate its single predicate against `row`. */
function matches(condition, row) {
  const { where, unsupported } = compileConditions([condition]);
  assert.deepEqual(unsupported, [], 'expected the condition to compile');
  return evaluateWhere(where, row);
}

// --- column typing ---------------------------------------------------------

test('columnKind reads the Iceberg type names portolan-browser used', () => {
  assert.equal(columnKind('long'), 'number');
  assert.equal(columnKind('decimal(9,2)'), 'number');
  assert.equal(columnKind('timestamptz'), 'date');
  assert.equal(columnKind('string'), 'text');
  assert.equal(columnKind('uuid'), 'text');
  assert.equal(columnKind('boolean'), 'boolean');
  assert.equal(columnKind('geometry'), 'geometry');
  assert.equal(columnKind('geometry(OGC:CRS84)'), 'geometry');
  assert.equal(columnKind('geometry(srid:0)'), 'geometry');
});

test('isLonLatCrs: the one vocabulary every CRS refusal in this project shares', () => {
  // `columnKind` reads it out of a type label; `@cngeo/extract-core`'s
  // `normalizeDeclaredCrs` and its `download()` gate read it out of a
  // dataset's declared `table.crs`. One list, so a column a query panel
  // offers and a file a writer accepts can never disagree.
  for (const yes of ['OGC:CRS84', 'crs84', 'EPSG:4326', ' epsg:4326 ', 'WGS84', 'WGS 84', 'urn:ogc:def:crs:OGC:1.3:CRS84', 'urn:ogc:def:crs:EPSG::4326', '', undefined]) {
    assert.equal(isLonLatCrs(yes), true, `${JSON.stringify(yes)} is lon/lat`);
  }
  for (const no of ['EPSG:28992', 'EPSG:3857', 'SRID:0', 'SRID:4326', 'UNKNOWN', null]) {
    assert.equal(isLonLatCrs(no), false, `${JSON.stringify(no)} is not lon/lat`);
  }
  // An explicit null is not an absent value: GeoParquet gives them opposite
  // meanings, and only absence means CRS84.
  assert.notEqual(isLonLatCrs(null), isLonLatCrs(undefined));
});

test('columnKind refuses what no box filter can compare', () => {
  // A geometry in a CRS that is not lon/lat: the reader's box is in lon/lat.
  assert.equal(columnKind('geometry(EPSG:32615)'), 'other');
  assert.equal(columnKind('geometry(SRID:4326)'), 'other');
  // Geography measures on the sphere; every engine here measures on a plane.
  assert.equal(columnKind('geography(OGC:CRS84)'), 'other');
  assert.equal(columnKind('struct<a: int>'), 'other');
  assert.equal(columnKind('list<element: string>'), 'other');
  assert.equal(columnKind('binary'), 'other');
  assert.equal(columnKind(undefined), 'other');
});

test('columnKind also reads the Arrow spellings a STAC table:columns carries', () => {
  assert.equal(columnKind('int64'), 'number');
  assert.equal(columnKind('double'), 'number');
  assert.equal(columnKind('uint8'), 'number');
  assert.equal(columnKind('timestamp[us, tz=UTC]'), 'date');
  assert.equal(columnKind('large_string'), 'text');
});

test('columnsFromTableColumns types a real STAC collection and collapses its repeats', () => {
  // NAIP's collection lists two files' columns one after the other.
  const columns = columnsFromTableColumns([
    { name: 'id', type: 'string' },
    { name: 'geometry', type: 'binary' },
    { name: 'datetime', type: 'timestamp[us, tz=UTC]' },
    { name: 'naip:year', type: 'int64' },
    { name: 'assets', type: 'struct<image: struct<href: string>>' },
    { name: 'id', type: 'string' },
  ]);
  assert.deepEqual(columns.map((c) => c.name), ['id', 'geometry', 'datetime', 'naip:year', 'assets']);
  assert.deepEqual(filterableColumns(columns).map((c) => [c.name, c.kind]), [
    ['id', 'text'],
    ['datetime', 'date'],
    ['naip:year', 'number'],
  ]);
});

test('columnsFromParquetSchema walks top-level columns, bbox struct as one', () => {
  // The FTW Liechtenstein footer, verbatim.
  const schema = [
    { name: 'schema', num_children: 5 },
    { name: 'confidence', type: 'FLOAT' },
    { name: 'id', type: 'BYTE_ARRAY', converted_type: 'UTF8', logical_type: { type: 'STRING' } },
    { name: 'determination:datetime', type: 'INT64', converted_type: 'TIMESTAMP_MILLIS', logical_type: { type: 'TIMESTAMP' } },
    { name: 'bbox', num_children: 4 },
    { name: 'xmin', type: 'DOUBLE' },
    { name: 'ymin', type: 'DOUBLE' },
    { name: 'xmax', type: 'DOUBLE' },
    { name: 'ymax', type: 'DOUBLE' },
    { name: 'geometry', type: 'BYTE_ARRAY' },
  ];
  const columns = columnsFromParquetSchema({ schema }, { geometryColumn: 'geometry' });
  assert.deepEqual(columns.map((c) => [c.name, c.kind]), [
    ['confidence', 'number'],
    ['id', 'text'],
    ['determination:datetime', 'date'],
    ['bbox', 'other'],
    ['geometry', 'geometry'],
  ]);
});

test('columnsFromParquetSchema recognises a native GEOMETRY logical type with no help', () => {
  const schema = [
    { name: 'schema', num_children: 2 },
    { name: 'geometry', type: 'BYTE_ARRAY', logical_type: { type: 'GEOMETRY', crs: 'OGC:CRS84' } },
    { name: 'other_geom', type: 'BYTE_ARRAY', logical_type: { type: 'GEOMETRY', crs: 'EPSG:32615' } },
  ];
  assert.deepEqual(columnsFromParquetSchema({ schema }).map((c) => c.kind), ['geometry', 'other']);
});

test('sridGeometryColumns names the columns nothing can place, and not srid:0', () => {
  assert.deepEqual(
    sridGeometryColumns([
      { name: 'a', type: 'geometry(SRID:3857)' },
      { name: 'b', type: 'geometry(srid:0)' },
      { name: 'c', type: 'geometry(OGC:CRS84)' },
    ]),
    [{ name: 'a', crs: 'SRID:3857', recommend: 'EPSG:3857' }],
  );
});

// --- the editable list -----------------------------------------------------

test('a new condition takes its kind first operator and an empty value', () => {
  const c = newCondition({ name: 'confidence', type: 'float32' });
  assert.equal(c.column, 'confidence');
  assert.equal(c.kind, 'number');
  assert.equal(c.op, OPERATORS.eq);
  assert.equal(c.value, '');
  // A boolean has no empty state, so it starts true -- as the browser did.
  assert.equal(newCondition({ name: 'ok', type: 'boolean' }).value, 'true');
});

test('addCondition/removeCondition/patchCondition keep the list immutable', () => {
  const columns = filterableColumns([{ name: 'confidence', type: 'float32' }, { name: 'id', type: 'string' }]);
  const one = addCondition([], columns);
  assert.equal(one.length, 1);
  assert.equal(one[0].column, 'confidence');
  const two = addCondition(one, columns);
  assert.equal(one.length, 1, 'the input list is not mutated');
  const patched = patchCondition(two, 1, { value: '0.9' });
  assert.equal(patched[1].value, '0.9');
  assert.equal(two[1].value, '');
  assert.equal(removeCondition(patched, 0).length, 1);
  assert.deepEqual(addCondition([], []), [], 'no columns, no row');
});

test('retargetCondition keeps the operator and value when the new column takes them', () => {
  const columns = filterableColumns([
    { name: 'confidence', type: 'float32' },
    { name: 'gsd', type: 'double' },
    { name: 'id', type: 'string' },
  ]);
  const list = [cond('confidence', 'number', OPERATORS.gte, '0.9')];
  const sameKind = retargetCondition(list, 0, 'gsd', columns);
  assert.deepEqual(sameKind[0], { id: 1, column: 'gsd', kind: 'number', op: OPERATORS.gte, value: '0.9' });
  // text has no `gte`, so both the operator and the value are reset.
  const otherKind = retargetCondition(list, 0, 'id', columns);
  assert.deepEqual(otherKind[0], { id: 1, column: 'id', kind: 'text', op: OPERATORS.eq, value: '' });
  assert.deepEqual(retargetCondition(list, 0, 'nope', columns), list, 'an unknown column changes nothing');
});

test('columnsForCondition keeps naming a column this snapshot no longer has', () => {
  const columns = [{ name: 'id', type: 'string', kind: 'text' }];
  const gone = cond('was_here', 'number', OPERATORS.eq, '1');
  assert.deepEqual(columnsForCondition(gone, columns).map((c) => c.name), ['id', 'was_here']);
  assert.equal(columnsForCondition(cond('id', 'text', OPERATORS.eq, 'x'), columns).length, 1);
});

test('a row in progress is not complete, and a null check needs no value', () => {
  assert.equal(isCompleteCondition(cond('a', 'text', OPERATORS.eq, '')), false);
  assert.equal(isCompleteCondition(cond('a', 'text', OPERATORS.eq, '   ')), false);
  assert.equal(isCompleteCondition(cond('a', 'text', OPERATORS.isNull, '')), true);
  assert.equal(isCompleteCondition({ column: '', op: OPERATORS.isNull }), false);
  assert.equal(needsValue(OPERATORS.notNull), false);
  assert.equal(completeConditions([cond('a', 'text', OPERATORS.eq, ''), cond('b', 'text', OPERATORS.eq, 'x')]).length, 1);
});

// --- validation ------------------------------------------------------------

test('validation names the row and the reason, counting complete rows only', () => {
  assert.equal(validateConditions([cond('a', 'number', OPERATORS.eq, '12.5')]), null);
  assert.deepEqual(validateConditions([cond('a', 'number', OPERATORS.eq, 'twelve')]), { index: 0, reason: CONDITION_ERROR_NUMBER });
  assert.deepEqual(
    validateConditions([cond('a', 'text', OPERATORS.eq, ''), cond('b', 'date', OPERATORS.gte, '2024/03/01')]),
    { index: 0, reason: CONDITION_ERROR_DATE },
  );
  assert.deepEqual(validateConditions([cond('g', 'geometry', OPERATORS.intersects, '1 2 3')]), { index: 0, reason: CONDITION_ERROR_BBOX });
  // A null check is never invalid, whatever is in its value box.
  assert.equal(validateConditions([cond('a', 'number', OPERATORS.isNull, 'junk')]), null);
});

test('a date must look like a date, not merely parse', () => {
  // `Date.parse` tolerates both of these; the browser refused them and so does this.
  assert.ok(validateConditions([cond('t', 'date', OPERATORS.gte, 'Jan 5 2024')]));
  assert.ok(validateConditions([cond('t', 'date', OPERATORS.gte, '2024/03/01')]));
  assert.equal(validateConditions([cond('t', 'date', OPERATORS.gte, '2024-03-01T10:30:00Z')]), null);
});

test('parseBbox takes commas or spaces and refuses an inverted box', () => {
  assert.deepEqual(parseBbox(' 9.4, 47.0 ,9.6, 47.3 '), [9.4, 47, 9.6, 47.3]);
  assert.deepEqual(parseBbox('9.4 47.0 9.6 47.3'), [9.4, 47, 9.6, 47.3]);
  assert.equal(parseBbox('9.6 47.0 9.4 47.3'), null);
  assert.equal(parseBbox('9.4 47.0 9.6'), null);
});

// --- compilation, checked by evaluation ------------------------------------

test('the comparison operators map 1:1 and answer as predicate.js answers', () => {
  const row = { confidence: 0.9 };
  assert.equal(matches(cond('confidence', 'number', OPERATORS.eq, '0.9'), row), true);
  assert.equal(matches(cond('confidence', 'number', OPERATORS.ne, '0.9'), row), false);
  assert.equal(matches(cond('confidence', 'number', OPERATORS.gt, '0.8'), row), true);
  assert.equal(matches(cond('confidence', 'number', OPERATORS.gte, '0.9'), row), true);
  assert.equal(matches(cond('confidence', 'number', OPERATORS.lt, '0.9'), row), false);
  assert.equal(matches(cond('confidence', 'number', OPERATORS.lte, '0.9'), row), true);
});

test("SQL's null rule survives: no comparison matches a null, not even `is not`", () => {
  const row = { name: null };
  assert.equal(matches(cond('name', 'text', OPERATORS.eq, 'x'), row), false);
  // `col <> 'x'` on a NULL row is NULL in SQL, which excludes it. Same here.
  assert.equal(matches(cond('name', 'text', OPERATORS.ne, 'x'), row), false);
  assert.equal(matches(cond('name', 'text', OPERATORS.contains, 'x'), row), false);
  assert.equal(matches(cond('name', 'text', OPERATORS.isNull, ''), row), true);
  assert.equal(matches(cond('name', 'text', OPERATORS.notNull, ''), row), false);
  // A column the row does not have at all reads as null too.
  assert.equal(matches(cond('missing', 'text', OPERATORS.isNull, ''), row), true);
});

test('contains and starts are case-insensitive, as the browser STRPOS(LOWER(..)) was', () => {
  const row = { shapeName: 'Contra Costa' };
  assert.equal(matches(cond('shapeName', 'text', OPERATORS.contains, 'COSTA'), row), true);
  assert.equal(matches(cond('shapeName', 'text', OPERATORS.contains, 'costa'), row), true);
  assert.equal(matches(cond('shapeName', 'text', OPERATORS.contains, 'nope'), row), false);
  assert.equal(matches(cond('shapeName', 'text', OPERATORS.starts, 'contra'), row), true);
  assert.equal(matches(cond('shapeName', 'text', OPERATORS.starts, 'costa'), row), false);
  assert.deepEqual(conditionToPredicate(cond('n', 'text', OPERATORS.contains, 'a')), { col: 'n', op: 'ilike', value: '%a%' });
});

test('DIVERGENCE: % and _ are wildcards here, for BOTH LIKE operators, and are reported', () => {
  // The browser's STRPOS matched them literally. `predicate.js`'s LIKE has
  // no escape, so predicate.js wins and the compile says so.
  const compiled = compileConditions([cond('n', 'text', OPERATORS.contains, '50%')]);
  assert.deepEqual(compiled.warnings, [{ index: 0, column: 'n', code: 'like-wildcards' }]);
  assert.equal(evaluateWhere(compiled.where, { n: '50 percent' }), true, 'the documented divergence');
  assert.deepEqual(compileConditions([cond('n', 'text', OPERATORS.contains, '50')]).warnings, []);

  // `starts` compiles to the same unescaped pattern and once warned about
  // nothing, so `foo_bar` matched `fooXbar` in silence.
  const starts = compileConditions([cond('n', 'text', OPERATORS.starts, 'foo_bar')]);
  assert.deepEqual(starts.warnings, [{ index: 0, column: 'n', code: 'like-wildcards' }]);
  assert.equal(evaluateWhere(starts.where, { n: 'fooXbar and more' }), true, 'the same divergence');
  assert.deepEqual(compileConditions([cond('n', 'text', OPERATORS.starts, 'foobar')]).warnings, []);
});

test('every operator that compiles to a LIKE warns about wildcards', () => {
  // The audit, as a test: anything in the vocabulary whose predicate is a
  // `like`/`ilike`/`not_like` carries the reader's text into a pattern
  // unescaped, and must say so.
  const wildcardValue = 'a_b%c';
  for (const operators of Object.values(OPERATORS_BY_KIND)) {
    for (const op of operators) {
      if (!needsValue(op)) continue;
      const predicate = conditionToPredicate(cond('n', 'text', op, wildcardValue));
      if (!predicate || !['like', 'ilike', 'not_like'].includes(predicate.op)) continue;
      const { warnings } = compileConditions([cond('n', 'text', op, wildcardValue)]);
      assert.deepEqual(warnings.map((w) => w.code), ['like-wildcards'], `${op} compiles to ${predicate.op} without warning`);
    }
  }
});

test('DIVERGENCE: an integer past 2^53 loses exactness, and is reported', () => {
  const compiled = compileConditions([cond('n', 'number', OPERATORS.eq, '9007199254740993')]);
  assert.deepEqual(compiled.warnings, [{ index: 0, column: 'n', code: 'number-precision' }]);
  assert.equal(compiled.where[0].value, 9007199254740992);
  // The escape the doc comment promises: a BigInt put into the compiled
  // `where` by hand compares exactly, in both the evaluator and the pruner.
  const exact = { col: 'n', op: '=', value: 9007199254740993n };
  assert.equal(evaluatePredicate(exact, { n: 9007199254740993n }), true);
  assert.equal(evaluatePredicate(exact, { n: 9007199254740992n }), false);
  assert.deepEqual(compileConditions([cond('n', 'number', OPERATORS.eq, '42')]).warnings, []);
});

test('the precision warning asks the parsed value, not the spelling', () => {
  // These three name the same unrepresentable integer. A `/^-?\d+$/` test on
  // the TEXT caught only the first, and the other two rounded in silence.
  for (const text of ['9007199254740993', '9007199254740993.0', '+9007199254740993']) {
    const { warnings, where } = compileConditions([cond('n', 'number', OPERATORS.eq, text)]);
    assert.deepEqual(warnings.map((w) => w.code), ['number-precision'], text);
    assert.equal(where[0].value, 9007199254740992, text);
  }
  assert.deepEqual(compileConditions([cond('n', 'number', OPERATORS.lt, '-9007199254740993')]).warnings.map((w) => w.code), ['number-precision']);
  // And does not cry wolf: inside the safe range, integer or not, and for a
  // large integer the double carries exactly.
  for (const text of ['42', '-42', '0.1', '98.481', '9007199254740991', '1e15', '1152921504606846976']) {
    assert.deepEqual(compileConditions([cond('n', 'number', OPERATORS.eq, text)]).warnings, [], text);
  }
  // A null check has no value to lose digits from.
  assert.deepEqual(compileConditions([cond('n', 'number', OPERATORS.isNull, '9007199254740993')]).warnings, []);
});

test('a date compiles to epoch milliseconds, because that is what a Date row compares against', () => {
  // hyparquet decodes a TIMESTAMP column to a Date. Compiling the TEXT
  // instead would compare a number with a string -- false in both
  // directions, which `compareScalar` reads as EQUAL, so `=` would match
  // every row. This test is that bug's tripwire.
  const row = { 'determination:datetime': new Date('2024-03-01T00:00:00Z') };
  assert.equal(matches(cond('determination:datetime', 'date', OPERATORS.eq, '2024-03-01'), row), true);
  assert.equal(matches(cond('determination:datetime', 'date', OPERATORS.gt, '2024-02-29'), row), true);
  assert.equal(matches(cond('determination:datetime', 'date', OPERATORS.lt, '2024-02-29'), row), false);
  assert.equal(matches(cond('determination:datetime', 'date', OPERATORS.eq, '2024-03-02'), row), false);
  assert.equal(typeof compileConditions([cond('t', 'date', OPERATORS.gte, '2024-03-01')]).where[0].value, 'number');
});

test('an INT64 column compared against a fractional threshold is exact', () => {
  // hyparquet decodes INT64 as BigInt; `compareBigIntToNumber` is why this
  // is not the `BigInt(Math.trunc(0.5)) === 0n` bug predicate.js documents.
  const row = { 'naip:year': 2024n };
  assert.equal(matches(cond('naip:year', 'number', OPERATORS.gte, '2023.5'), row), true);
  assert.equal(matches(cond('naip:year', 'number', OPERATORS.lt, '2024.5'), row), true);
});

test('a boolean value is read case-insensitively', () => {
  // `'true'` is what this package's own `defaultValue` and a `<select>`
  // produce, but a saved rule, a URL parameter or a non-JavaScript producer
  // can spell it `True` -- which `=== 'true'` read as FALSE, the opposite of
  // what was asked.
  for (const text of ['true', 'True', 'TRUE', ' True ']) {
    assert.equal(matches(cond('ok', 'boolean', OPERATORS.eq, text), { ok: true }), true, text);
    assert.equal(matches(cond('ok', 'boolean', OPERATORS.eq, text), { ok: false }), false, text);
  }
  for (const text of ['false', 'False', 'FALSE']) {
    assert.equal(matches(cond('ok', 'boolean', OPERATORS.eq, text), { ok: false }), true, text);
  }
});

test('a boolean condition carries a real boolean, not the string from the select', () => {
  assert.equal(matches(cond('ok', 'boolean', OPERATORS.eq, 'true'), { ok: true }), true);
  assert.equal(matches(cond('ok', 'boolean', OPERATORS.eq, 'false'), { ok: true }), false);
  assert.equal(matches(cond('ok', 'boolean', OPERATORS.ne, 'false'), { ok: true }), true);
  assert.equal(compileConditions([cond('ok', 'boolean', OPERATORS.eq, 'true')]).where[0].value, true);
});

test('conditions AND, and whereFromConditions is the FilterSpec.where array', () => {
  const list = [cond('confidence', 'number', OPERATORS.gte, '0.9'), cond('admin:country_code', 'text', OPERATORS.eq, 'LI')];
  const where = whereFromConditions(list);
  assert.equal(where.length, 2);
  assert.equal(evaluateWhere(where, { confidence: 0.95, 'admin:country_code': 'LI' }), true);
  assert.equal(evaluateWhere(where, { confidence: 0.5, 'admin:country_code': 'LI' }), false);
  assert.deepEqual(conditionColumns(list), ['confidence', 'admin:country_code']);
});

test('every compiled comparison is one the row-group pruner can push down', () => {
  // The convergence dividend: the browser ran its SQL over rows hyparquet
  // had already decoded, so a query read every row group. These predicates
  // go through `prune.js` first.
  const list = [
    cond('confidence', 'number', OPERATORS.gte, '0.9'),
    cond('id', 'text', OPERATORS.eq, 'x'),
    cond('t', 'date', OPERATORS.lt, '2024-03-01'),
    cond('id', 'text', OPERATORS.notNull, ''),
  ];
  for (const predicate of whereFromConditions(list)) assert.ok(STATS_PRUNABLE_OPS.includes(predicate.op), predicate.op);
  const rowGroup = {
    numRows: 10,
    columns: new Map([['confidence', { statistics: { min_value: 0.1, max_value: 0.5 } }]]),
  };
  assert.equal(predicateExcludesRowGroup(rowGroup, whereFromConditions(list)[0]), true);
});

test('conditionsKey identifies a query and ignores row ids', () => {
  const a = [{ id: 1, column: 'c', kind: 'number', op: OPERATORS.gte, value: '0.9' }];
  const b = [{ id: 99, column: 'c', kind: 'number', op: OPERATORS.gte, value: '0.9' }];
  assert.equal(conditionsKey(a), conditionsKey(b));
  assert.notEqual(conditionsKey(a), conditionsKey([{ ...a[0], value: '0.8' }]));
  assert.equal(conditionsKey([]), '[]');
});

// --- geometry --------------------------------------------------------------

test('a geometry null check is an ordinary predicate', () => {
  assert.equal(matches(cond('geometry', 'geometry', OPERATORS.notNull, ''), { geometry: null }), false);
  assert.equal(matches(cond('geometry', 'geometry', OPERATORS.isNull, ''), { geometry: null }), true);
});

test('`within` compiles to four exact comparisons on the bbox covering', () => {
  const covering = { kind: 'struct', column: 'bbox' };
  const { where, unsupported } = compileConditions([cond('geometry', 'geometry', OPERATORS.within, '9 47 10 48')], { bbox: covering });
  assert.deepEqual(unsupported, []);
  assert.equal(where.length, 1);
  assert.deepEqual(where[0].args.map((a) => a.col), ['bbox.xmin', 'bbox.ymin', 'bbox.xmax', 'bbox.ymax']);
  const inside = { bbox: { xmin: 9.4, ymin: 47.1, xmax: 9.6, ymax: 47.3 } };
  const straddling = { bbox: { xmin: 8.9, ymin: 47.1, xmax: 9.6, ymax: 47.3 } };
  assert.equal(evaluateWhere(where, inside), true);
  assert.equal(evaluateWhere(where, straddling), false);
  // Four separate top-level columns, the other covering shape.
  const flat = compileConditions([cond('geometry', 'geometry', OPERATORS.within, '9 47 10 48')], {
    bbox: { kind: 'columns', xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' },
  });
  assert.deepEqual(flat.where[0].args.map((a) => a.col), ['xmin', 'ymin', 'xmax', 'ymax']);
});

test('`within` without a usable covering is refused, not approximated', () => {
  for (const bbox of [undefined, { kind: 'none' }, { kind: 'native' }]) {
    const { where, unsupported } = compileConditions([cond('geometry', 'geometry', OPERATORS.within, '9 47 10 48')], { bbox });
    assert.deepEqual(where, []);
    assert.deepEqual(unsupported, [{ index: 0, column: 'geometry', op: OPERATORS.within, reason: 'no-bbox-covering' }]);
  }
});

test('`intersects` becomes the spatial filter, not a predicate', () => {
  const compiled = compileConditions([cond('geometry', 'geometry', OPERATORS.intersects, '9 47 10 48')], { geometryColumn: 'geometry' });
  assert.deepEqual(compiled.where, []);
  assert.deepEqual(compiled.spatial, { mode: 'intersects' });
  assert.deepEqual(compiled.area.bbox, [9, 47, 10, 48]);
  assert.equal(compiled.area.geometry.type, 'Polygon');
});

test('only one area per FilterSpec, and only the dataset own geometry column', () => {
  const two = compileConditions(
    [cond('geometry', 'geometry', OPERATORS.intersects, '9 47 10 48'), cond('geometry', 'geometry', OPERATORS.intersects, '0 0 1 1')],
    { geometryColumn: 'geometry' },
  );
  assert.deepEqual(two.area.bbox, [9, 47, 10, 48]);
  assert.deepEqual(two.unsupported.map((u) => u.reason), ['one-area-per-filter']);
  const other = compileConditions([cond('other_geom', 'geometry', OPERATORS.intersects, '9 47 10 48')], { geometryColumn: 'geometry' });
  assert.equal(other.area, null);
  assert.deepEqual(other.unsupported.map((u) => u.reason), ['not-the-geometry-column']);
});

test('`geoContains` is refused: a bbox answer would be wrong, not loose', () => {
  const { where, area, unsupported } = compileConditions([cond('geometry', 'geometry', OPERATORS.geoContains, '9 47 10 48')]);
  assert.deepEqual(where, []);
  assert.equal(area, null);
  assert.deepEqual(unsupported, [{ index: 0, column: 'geometry', op: OPERATORS.geoContains, reason: 'no-predicate' }]);
});

test('every operator a kind offers either compiles or is named unsupported', () => {
  const values = { text: 'x', number: '1', date: '2024-03-01', boolean: 'true', geometry: '9 47 10 48' };
  for (const [kind, operators] of Object.entries(OPERATORS_BY_KIND)) {
    for (const op of operators) {
      const compiled = compileConditions([cond('c', kind, op, values[kind])], {
        bbox: { kind: 'struct', column: 'bbox' },
        geometryColumn: 'c',
      });
      const accounted = compiled.where.length + (compiled.area ? 1 : 0) + compiled.unsupported.length;
      assert.equal(accounted, 1, `${kind}/${op} fell through the compiler`);
    }
  }
});

// --- the FilterSpec seam ---------------------------------------------------

test('filterFromConditions hands back a FilterSpec a query can run', () => {
  const { filter, area } = filterFromConditions([cond('confidence', 'number', OPERATORS.gte, '0.9')], { limit: 200 });
  assert.equal(filter.spec, 'cng-filter/1.0');
  assert.deepEqual(filter.spatial, { mode: 'intersects' });
  assert.equal(filter.limit, 200);
  assert.deepEqual(filter.where, [{ col: 'confidence', op: '>=', value: 0.9 }]);
  assert.equal(area, null);
  // No conditions: no `where` key at all, which means "no attribute filter".
  assert.equal(filterFromConditions([]).filter.where, undefined);
});

test("a base filter's own where is kept, and the conditions AND onto it", () => {
  // The seam for issue #19: a layer's saved default-selection rule plus
  // whatever the reader typed, composed rather than replaced.
  const base = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' }, where: [{ col: 'eo:cloud_cover', op: '<', value: 20 }], limit: 5 };
  const { filter } = filterFromConditions([cond('naip:year', 'number', OPERATORS.eq, '2024')], { base });
  assert.deepEqual(filter.where, [
    { col: 'eo:cloud_cover', op: '<', value: 20 },
    { col: 'naip:year', op: '=', value: 2024 },
  ]);
  assert.deepEqual(filter.spatial, { mode: 'bbox' }, 'the base keeps its mode when no box was typed');
  assert.equal(filter.limit, 5);
  assert.equal(evaluateWhere(filter.where, { 'eo:cloud_cover': 3, 'naip:year': 2024n }), true);
  assert.equal(evaluateWhere(filter.where, { 'eo:cloud_cover': 3, 'naip:year': 2023n }), false);
});

test('a typed box wins over the area the caller passed, and sets the mode', () => {
  const base = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };
  const { filter, area } = filterFromConditions([cond('geometry', 'geometry', OPERATORS.intersects, '9 47 10 48')], {
    base,
    geometryColumn: 'geometry',
    area: { bbox: [0, 0, 1, 1] },
  });
  assert.deepEqual(area.bbox, [9, 47, 10, 48]);
  assert.deepEqual(filter.spatial, { mode: 'intersects' });
});

test('describeConditions says a query in words', () => {
  assert.equal(
    describeConditions([cond('confidence', 'number', OPERATORS.gte, '0.9'), cond('id', 'text', OPERATORS.notNull, '')]),
    'confidence >= 0.9 and id is not empty',
  );
  assert.equal(describeConditions([]), '');
});
