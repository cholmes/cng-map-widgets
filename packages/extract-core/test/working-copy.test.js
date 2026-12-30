import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COPY_BYTES,
  COPY_MAX_BYTES,
  COPY_MAX_ROWS,
  SCOPE_ENTIRE,
  SCOPE_SUBSET,
  SCOPE_SAMPLE,
  COVERS_INSIDE,
  COVERS_PARTIAL,
  COVERS_OUTSIDE,
  createCopyDefinition,
  definitionIsEmpty,
  definitionBbox,
  createWorkingCopy,
  appendToWorkingCopy,
  copyRowAt,
  copyGeometryAt,
  copyBboxAt,
  createProvenance,
  copyScope,
  queryCopy,
  sortIndexes,
  compareValues,
  coversBbox,
  coversArea,
  decodedBytesOf,
  fillWorkingCopy,
} from '../src/working-copy.js';
import { evaluateWhere } from '../src/predicate.js';
import { compileConditions, buildArea, CngError } from '@cngeo/spec';

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const COLUMNS = [
  { name: 'id', type: 'int64', kind: 'number' },
  { name: 'name', type: 'string', kind: 'text' },
  { name: 'code', type: 'string', kind: 'text' },
  { name: 'score', type: 'double', kind: 'number' },
  { name: 'seen', type: 'timestamp', kind: 'date' },
  { name: 'ok', type: 'boolean', kind: 'boolean' },
];

function point(x, y) {
  return { type: 'Point', coordinates: [x, y] };
}

/** A copy of `rows`, each with the geometry at the same offset of `geometries`. */
function copyOf(rows, geometries, options = {}) {
  const copy = createWorkingCopy({
    definition: options.definition ?? createCopyDefinition(),
    columns: options.columns ?? COLUMNS,
    geometryColumn: 'geometry',
    crs: 'OGC:CRS84',
    provenance: options.provenance ?? createProvenance({ complete: true, scope: SCOPE_ENTIRE, rows: rows.length }),
  });
  return appendToWorkingCopy(copy, { rows, geometries: geometries ?? rows.map(() => null) });
}

/** The box `[w,s,e,n]` as an Area, so the spatial tests have a filterGeometry. */
function boxArea(w, s, e, n, name = 'box') {
  return buildArea({
    name,
    geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
    source: 'draw',
    features: [],
  });
}

