import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bboxesOf, fitAreaBounds } from '../src/fit-bounds.js';

// `bboxesOf` is the one place "a box that wraps the antimeridian is two
// boxes" is written down: a scene footprint (`sceneBboxes`), a layer's
// declared bbox (the layer panel's zoom button) and an `Area` all come
// through it before they reach MapLibre, which cannot be handed west > east.

test('bboxesOf: one box, or two where it wraps', () => {
  assert.deepEqual(bboxesOf([1, 2, 3, 4]), [[1, 2, 3, 4]]);
  assert.deepEqual(bboxesOf([170, -10, -170, 10]), [
    [170, -10, 180, 10],
    [-180, -10, -170, 10],
  ]);
  // A zero-width box is still somewhere: a point has a place on the map.
  assert.deepEqual(bboxesOf([5, 5, 5, 5]), [[5, 5, 5, 5]]);
});

test('bboxesOf: anything that is not a box is no box at all', () => {
  for (const value of [null, undefined, [], [1, 2, 3], [1, 2, 3, 4, 5], ['1', 2, 3, 4], [1, NaN, 3, 4], [0, 10, 1, 0], 'box']) {
    assert.deepEqual(bboxesOf(value), [], JSON.stringify(value));
  }
});

test('fitAreaBounds: the box nearer the current centre wins for a wrapped area', () => {
  const calls = [];
  const map = { getCenter: () => ({ lng: 178 }), fitBounds: (bounds, options) => calls.push({ bounds, options }) };
  fitAreaBounds(map, bboxesOf([170, -10, -170, 10]), { padding: 20, maxZoom: 9 });
  assert.deepEqual(calls[0].bounds, [
    [170, -10],
    [180, 10],
  ]);
  assert.deepEqual(calls[0].options, { padding: 20, maxZoom: 9 });
  // Nothing to fit: nothing happens.
  fitAreaBounds(map, [], {});
  assert.equal(calls.length, 1);
});
