// The shared selection store: one model of "which rows of this mirror are we
// talking about", and the composition that keeps a publisher's default and a
// reader's own conditions from replacing each other.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSelectionStore } from '../src/selection-store.js';
import { parseCql2Text, newCondition } from '@cngeo/spec';
import { evaluateWhere } from '@cngeo/extract-core';

const rule = parseCql2Text('eo:cloud_cover IS NOT NULL AND eo:cloud_cover < 20');

const cloudStore = () =>
  createSelectionStore({
    conditions: rule.conditions,
    covering: { kind: 'struct', column: 'bbox' },
    geometryColumn: 'geometry',
  });

test('the publisher\'s rule opens as the reader\'s own rows', () => {
  const store = cloudStore();
  assert.deepEqual(store.where(), [
    { col: 'eo:cloud_cover', op: 'is_not_null' },
    { col: 'eo:cloud_cover', op: '<', value: 20 },
  ]);
  assert.equal(store.describe(), 'eo:cloud_cover is not empty and eo:cloud_cover < 20');
});

test('a reader\'s extra condition ANDs onto the published rule, it does not replace it', () => {
  // `filterFromConditions({ base })` is the seam `conditions.js` documents for
  // exactly this, and the store is what uses it.
  const store = createSelectionStore({ baseWhere: rule.where, covering: { kind: 'struct', column: 'bbox' } });
  const condition = { ...newCondition({ name: 'gsd', kind: 'number' }), op: 'lte', value: '10' };
  store.setConditions([condition]);
  const where = store.where();
  assert.deepEqual(where, [
    { col: 'eo:cloud_cover', op: 'is_not_null' },
    { col: 'eo:cloud_cover', op: '<', value: 20 },
    { col: 'gsd', op: '<=', value: 10 },
  ]);
  assert.equal(evaluateWhere(where, { 'eo:cloud_cover': 5, gsd: 1 }), true);
  assert.equal(evaluateWhere(where, { 'eo:cloud_cover': 5, gsd: 30 }), false);
  assert.equal(evaluateWhere(where, { 'eo:cloud_cover': 50, gsd: 1 }), false);
});

test('a slice narrows the mirror where a property partitions it', () => {
  const store = createSelectionStore({ sliceProperty: 'naip:year', slices: [2023, 2024] });
  store.setSlice(2024);
  assert.deepEqual(store.where(), [{ col: 'naip:year', op: '=', value: 2024 }]);
  // And for a series of slice collections there is no property, so nothing is added.
  const series = createSelectionStore({});
  series.setSlice(2024);
  assert.deepEqual(series.where(), []);
});

test('choosing a slice clears the picked scene', () => {
  // A scene belongs to the slice it was found in; keeping the id across a
  // switch would leave a highlight on a scene no longer in the answer.
  const store = createSelectionStore({ sliceProperty: 'naip:year' });
  store.select('a-scene');
  store.setSlice(2024);
  assert.equal(store.state.scene, null);
});

test('the compiled filter carries the area, the time and the projection', () => {
  const store = createSelectionStore({ columnProjection: { include: ['id', 'bbox'], includeBbox: true, dropGeometry: true }, limit: 500 });
  store.setTime({ start: '2024-01-01', end: '2025-01-01' });
  const { filter } = store.filter();
  assert.deepEqual(filter.time, { start: '2024-01-01', end: '2025-01-01', closed: '[)' });
  assert.deepEqual(filter.columns, { include: ['id', 'bbox'], includeBbox: true, dropGeometry: true });
  assert.equal(filter.limit, 500);
  assert.equal(filter.spec, 'cng-filter/1.0');
  // An empty time clears it rather than filtering on nothing.
  store.setTime({});
  assert.equal(store.filter().filter.time, undefined);
});