/** A CopySource over a fixed list of batches. */
function sourceOf(batches, options = {}) {
  const seen = [];
  return {
    id: options.id ?? 'test',
    seen,
    async describe() {
      return {
        columns: COLUMNS,
        geometryColumn: 'geometry',
        crs: 'OGC:CRS84',
        totalRows: options.totalRows ?? null,
        totalRowsExact: options.totalRowsExact ?? false,
      };
    },
    async read(req) {
      for (const batch of batches) {
        seen.push(batch);
        const carryOn = await req.onBatch(batch);
        if (carryOn === false) {
          return { complete: false, cursor: seen.length, totalRows: options.totalRows ?? null, totalRowsExact: options.totalRowsExact ?? false, ...(options.result ?? {}) };
        }
      }
      return { complete: true, cursor: seen.length, totalRows: options.totalRows ?? null, totalRowsExact: options.totalRowsExact ?? false, ...(options.result ?? {}) };
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. Parity with the one evaluator. The whole point.
 * ------------------------------------------------------------------ */

test('parity: queryCopy and evaluateWhere answer the same question identically, nulls included', () => {
  const rows = [
    { id: 1, name: 'alpha', code: 'A1', score: 10, ok: true },
    { id: 2, name: 'beta', code: null, score: 0, ok: false },
    { id: 3, name: null, code: 'A2', score: null, ok: true },
    { id: 4, name: 'Alpha Centauri', code: 'B1', score: 10.5, ok: false },
    { id: 5, name: 'gamma', code: 'A3', score: -1, ok: true },
  ];
  const copy = copyOf(rows);

  const questions = [
    [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'alpha' }],
    // `ne` against a column with a null: SQL's rule, so row 3 is excluded.
    [{ id: 2, column: 'name', kind: 'text', op: 'ne', value: 'alpha' }],
    [{ id: 3, column: 'score', kind: 'number', op: 'gte', value: '10' }],
    [{ id: 4, column: 'score', kind: 'number', op: 'lt', value: '1' }],
    [{ id: 5, column: 'name', kind: 'text', op: 'contains', value: 'alpha' }],
    [{ id: 6, column: 'code', kind: 'text', op: 'isNull', value: '' }],
    [{ id: 7, column: 'code', kind: 'text', op: 'notNull', value: '' }],
    [{ id: 8, column: 'ok', kind: 'boolean', op: 'eq', value: 'true' }],
    [
      { id: 9, column: 'ok', kind: 'boolean', op: 'eq', value: 'true' },
      { id: 10, column: 'score', kind: 'number', op: 'gt', value: '0' },
    ],
  ];

  for (const conditions of questions) {
    const { where } = compileConditions(conditions);
    const direct = rows.map((row, i) => (evaluateWhere(where, row) ? i : -1)).filter((i) => i >= 0);
    const viaCopy = queryCopy(copy, { conditions }).indexes;
    assert.deepEqual(viaCopy, direct, `condition ${JSON.stringify(conditions)}`);
  }

  // And the one null rule no condition operator can reach: `not_in` requires
  // a non-null operand. Same `where`, both ways.
  const where = [{ col: 'code', op: 'not_in', values: ['A1'] }];
  const direct = rows.map((row, i) => (evaluateWhere(where, row) ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(queryCopy(copy, { where }).indexes, direct);
  assert.deepEqual(direct, [2, 3, 4], 'the null-coded row is NOT in not_in');
});

/* ------------------------------------------------------------------ *
 * 2. Geometric growth.
 * ------------------------------------------------------------------ */

test('appendToWorkingCopy grows geometrically, keeps every box at its own offset, and matches one build', () => {
  const total = 2_000;
  const rows = Array.from({ length: total }, (_, i) => ({ id: i, name: `n${i}` }));
  const geometries = rows.map((_, i) => point(i / 100, -i / 100));

  // Many small batches, which is the quadratic-rebuild shape.
  let incremental = createWorkingCopy({ columns: COLUMNS, geometryColumn: 'geometry' });
  const arraysSeen = new Set();
  for (let at = 0; at < total; at += 7) {
    const next = appendToWorkingCopy(incremental, {
      rows: rows.slice(at, at + 7),
      geometries: geometries.slice(at, at + 7),
    });
    assert.notEqual(next, incremental, 'a new wrapper every time');
    assert.equal(next.rows, incremental.rows, 'the SAME rows array, appended in place');
    assert.equal(next.geometries, incremental.geometries, 'the SAME geometries array');
    arraysSeen.add(next.bboxes);
    incremental = next;
  }

  // Geometric, not per-batch: 286 batches, a handful of allocations.
  assert.ok(arraysSeen.size <= 8, `bboxes reallocated ${arraysSeen.size} times for 286 batches`);
  assert.ok(incremental.bboxes.length / 4 >= total, 'capacity covers every row');
  assert.ok(incremental.bboxes.length / 4 < total * 2 + 64, 'and does not overshoot wildly');

  // Every row's box is still at its own offset.
  for (let i = 0; i < total; i++) {
    assert.deepEqual(copyBboxAt(incremental, i), [i / 100, -i / 100, i / 100, -i / 100], `row ${i}`);
  }

  // Identical to what one build would have produced.
  const atOnce = copyOf(rows, geometries);
  assert.equal(incremental.rows.length, atOnce.rows.length);
  for (let i = 0; i < total; i++) {
    assert.deepEqual(copyBboxAt(incremental, i), copyBboxAt(atOnce, i));
    assert.equal(copyRowAt(incremental, i).id, copyRowAt(atOnce, i).id);
  }
});

test('bboxes.length / 4 is capacity, never the row count', () => {
  const copy = copyOf([{ id: 1 }], [point(5, 5)]);
  assert.equal(copy.rows.length, 1);
  assert.ok(copy.bboxes.length / 4 > 1, 'capacity exceeds the count, by design');
  // The spare capacity is zeros, which would be a box at 0/0 -- so nothing
  // may read a row past the count.
  assert.equal(copyBboxAt(copy, 1), null);
  assert.equal(copyRowAt(copy, 1), null);
  assert.equal(copyGeometryAt(copy, 1), null);
  // A query sees exactly one row, not the whole capacity.
  assert.equal(queryCopy(copy, { bbox: [-1, -1, 1, 1] }).count, 0, 'the zeroed capacity is not at 0/0 for a query');
  assert.equal(queryCopy(copy, { bbox: [4, 4, 6, 6] }).count, 1);
});

test('a row with no geometry carries NaN, and fails every overlap test', () => {
  const copy = copyOf([{ id: 1, name: 'has' }, { id: 2, name: 'none' }], [point(0.5, 0.5), null]);
  assert.deepEqual(copyBboxAt(copy, 0), [0.5, 0.5, 0.5, 0.5]);
  assert.ok(copyBboxAt(copy, 1).every(Number.isNaN), 'NaN, not zeros');

  assert.deepEqual(queryCopy(copy, { bbox: [-180, -90, 180, 90] }).indexes, [0], 'a whole-world box still misses it');
  assert.deepEqual(queryCopy(copy, { area: boxArea(0, 0, 1, 1) }).indexes, [0]);
  // And it is not silently dropped from an attribute-only query.
  assert.deepEqual(queryCopy(copy, { conditions: [{ id: 1, column: 'name', kind: 'text', op: 'notNull', value: '' }] }).indexes, [0, 1]);
  // Nor does it drag the bounds to 0/0.
  assert.deepEqual(queryCopy(copy, {}).bounds, [0.5, 0.5, 0.5, 0.5]);
});

/* ------------------------------------------------------------------ *
 * 3. Scope rules: what a filter that cannot be applied must do.
 * ------------------------------------------------------------------ */

test('a condition naming a column the copy does not hold matches NOTHING', () => {
  const copy = copyOf([{ id: 1, name: 'a' }, { id: 2, name: 'b' }], [point(1, 1), point(2, 2)]);
  const result = queryCopy(copy, {
    conditions: [{ id: 1, column: 'dropped_in_this_snapshot', kind: 'text', op: 'eq', value: 'a' }],
  });
  assert.deepEqual(result.indexes, []);
  assert.equal(result.count, 0);
  assert.equal(result.bounds, null);
  assert.deepEqual(result.missingColumns, ['dropped_in_this_snapshot']);

  // Even when another, satisfiable condition sits beside it.
  const both = queryCopy(copy, {
    conditions: [
      { id: 1, column: 'name', kind: 'text', op: 'notNull', value: '' },
      { id: 2, column: 'gone', kind: 'text', op: 'eq', value: 'a' },
    ],
  });
  assert.equal(both.count, 0, 'the unsatisfiable one wins: nothing, not everything');
});

test('a condition this predicate model cannot express also matches nothing, and says so', () => {
  const copy = copyOf([{ id: 1 }, { id: 2 }], [point(1, 1), point(2, 2)]);
  // `geoContains` has no predicate at all: a bbox-level answer would be
  // wrong, not merely loose.
  const result = queryCopy(copy, {
    conditions: [{ id: 1, column: 'geometry', kind: 'geometry', op: 'geoContains', value: '0,0,5,5' }],
  });
  assert.equal(result.count, 0);
  assert.equal(result.unsupported.length, 1);
  assert.equal(result.unsupported[0].reason, 'no-predicate');
});

test('queryCopy composes a published where with a reader condition', () => {
  const rows = [
    { id: 1, name: 'a', score: 5 },
    { id: 2, name: 'b', score: 50 },
    { id: 3, name: 'b', score: 5 },
  ];
  const copy = copyOf(rows);
  const result = queryCopy(copy, {
    where: [{ col: 'score', op: '<', value: 20 }],
    conditions: [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'b' }],
  });
  assert.deepEqual(result.indexes, [2], 'ANDed, not replaced');
});

/* ------------------------------------------------------------------ *
 * Spatial narrowing
 * ------------------------------------------------------------------ */

test('an area narrows by bbox then by exact geometry, and bounds report the matches', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: i }));
  const geometries = [point(0.5, 0.5), point(1.5, 0.5), point(0.25, 0.75), point(-3, -3), point(0.9, 0.9)];
  const copy = copyOf(rows, geometries);
  const result = queryCopy(copy, { area: boxArea(0, 0, 1, 1) });
  assert.deepEqual(result.indexes, [0, 2, 4]);
  assert.deepEqual(result.bounds, [0.25, 0.5, 0.9, 0.9]);
});

