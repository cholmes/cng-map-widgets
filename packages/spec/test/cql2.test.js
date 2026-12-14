// The CQL2-Text subset of the stac-mosaic extension, as `@cngeo/spec` parses
// it into the one predicate vocabulary.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCql2Text, describePredicate, describeWhere, CQL2_REFUSALS } from '../src/index.js';
import { evaluateWhere } from '../../extract-core/src/predicate.js';

test('the extension README\'s own example compiles to one predicate', () => {
  const parsed = parseCql2Text('eo:cloud_cover < 20');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.where, [{ col: 'eo:cloud_cover', op: '<', value: 20 }]);
  assert.deepEqual(parsed.columns, ['eo:cloud_cover']);
});

test('a colon needs no quoting: it is a legal CQL2 identifier character', () => {
  // The whole reason the extension can say `eo:cloud_cover < 20` at all.
  assert.deepEqual(parseCql2Text('naip:year >= 2023').where, [{ col: 'naip:year', op: '>=', value: 2023 }]);
  assert.deepEqual(parseCql2Text('"eo:cloud_cover" < 20').where, [{ col: 'eo:cloud_cover', op: '<', value: 20 }]);
});

test('a top-level AND becomes the ANDed where[], not a nested node', () => {
  // `FilterSpec.where` is itself ANDed, so a flat rule should land flat --
  // otherwise `prune.js` sees one opaque `and` where it could have pushed two
  // comparisons down to row-group statistics.
  const parsed = parseCql2Text('eo:cloud_cover IS NOT NULL AND eo:cloud_cover < 20');
  assert.deepEqual(parsed.where, [
    { col: 'eo:cloud_cover', op: 'is_not_null' },
    { col: 'eo:cloud_cover', op: '<', value: 20 },
  ]);
});

test('every operator of the Required table parses', () => {
  const cases = [
    ['a = 1', { col: 'a', op: '=', value: 1 }],
    ['a <> 1', { col: 'a', op: '!=', value: 1 }],
    ['a != 1', { col: 'a', op: '!=', value: 1 }],
    ['a <= 1', { col: 'a', op: '<=', value: 1 }],
    ['a > 1.5', { col: 'a', op: '>', value: 1.5 }],
    ['a > -1.5', { col: 'a', op: '>', value: -1.5 }],
    ['a > 1e3', { col: 'a', op: '>', value: 1000 }],
    ['a IS NULL', { col: 'a', op: 'is_null' }],
    ['a IS NOT NULL', { col: 'a', op: 'is_not_null' }],
    ["a = 'x'", { col: 'a', op: '=', value: 'x' }],
    ["a = 'it''s'", { col: 'a', op: '=', value: "it's" }],
    ['a = TRUE', { col: 'a', op: '=', value: true }],
    ['a = false', { col: 'a', op: '=', value: false }],
    ['a IN (1, 2)', { col: 'a', op: 'in', values: [1, 2] }],
    ["a NOT IN ('x')", { col: 'a', op: 'not_in', values: ['x'] }],
    ['a BETWEEN 1 AND 2', { col: 'a', op: 'between', low: 1, high: 2 }],
    ["a LIKE 'x%'", { col: 'a', op: 'like', value: 'x%' }],
    ["a NOT LIKE 'x%'", { col: 'a', op: 'not_like', value: 'x%' }],
  ];
  for (const [text, expected] of cases) {
    const parsed = parseCql2Text(text);
    assert.equal(parsed.ok, true, `${text} should parse`);
    assert.deepEqual(parsed.where, [expected], text);
  }
});

test('an instant literal becomes a Date, which is what a parquet timestamp decodes to', () => {
  // The same choice `conditions.js` makes, and for the same reason:
  // `compareScalar` unwraps a Date on either side, and a string against a
  // number is false in BOTH directions.
  const parsed = parseCql2Text("datetime >= TIMESTAMP('2024-07-01T00:00:00Z')");
  assert.equal(parsed.where[0].value instanceof Date, true);
  assert.equal(parsed.where[0].value.toISOString(), '2024-07-01T00:00:00.000Z');
  assert.equal(parseCql2Text("d >= DATE('2024-07-01')").where[0].value instanceof Date, true);
});

test('OR, NOT and parentheses nest, and NOT warns about null logic', () => {
  const parsed = parseCql2Text("(a = 1 OR b = 2) AND NOT c = 3");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.where, [
    { op: 'or', args: [{ col: 'a', op: '=', value: 1 }, { col: 'b', op: '=', value: 2 }] },
    { op: 'not', arg: { col: 'c', op: '=', value: 3 } },
  ]);
  // The extension documents the SQL-vs-client divergence under an explicit
  // NOT and asks publishers to avoid it; a client that meets one says so.
  assert.deepEqual(parsed.warnings, ['not-null-logic']);
  assert.deepEqual(parseCql2Text('a = 1').warnings, []);
});