test('an `is within box` condition compiles only because the store carries the covering', () => {
  // Without the mirror's covering that operator is unanswerable, and
  // `compileConditions` says so rather than guessing.
  const withCovering = createSelectionStore({ covering: { kind: 'struct', column: 'bbox' } });
  const condition = { id: 1, column: 'geometry', kind: 'geometry', op: 'within', value: '0, 0, 1, 1' };
  withCovering.setConditions([condition]);
  assert.equal(withCovering.filter().unsupported.length, 0);
  const without = createSelectionStore({});
  without.setConditions([condition]);
  assert.equal(without.filter().unsupported[0].reason, 'no-bbox-covering');
  // And the covering can arrive later, when `ImagerySearch.warm()` settles it.
  without.setTable({ covering: { kind: 'struct', column: 'bbox' } });
  assert.equal(without.filter().unsupported.length, 0);
});

test('the key changes when the selection does, and not otherwise', () => {
  const store = cloudStore();
  const first = store.key();
  store.hover('a-scene');
  assert.equal(store.key(), first, 'hovering is not a selection');
  store.setSlice(2024);
  assert.notEqual(store.key(), first);
});

test('listeners are told WHAT changed, so a view can skip work', () => {
  const store = cloudStore();
  const seen = [];
  const off = store.on('change', (_, what) => seen.push(what));
  store.setSlice(1);
  store.setTime({ start: '2024-01-01' });
  store.hover('x');
  store.select('y');
  store.setColumns([{ name: 'id', kind: 'text' }]);
  off();
  store.setSlice(2);
  assert.deepEqual(seen, ['slice', 'time', 'hovered', 'scene', 'columns']);
  assert.throws(() => store.on('run', () => {}), /no "run" event/);
});

test('bindQueryBuilder wires a panel both ways', () => {
  const calls = { columns: null, conditions: null };
  const handlers = {};
  const control = {
    on: (event, handler) => {
      handlers[event] = handler;
      return () => delete handlers[event];
    },
    setColumns: (columns) => {
      calls.columns = columns;
    },
    setConditions: (conditions) => {
      calls.conditions = conditions;
    },
  };
  const store = cloudStore();
  const unbind = store.bindQueryBuilder(control);
  // The published rule reaches the panel on bind.
  assert.equal(calls.conditions.length, 2);
  // The panel's run reaches the store.
  handlers.run([{ id: 9, column: 'gsd', kind: 'number', op: 'lte', value: '5' }]);
  assert.deepEqual(store.where(), [{ col: 'gsd', op: '<=', value: 5 }]);
  // Clear empties it.
  handlers.clear();
  assert.deepEqual(store.where(), []);
  // And the mirror's real columns reach the panel when something reads them.
  store.setColumns([{ name: 'id', kind: 'text' }]);
  assert.deepEqual(calls.columns, [{ name: 'id', kind: 'text' }]);
  unbind();
  store.setColumns([]);
  assert.equal(calls.columns.length, 1, 'unbound');
});

test('bindImagerySearch pushes the window and takes the hover back', () => {
  const model = {
    state: { hovered: null },
    area: undefined,
    time: undefined,
    setArea(area) {
      this.area = area;
    },
    setTime(time) {
      this.time = time;
    },
    on(_event, handler) {
      this.handler = handler;
      return () => {
        this.handler = null;
      };
    },
  };
  const store = cloudStore();
  const unbind = store.bindImagerySearch(model);
  store.setTime({ start: '2024-01-01' });
  assert.deepEqual(model.time, { start: '2024-01-01' });
  model.state.hovered = 'a-scene';
  model.handler(model.state);
  assert.equal(store.state.hovered, 'a-scene');
  unbind();
  store.setTime({ start: '2020-01-01' });
  assert.deepEqual(model.time, { start: '2024-01-01' }, 'unbound');
});

test('a destroyed store stops announcing', () => {
  const store = cloudStore();
  let seen = 0;
  store.on('change', () => seen++);
  store.destroy();
  store.setSlice(1);
  assert.equal(seen, 0);
  assert.equal(store.destroyed, true);
});