/* ------------------------------------------------------------------ *
 * 4. The two rails, reported distinctly.
 * ------------------------------------------------------------------ */

test('the row rail stops the read, truncates the batch, and is reported on its own', async () => {
  const batch = (from, n) => ({
    rows: Array.from({ length: n }, (_, i) => ({ id: from + i, name: `n${from + i}` })),
    geometries: Array.from({ length: n }, (_, i) => point((from + i) / 10, 0)),
  });
  const source = sourceOf([batch(0, 10), batch(10, 10), batch(20, 10)], { totalRows: 1000, totalRowsExact: true });
  const { copy, cursor } = await fillWorkingCopy(source, createCopyDefinition(), { maxRows: 15 });

  assert.equal(copy.rows.length, 15, 'the batch that crossed the rail was cut to it');
  assert.equal(copy.provenance.rowLimited, true);
  assert.equal(copy.provenance.byteLimited, false, 'the rails are separate flags');
  assert.equal(copy.provenance.complete, false);
  assert.equal(copy.provenance.scope, SCOPE_SAMPLE);
  assert.match(copy.provenance.reason, /row limit/);
  assert.equal(source.seen.length, 2, 'the third batch was never asked for');
  assert.equal(cursor, 2);
});

test('the byte rail stops the read, keeps the first batch whatever its size, and is reported on its own', async () => {
  // One row of ~2 KB of text, so a tiny budget trips on bytes, not rows.
  const fat = (id) => ({ id, name: 'x'.repeat(1000) });
  const source = sourceOf([
    { rows: [fat(1)], geometries: [point(1, 1)] },
    { rows: [fat(2)], geometries: [point(2, 2)] },
  ]);
  const { copy } = await fillWorkingCopy(source, createCopyDefinition(), { budget: 100 });

  assert.equal(copy.rows.length, 1, 'the first batch always lands, however big');
  assert.ok(copy.provenance.bytes > 2000);
  assert.equal(copy.provenance.byteLimited, true);
  assert.equal(copy.provenance.rowLimited, false);
  assert.match(copy.provenance.reason, /MB of this table holds/);
  assert.equal(source.seen.length, 1);
});

