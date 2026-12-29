import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BasemapControl } from '../src/basemap-control.js';

// What of the basemap chooser can be pinned without a browser.
//
// No unit test in this package builds a DOM for a control (see the comment
// at the top of iceberg-control.test.js): the rows, the popover, the
// keyboard path and the permanent satellite note are checked in a real
// browser by examples/layers-demo/verify.mjs, which asserts on the actual
// map source data and fails on any console error. So this file covers only
// the two things that need no DOM at all -- the control's refusal to exist
// without a model, and that it is otherwise buildable.

test('a chooser with no model to drive is refused, not built', () => {
  assert.throws(() => new BasemapControl(), (err) => err.code === 'LAYER_INVALID' && err.context.field === 'model');
});

test('a chooser is built from a model alone', () => {
  const control = new BasemapControl({ model: { state: { current: null, basemaps: [] }, on: () => () => {} } });
  assert.equal(typeof control.onAdd, 'function');
});
