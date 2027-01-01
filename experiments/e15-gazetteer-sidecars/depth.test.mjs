// node --test experiments/e15-gazetteer-sidecars/
// Offline, no network, no corpus: `depthOf` is pure arithmetic over request
// timings, and it is the one number this experiment argues from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { depthOf } from './depth.mjs';

const req = (start, end) => ({ start, end });

test('no requests is depth 0', () => {
  assert.equal(depthOf([]), 0);
});

test('one request is depth 1', () => {
  assert.equal(depthOf([req(0, 100)]), 1);
});

test('a parallel set is depth 1 however many there are', () => {
  // Twelve row groups fetched at once: all overlap, none depends on another.
  const parallel = Array.from({ length: 12 }, (_, i) => req(i, 500 + i));
  assert.equal(depthOf(parallel), 1);
});

test('a serial ladder is its length', () => {
  // manifest -> footer -> row group
  assert.equal(depthOf([req(0, 100), req(100, 200), req(200, 300)]), 3);
  assert.equal(depthOf([req(0, 10), req(20, 30), req(40, 50), req(60, 70)]), 4);
});

test('input order does not matter', () => {
  const ladder = [req(200, 300), req(0, 100), req(100, 200)];
  assert.equal(depthOf(ladder), 3);
});

test('a parallel fan-out after one request is depth 2, not 1 + fan-out', () => {
  // The real shape of a range read: one footer, then N chunks at once.
  const entries = [req(0, 100), ...Array.from({ length: 8 }, (_, i) => req(100 + i, 400))];
  assert.equal(depthOf(entries), 2);
});

test('a long-running request beside a ladder does not lengthen it', () => {
  // A 3-step ladder plus one request that spans the whole window: it depends
  // on nothing (nothing finished before it started) and nothing depends on
  // it, so the answer is the ladder's 3 and not 4.
  const entries = [req(0, 10), req(10, 20), req(20, 30), req(0, 900)];
  assert.equal(depthOf(entries), 3);
});

test('a request that starts mid-ladder chains from where it can', () => {
  // Starting at 25 it can follow the step that ended at 20, but not the one
  // that ended at 30 -- so it extends that shorter chain, giving 3, not 4.
  assert.equal(depthOf([req(0, 10), req(10, 20), req(20, 30), req(25, 900)]), 3);
});

test('equal start times are not dependencies of each other', () => {
  // The degenerate case: two requests stamped at the same millisecond.
  // `end <= start` is false for a zero-length pair both at t=0, so neither
  // depends on the other and the answer is 1, not 2.
  assert.equal(depthOf([req(0, 50), req(0, 50)]), 1);
});

test('a zero-duration request still chains', () => {
  // end === start of the next: `<=` makes that a dependency, deliberately --
  // a cached/instant response that another read waited on is still a step.
  assert.equal(depthOf([req(0, 0), req(0, 10)]), 2);
});