test('a read that ended ON a rail, having read the table out, is complete and not a sample', async () => {
  // `bytes >= budget` and `rows >= maxRows` are `>=` so the NEXT batch is
  // never fetched -- which means a table of exactly `maxRows` rows, read to
  // its last row, tripped them. The copy then held every row the table has
  // and reported `complete: false`, scope `sample`, "stopped at the row
  // limit". The source's own answer (it reached the end) wins over a rail
  // that was merely touched.
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: i }));
  const source = {
    id: 'exhausted',
    async describe() {
      return { columns: COLUMNS, geometryColumn: 'geometry', crs: 'OGC:CRS84', totalRows: 10, totalRowsExact: true };
    },
    async read(req) {
      await req.onBatch({ rows, geometries: rows.map((_, i) => point(i / 10, 0)) });
      // The reader read the table out: its own limit was never reached.
      return { complete: true, cursor: null, totalRows: 10, totalRowsExact: true };
    },
  };
  const { copy } = await fillWorkingCopy(source, createCopyDefinition(), { maxRows: 10 });
  assert.equal(copy.rows.length, 10);
  assert.equal(copy.provenance.complete, true);
  assert.equal(copy.provenance.scope, SCOPE_ENTIRE);
  assert.equal(copy.provenance.rowLimited, false, 'a rail reached is not a rail that stopped anything');
  assert.match(copy.provenance.reason, /every row of the table/);
});

test('a read the source itself cut short still reports the rail, whatever it claims', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: i }));
  const source = {
    id: 'truncating',
    async describe() {
      return { columns: COLUMNS, geometryColumn: 'geometry', crs: 'OGC:CRS84', totalRows: 1000, totalRowsExact: true };
    },
    async read(req) {
      await req.onBatch({ rows, geometries: rows.map(() => null) });
      return { complete: true, rowLimited: true, cursor: null, totalRows: 1000, totalRowsExact: true };
    },
  };
  const { copy } = await fillWorkingCopy(source, createCopyDefinition(), { maxRows: 10 });
  assert.equal(copy.provenance.complete, false, 'a source that hit its own limit did not finish, whatever `complete` says');
  assert.equal(copy.provenance.rowLimited, true);
});

test('a read that nothing stopped is complete, and an empty definition makes it the entire table', async () => {
  const source = sourceOf([{ rows: [{ id: 1 }, { id: 2 }], geometries: [point(1, 1), point(2, 2)] }], {
    totalRows: 2,
    totalRowsExact: true,
  });
  const { copy } = await fillWorkingCopy(source, createCopyDefinition(), {});
  assert.equal(copy.provenance.complete, true);
  assert.equal(copy.provenance.scope, SCOPE_ENTIRE);
  assert.equal(copy.provenance.sourceId, 'test');
  assert.equal(copy.provenance.totalRowsExact, true);
  assert.match(copy.provenance.reason, /every row of the table/);
});