test('the parsed predicates are the ones predicate.js executes', () => {
  // The claim this whole file exists for: not that the parse LOOKS right, but
  // that the rule it produces selects the rows it says.
  const { where } = parseCql2Text('eo:cloud_cover IS NOT NULL AND eo:cloud_cover < 20');
  assert.equal(evaluateWhere(where, { 'eo:cloud_cover': 7 }), true);
  assert.equal(evaluateWhere(where, { 'eo:cloud_cover': 72 }), false);
  assert.equal(evaluateWhere(where, { 'eo:cloud_cover': null }), false);
  const dated = parseCql2Text("datetime >= TIMESTAMP('2024-07-01T00:00:00Z')").where;
  assert.equal(evaluateWhere(dated, { datetime: new Date('2024-08-01T00:00:00Z') }), true);
  assert.equal(evaluateWhere(dated, { datetime: new Date('2024-01-01T00:00:00Z') }), false);
});

test('a flat AND of comparisons also comes back as editable condition rows', () => {
  // "The default view is a saved query": the publisher's rule opens in the
  // reader's own panel, and narrowing it composes rather than replaces.
  const parsed = parseCql2Text("eo:cloud_cover < 20 AND platform = 'sentinel-2a'");
  assert.deepEqual(
    parsed.conditions.map(({ column, op, value, kind }) => ({ column, op, value, kind })),
    [
      { column: 'eo:cloud_cover', op: 'lt', value: '20', kind: 'number' },
      { column: 'platform', op: 'eq', value: 'sentinel-2a', kind: 'text' },
    ],
  );
});

test('a rule with no row form is where-only, not half-converted', () => {
  // Half a rule in a query panel would read as the whole rule.
  for (const text of ['a = 1 OR b = 2', 'NOT a = 1', 'a IN (1, 2)', 'a BETWEEN 1 AND 2', "a LIKE 'x%'"]) {
    const parsed = parseCql2Text(text);
    assert.equal(parsed.ok, true, text);
    assert.equal(parsed.conditions, null, text);
  }
});

test('every construct the extension excludes is refused BY NAME', () => {
  const cases = [
    ['S_INTERSECTS(geometry, POINT(0 0))', CQL2_REFUSALS.SPATIAL],
    ['T_INTERSECTS(datetime, INTERVAL(a, b))', CQL2_REFUSALS.TEMPORAL],
    ['A_CONTAINS(tags, 1)', CQL2_REFUSALS.ARRAY],
    ["CASEI(a) LIKE CASEI('x')", CQL2_REFUSALS.FUNCTION],
    ['a = b', CQL2_REFUSALS.PROPERTY_TO_PROPERTY],
    ['a > b + 1', CQL2_REFUSALS.ARITHMETIC],
    ['a = 1 * 2', CQL2_REFUSALS.ARITHMETIC],
    ['20 > a', CQL2_REFUSALS.NOT_A_PROPERTY],
  ];
  for (const [text, reason] of cases) {
    const parsed = parseCql2Text(text);
    assert.equal(parsed.ok, false, `${text} should be refused`);
    assert.equal(parsed.reason, reason, text);
    assert.deepEqual(parsed.where, []);
  }
});

test('a refusal is never an approximation: nothing comes back to AND in', () => {
  // The seamless layer draws the collection with NO default filter rather
  // than with a filter that means something else.
  for (const text of ['', '   ', 'a =', 'a = )', "a = 'unterminated", 'a = 1 AND']) {
    const parsed = parseCql2Text(text);
    assert.equal(parsed.ok, false, JSON.stringify(text));
    assert.deepEqual(parsed.where, []);
    assert.equal(parsed.conditions, null);
  }
});

test('a non-cql2-text filter-lang is refused rather than guessed at', () => {
  // Its own reason: a host that reports "this uses a function we exclude"
  // for a rule written in cql2-json sends the publisher after the wrong bug.
  assert.equal(parseCql2Text('a = 1', { lang: 'cql2-json' }).ok, false);
  assert.equal(parseCql2Text('a = 1', { lang: 'cql2-json' }).reason, CQL2_REFUSALS.UNSUPPORTED_LANG);
  assert.notEqual(CQL2_REFUSALS.UNSUPPORTED_LANG, CQL2_REFUSALS.FUNCTION);
  assert.equal(parseCql2Text('CASEI(a) LIKE CASEI(\'x\')', {}).reason, CQL2_REFUSALS.FUNCTION, 'which still means what it meant');
  assert.equal(parseCql2Text('a = 1', { lang: 'cql2-text' }).ok, true);
  assert.equal(parseCql2Text('a = 1', { lang: 'CQL2-TEXT' }).ok, true);
  assert.equal(parseCql2Text('a = 1', {}).ok, true);
});

test('trailing input is refused, not silently ignored', () => {
  assert.equal(parseCql2Text('a = 1 b = 2').reason, CQL2_REFUSALS.TRAILING);
});

test('a rule reads as a sentence', () => {
  assert.equal(describeWhere(parseCql2Text('eo:cloud_cover IS NOT NULL AND eo:cloud_cover < 20').where), 'eo:cloud_cover is not empty and eo:cloud_cover < 20');
  assert.equal(describePredicate({ col: 'a', op: 'in', values: [1, 2] }), 'a is one of 1, 2');
  assert.equal(describePredicate({ col: 'a', op: 'between', low: 1, high: 2 }), 'a is 1 to 2');
  assert.equal(describePredicate({ op: 'not', arg: { col: 'a', op: '=', value: 'x' } }), 'not (a is “x”)');
  assert.equal(describeWhere([]), '');
  assert.equal(describePredicate(null), '');
});
