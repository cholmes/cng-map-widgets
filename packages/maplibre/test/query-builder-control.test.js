// @cngeo/maplibre -- QueryBuilderControl's wordings.
//
// The panel's DOM is examples/parquet-query/verify.mjs's job (the repo's
// pattern: a control is proved in a real browser, against real data). What
// is unit-testable here is the part that would rot silently: the panel has a
// phrase for every operator a column kind offers, and for every reason
// `compileConditions` can give for refusing one. A new operator or a new
// reason in @cngeo/spec must not reach a reader as a bare identifier.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPERATORS, OPERATORS_BY_KIND, compileConditions, validateConditions } from '@cngeo/spec';
import { compileNotice, validationNotice, OPERATOR_LABELS } from '../src/query-builder-control.js';

test('every operator a kind offers has a label', () => {
  for (const operators of Object.values(OPERATORS_BY_KIND)) {
    for (const op of operators) assert.equal(typeof OPERATOR_LABELS[op], 'string', op);
  }
});

test('every validation reason has a sentence', () => {
  const cases = [
    { column: 'n', kind: 'number', op: OPERATORS.eq, value: 'nope' },
    { column: 't', kind: 'date', op: OPERATORS.eq, value: 'nope' },
    { column: 'g', kind: 'geometry', op: OPERATORS.intersects, value: 'nope' },
  ];
  for (const condition of cases) {
    const notice = validationNotice(validateConditions([condition]));
    assert.ok(notice && !/invalid[A-Z]/.test(notice), `${condition.kind}: ${notice}`);
    assert.match(notice, /^Row 1: /);
  }
  assert.equal(validationNotice(null), null);
});

test('every reason compileConditions can refuse with has a sentence', () => {
  const refusals = [
    // no-bbox-covering, no-predicate
    [[{ column: 'g', kind: 'geometry', op: OPERATORS.within, value: '9 47 10 48' }], {}],
    [[{ column: 'g', kind: 'geometry', op: OPERATORS.geoContains, value: '9 47 10 48' }], {}],
    // not-the-geometry-column
    [[{ column: 'other', kind: 'geometry', op: OPERATORS.intersects, value: '9 47 10 48' }], { geometryColumn: 'g' }],
    // one-area-per-filter
    [
      [
        { column: 'g', kind: 'geometry', op: OPERATORS.intersects, value: '9 47 10 48' },
        { column: 'g', kind: 'geometry', op: OPERATORS.intersects, value: '0 0 1 1' },
      ],
      { geometryColumn: 'g' },
    ],
  ];
  const seen = new Set();
  for (const [conditions, options] of refusals) {
    const compiled = compileConditions(conditions, options);
    assert.ok(compiled.unsupported.length > 0);
    for (const u of compiled.unsupported) seen.add(u.reason);
    const notice = compileNotice(compiled);
    for (const u of compiled.unsupported) assert.ok(!notice.includes(`${u.column}: ${u.reason}.`), `${u.reason} has no sentence`);
  }
  assert.deepEqual([...seen].sort(), ['no-bbox-covering', 'no-predicate', 'not-the-geometry-column', 'one-area-per-filter']);
});

test('both compile warnings have a sentence, and a clean compile has none', () => {
  for (const condition of [
    { column: 'n', kind: 'text', op: OPERATORS.contains, value: '50%' },
    { column: 'n', kind: 'number', op: OPERATORS.eq, value: '9007199254740993' },
  ]) {
    const compiled = compileConditions([condition]);
    const notice = compileNotice(compiled);
    assert.ok(notice && !notice.includes(compiled.warnings[0].code), notice);
  }
  assert.equal(compileNotice(compileConditions([{ column: 'n', kind: 'number', op: OPERATORS.eq, value: '1' }])), null);
  assert.equal(compileNotice(null), null);
});