test('fillWorkingCopy clamps budget to the hard ceiling and refuses a source that is not one', async () => {
  const seen = [];
  const source = {
    id: 'probe',
    async describe() {
      return { columns: COLUMNS, geometryColumn: 'geometry' };
    },
    async read(req) {
      seen.push({ budget: req.budget, maxRows: req.maxRows });
      return { complete: true };
    },
  };
  await fillWorkingCopy(source, createCopyDefinition(), { budget: COPY_MAX_BYTES * 4 });
  assert.equal(seen[0].budget, COPY_MAX_BYTES);
  assert.equal(seen[0].maxRows, COPY_MAX_ROWS);
  assert.ok(COPY_BYTES < COPY_MAX_BYTES);

  await assert.rejects(() => fillWorkingCopy({ id: 'nope' }, createCopyDefinition()), (err) => {
    assert.ok(err instanceof CngError);
    assert.equal(err.code, 'COPY_INVALID');
    assert.equal(err.retryable, false, 'the same argument fails the same way');
    return true;
  });
});

test('waitToContinue gates between batches, and stop beats resume', async () => {
  const controller = new AbortController();
  let gates = 0;
  const source = sourceOf([
    { rows: [{ id: 1 }], geometries: [point(1, 1)] },
    { rows: [{ id: 2 }], geometries: [point(2, 2)] },
    { rows: [{ id: 3 }], geometries: [point(3, 3)] },
  ]);
  const promise = fillWorkingCopy(source, createCopyDefinition(), {
    signal: controller.signal,
    waitToContinue: async () => {
      gates += 1;
      // The reader paused, thought, then cancelled: the abort lands WHILE the
      // gate is open and must win when it resolves.
      if (gates === 1) controller.abort();
      await Promise.resolve();
    },
  });
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'CANCELLED');
    return true;
  });
  assert.equal(gates, 1);
  assert.equal(source.seen.length, 1, 'the resume did not let a second batch through');
});

test('an already-aborted signal stops the fill before describe()', async () => {
  const controller = new AbortController();
  controller.abort();
  let described = false;
  const source = {
    id: 'x',
    async describe() {
      described = true;
      return { columns: [], geometryColumn: 'geometry' };
    },
    async read() {
      return { complete: true };
    },
  };
  await assert.rejects(() => fillWorkingCopy(source, createCopyDefinition(), { signal: controller.signal }), /cancelled/i);
  assert.equal(described, false);
});

/* ------------------------------------------------------------------ *
 * Provenance and scope
 * ------------------------------------------------------------------ */

test('the scope ladder', () => {
  const empty = createCopyDefinition();
  const filtered = createCopyDefinition({ conditions: [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'a' }] });
  const bounded = createCopyDefinition({ area: boxArea(0, 0, 1, 1) });

  assert.equal(copyScope(empty, true), SCOPE_ENTIRE);
  assert.equal(copyScope(empty, false), SCOPE_SAMPLE, 'a short unbounded read promises nothing');
  assert.equal(copyScope(bounded, false), SCOPE_SUBSET, 'an area bounds it whatever the budget did');
  assert.equal(copyScope(bounded, true), SCOPE_SUBSET);
  assert.equal(copyScope(filtered, true), SCOPE_SUBSET, 'every row the filter selects is not a "sample"');
  assert.equal(copyScope(filtered, false), SCOPE_SAMPLE);

  assert.equal(definitionIsEmpty(empty), true);
  assert.equal(definitionIsEmpty(filtered), false);
  assert.equal(definitionIsEmpty(bounded), false);
  assert.equal(definitionBbox(empty), null);
  assert.deepEqual(definitionBbox(bounded), [0, 0, 1, 1]);
});

test('createProvenance freezes, defaults honestly, and refuses an unknown scope', () => {
  const p = createProvenance({ rows: 3 });
  assert.equal(Object.isFrozen(p), true);
  assert.equal(p.complete, false);
  assert.equal(p.totalRows, null);
  assert.equal(p.totalRowsExact, false);
  assert.throws(() => createProvenance({ scope: 'most-of-it' }), (err) => err.code === 'COPY_INVALID');
});

test('createCopyDefinition is frozen and refuses a non-Area area', () => {
  const def = createCopyDefinition({ area: boxArea(0, 0, 1, 1) });
  assert.equal(Object.isFrozen(def), true);
  assert.equal(Object.isFrozen(def.conditions), true);
  assert.throws(() => createCopyDefinition({ area: { type: 'Feature' } }), (err) => err.code === 'COPY_INVALID');
});

/* ------------------------------------------------------------------ *
 * 5. The coverage ladder.
 * ------------------------------------------------------------------ */

test('coversBbox: the view a copy was READ for is covered by it, edges and all', () => {
  // The commonest question of all, and the one a strict point-in-polygon test
  // gets wrong: a reader re-reads for this view, then asks about this view.
  // Its corners lie exactly ON the area's ring, which is not "inside" a
  // polygon by a ray cast -- so this answered PARTIAL, and a panel told the
  // reader to refresh what they had just refreshed.
  const box = [-111.86, 40.56, -111.84, 40.58];
  const copy = copyOf([{ id: 1 }], [point(-111.85, 40.57)], {
    definition: createCopyDefinition({ area: boxArea(box[0], box[1], box[2], box[3]) }),
    provenance: createProvenance({ complete: true, scope: SCOPE_SUBSET, rows: 1 }),
  });

  assert.equal(coversBbox(copy, box), COVERS_INSIDE, 'the very box it was read for');
  assert.equal(coversBbox(copy, [-111.855, 40.565, -111.845, 40.575]), COVERS_INSIDE, 'and anything within it');
  assert.equal(coversBbox(copy, [-111.85, 40.57, -111.8, 40.6]), COVERS_PARTIAL, 'a box reaching past the edge is still partial');
  assert.equal(coversBbox(copy, [-100, 30, -99, 31]), COVERS_OUTSIDE);
});

test('coversBbox: a filter geometry that is not a polygon is answered, not thrown at', () => {
  // `pointInGeometry` answers for a GeometryCollection, so the corner test
  // passed and the vertex scan then walked `geometry.coordinates`, which a
  // collection does not have: `for (const ring of undefined)`. A filter
  // geometry is entitled to be one, and this is reachable from `coversBbox`.
  const area = boxArea(0, 0, 10, 10);
  const collection = {
    ...area,
    filterGeometry: {
      type: 'GeometryCollection',
      geometries: [{ type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]] }],
    },
  };
  const copy = copyOf([{ id: 1 }], [point(5, 5)], {
    definition: createCopyDefinition({ area: collection }),
    provenance: createProvenance({ complete: true, scope: SCOPE_SUBSET, rows: 1 }),
  });
  assert.equal(coversBbox(copy, [2, 2, 3, 3]), COVERS_PARTIAL, 'the conservative answer, not an exception');
  assert.equal(coversBbox(copy, [20, 20, 30, 30]), COVERS_OUTSIDE, 'and outside still needs no polygon');
});

test('coversBbox: an antimeridian-wrapped question box is split, never mis-answered', () => {
  // `Area.bbox` keeps the SIGNED form (`w > e`); every comparison here is
  // unsigned, and `a[0] <= b[2] && a[2] >= b[0]` is simply false for a
  // wrapped box -- so a box spanning the Pacific over a copy of Fiji came
  // back OUTSIDE, which is as much of a promise as INSIDE is.
  const whole = copyOf([{ id: 1 }], [point(179, -17)], {
    provenance: createProvenance({ complete: true, scope: SCOPE_ENTIRE, rows: 1 }),
  });
  assert.equal(coversBbox(whole, [170, -20, -170, -10]), COVERS_INSIDE, 'a copy of the whole table covers both halves');

  const fiji = copyOf([{ id: 1 }], [point(179, -17)], {
    definition: createCopyDefinition({ area: boxArea(177, -19, 180, -16) }),
    provenance: createProvenance({ complete: true, scope: SCOPE_SUBSET, rows: 1 }),
  });
  assert.equal(coversBbox(fiji, [178, -18, -178, -17]), COVERS_PARTIAL, 'the east half is outside the copy, so this is partial, not outside');
  assert.equal(coversBbox(fiji, [120, 10, -120, 20]), COVERS_OUTSIDE, 'and a wrapped box nowhere near it is still outside');
});

test('the coverage ladder, including the incomplete copy that must not promise INSIDE', () => {
  const definition = createCopyDefinition({ area: boxArea(0, 0, 10, 10) });
  const rows = [{ id: 1 }];
  const geometries = [point(5, 5)];

  const complete = copyOf(rows, geometries, {
    definition,
    provenance: createProvenance({ complete: true, scope: SCOPE_SUBSET, rows: 1 }),
  });
  const short = copyOf(rows, geometries, {
    definition,
    provenance: createProvenance({ complete: false, scope: SCOPE_SUBSET, rows: 1, byteLimited: true }),
  });

  assert.equal(coversBbox(complete, [2, 2, 3, 3]), COVERS_INSIDE);
  assert.equal(coversBbox(complete, [5, 5, 15, 15]), COVERS_PARTIAL, 'half out of the area');
  assert.equal(coversBbox(complete, [20, 20, 30, 30]), COVERS_OUTSIDE);

  // The same three questions against the same geometry, short read.
  assert.equal(coversBbox(short, [2, 2, 3, 3]), COVERS_PARTIAL, 'contained, but a promise it cannot keep');
  assert.equal(coversBbox(short, [5, 5, 15, 15]), COVERS_PARTIAL);
  assert.equal(coversBbox(short, [20, 20, 30, 30]), COVERS_OUTSIDE, 'outside needs no completeness');

  // An unbounded copy covers everything -- once it has finished.
  const whole = copyOf(rows, geometries, {
    provenance: createProvenance({ complete: true, scope: SCOPE_ENTIRE, rows: 1 }),
  });
  assert.equal(coversBbox(whole, [100, 40, 120, 50]), COVERS_INSIDE);
  const wholeShort = copyOf(rows, geometries, {
    provenance: createProvenance({ complete: false, scope: SCOPE_SAMPLE, rows: 1 }),
  });
  assert.equal(coversBbox(wholeShort, [100, 40, 120, 50]), COVERS_PARTIAL);

  // coversArea folds the per-box answers.
  assert.equal(coversArea(complete, boxArea(1, 1, 2, 2)), COVERS_INSIDE);
  assert.equal(coversArea(complete, boxArea(9, 9, 11, 11)), COVERS_PARTIAL);
  assert.equal(coversArea(complete, boxArea(50, 50, 51, 51)), COVERS_OUTSIDE);
});

test('a concave definition answers PARTIAL for a box its bbox contains but its outline does not', () => {
  // An L: the top-right quadrant of 0..10 is cut out.
  const l = buildArea({
    name: 'L',
    geometry: {
      type: 'Polygon',
      coordinates: [[[0, 0], [10, 0], [10, 5], [5, 5], [5, 10], [0, 10], [0, 0]]],
    },
    source: 'draw',
    features: [],
  });
  const copy = copyOf([{ id: 1 }], [point(1, 1)], {
    definition: createCopyDefinition({ area: l }),
    provenance: createProvenance({ complete: true, scope: SCOPE_SUBSET, rows: 1 }),
  });
  assert.deepEqual(l.bboxes, [[0, 0, 10, 10]]);
  assert.equal(coversBbox(copy, [1, 1, 2, 2]), COVERS_INSIDE, 'in the arm');
  assert.equal(coversBbox(copy, [6, 6, 7, 7]), COVERS_OUTSIDE, 'in the notch');
  assert.equal(coversBbox(copy, [4, 4, 6, 6]), COVERS_PARTIAL, 'straddling the notch');
});

/* ------------------------------------------------------------------ *
 * 6. Sorting.
 * ------------------------------------------------------------------ */

test('sorting compares by the declared kind: a text column of digits orders as text', () => {
  const rows = [{ code: '10' }, { code: '9' }, { code: '007' }, { code: '7' }];
  const copy = copyOf(rows);
  const asc = queryCopy(copy, { sort: { column: 'code' } }).indexes;
  assert.deepEqual(asc.map((i) => rows[i].code), ['007', '10', '7', '9']);
  const desc = queryCopy(copy, { sort: { column: 'code', direction: 'desc' } }).indexes;
  assert.deepEqual(desc.map((i) => rows[i].code), ['9', '7', '10', '007']);

  // The same four values in a NUMBER column sort numerically, which is the
  // point: the kind decides, not the value.
  const numeric = copyOf(rows.map((r) => ({ score: Number(r.code) })));
  const byNumber = queryCopy(numeric, { sort: { column: 'score' } }).indexes;
  assert.deepEqual(byNumber.map((i) => numeric.rows[i].score), [7, 7, 9, 10]);
});

test('ties fall back to read order, in both directions', () => {
  const rows = [{ code: 'b', id: 0 }, { code: 'a', id: 1 }, { code: 'b', id: 2 }, { code: 'a', id: 3 }];
  const copy = copyOf(rows);
  assert.deepEqual(sortIndexes(copy, [0, 1, 2, 3], { column: 'code' }), [1, 3, 0, 2]);
  assert.deepEqual(sortIndexes(copy, [0, 1, 2, 3], { column: 'code', direction: 'desc' }), [0, 2, 1, 3]);
  // Re-sorting does not reshuffle.
  const once = sortIndexes(copy, [0, 1, 2, 3], { column: 'code' });
  assert.deepEqual(sortIndexes(copy, once, { column: 'code' }), once);
});

test('sorting: nulls last both ways, dates by instant, bigints exactly, unknown column is read order', () => {
  const rows = [
    { name: 'b', seen: '2024-03-01T00:00:00Z', id: 9007199254740993n },
    { name: null, seen: null, id: 1n },
    { name: 'a', seen: new Date('2020-01-01T00:00:00Z'), id: 9007199254740992n },
  ];
  const copy = copyOf(rows);
  assert.deepEqual(sortIndexes(copy, [0, 1, 2], { column: 'name' }), [2, 0, 1]);
  assert.deepEqual(sortIndexes(copy, [0, 1, 2], { column: 'name', direction: 'desc' }), [0, 2, 1], 'nulls stay last');
  assert.deepEqual(sortIndexes(copy, [0, 1, 2], { column: 'seen' }), [2, 0, 1]);
  assert.deepEqual(sortIndexes(copy, [0, 1, 2], { column: 'id' }), [1, 2, 0], '…93n after …92n, not rounded together');
  assert.deepEqual(sortIndexes(copy, [0, 1, 2], { column: 'not_a_column' }), [0, 1, 2]);

  assert.equal(compareValues(null, 'a', 'text'), 1);
  assert.equal(compareValues(1, 2, 'number'), -1);
  assert.equal(compareValues(2n, 1.5, 'number'), 1);
  assert.equal(compareValues(false, true, 'boolean'), -1);
  assert.equal(compareValues(point(0, 0), point(1, 1), 'geometry'), 0);
});

/* ------------------------------------------------------------------ *
 * Accounting
 * ------------------------------------------------------------------ */

test('decodedBytesOf charges a geometry as WKB and each value by type', () => {
  assert.equal(decodedBytesOf({}, point(1, 2)), 9 + 16);
  assert.equal(
    decodedBytesOf({}, { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }),
    9 + 16 * 4,
  );
  assert.equal(decodedBytesOf({ s: 'abc' }, null), 2 * 3 + 8);
  assert.equal(decodedBytesOf({ n: 1, b: 2n, d: new Date(0) }, null), 24);
  assert.equal(decodedBytesOf({ t: true }, null), 4);
  assert.equal(decodedBytesOf({ o: { a: 1 } }, null), 32);
  assert.equal(decodedBytesOf(null, null), 0);
  // A GeometryCollection is walked too, rather than charged as nothing.
  assert.equal(
    decodedBytesOf({}, { type: 'GeometryCollection', geometries: [point(0, 0), point(1, 1)] }),
    9 + 32,
  );
});

test('a LineString gets a real bbox, not a null one', () => {
  const copy = copyOf([{ id: 1 }], [{ type: 'LineString', coordinates: [[0, 0], [3, 4]] }]);
  assert.deepEqual(copyBboxAt(copy, 0), [0, 0, 3, 4]);
  assert.equal(queryCopy(copy, { bbox: [2, 3, 5, 5] }).count, 1);
});

/* ------------------------------------------------------------------ *
 * 7. The whole point: 100,000 rows, filtered locally, well under a second.
 * ------------------------------------------------------------------ */

test('a local filter over 100,000 rows is comfortably under a second', () => {
  const total = 100_000;
  const rows = new Array(total);
  const geometries = new Array(total);
  for (let i = 0; i < total; i++) {
    const x = -180 + (i % 3600) / 10;
    const y = -80 + (i % 1600) / 10;
    rows[i] = { id: i, name: `feature ${i}`, code: `c${i % 97}`, score: i % 1000, ok: i % 2 === 0 };
    geometries[i] = point(x, y);
  }

  const builtAt = performance.now();
  const copy = copyOf(rows, geometries);
  const buildMs = performance.now() - builtAt;
  assert.equal(copy.rows.length, total);

  const conditions = [
    { id: 1, column: 'score', kind: 'number', op: 'gte', value: '500' },
    { id: 2, column: 'name', kind: 'text', op: 'contains', value: '7' },
  ];
  const area = boxArea(-20, -20, 40, 40);

  const at = performance.now();
  const result = queryCopy(copy, { conditions, area, sort: { column: 'name' } });
  const filterMs = performance.now() - at;

  // eslint-disable-next-line no-console
  console.log(
    `[working-copy] 100,000 rows: build ${buildMs.toFixed(0)} ms, ` +
      `filter+sort ${filterMs.toFixed(1)} ms, ${result.count} matched`,
  );
  assert.ok(result.count > 0, 'the filter matched something');
  assert.ok(filterMs < 1000, `filter took ${filterMs.toFixed(1)} ms`);

  // And the answer is exact: the copy is the denominator.
  const { where } = compileConditions(conditions);
  let expected = 0;
  for (let i = 0; i < total; i++) {
    const box = copyBboxAt(copy, i);
    // The same strictly-open box test `bboxIntersectsAny` applies, then the
    // exact point-in-polygon, which every strictly-interior point passes.
    const inside = box[0] > -20 && box[2] < 40 && box[1] > -20 && box[3] < 40;
    if (inside && evaluateWhere(where, rows[i])) expected += 1;
  }
  assert.equal(result.count, expected);
});
