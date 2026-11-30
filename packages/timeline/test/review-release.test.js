// What the pre-release review of 0.4.0 found in @cngeo/timeline, each pinned
// by the test that failed before its fix. The companion of review.test.js,
// which holds the Phase 4 round.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunksFromTemplate, forSelection, forView, gapsIn, ownerOf, axisFor, validateChunks } from '../src/chunks.js';
import { createChunkSet } from '../src/orchestrator.js';
import { makeSeries, seriesFromBuckets, sumRange, makeAxis, COUNT_RAMP } from '../src/axis.js';
import { TimelineCanvas } from '../src/timeline-canvas.js';
import { createPlayback } from '../src/playback.js';
import { fakeFormat, fakeTimers, flush } from './helpers/fake-format.js';

const chunk = (id, start, end, extra = {}) => ({ id, start, end, unit: 'day', format: 'fake', url: `https://data.invalid/${id}.bin`, priority: 0, ...extra });
const ids = (list) => list.map((c) => c.id);

// --- T1: `cap` was bypassed entirely by the overlay rule --------------------------------------------
//
// A chunk wholly inside another's span is an overlay (the intended case: a
// rolling week over its year). The exemption was on containment alone, so one
// wide chunk made every narrower same-unit chunk an overlay and a whole-record
// view loaded all of them -- 367 files where the cap was 3.

test('one wide chunk does not exempt every narrow one from the cap', () => {
  const days = chunksFromTemplate({ template: 'https://data.invalid/{start}.bin', period: 'day', start: '20240101', end: '20241231', format: 'fake' });
  const set = validateChunks([...days, chunk('alltime', '20240101', '20241231')]);
  assert.equal(days.length, 366);
  const whole = forView(set, { from: '20240101', to: '20241231' }, { cap: 3 });
  assert.equal(whole.unit, 'day');
  assert.ok(whole.load.length <= 6, `${whole.load.length} chunks for a cap of 3 (it was 367)`);
  assert.ok(ids(whole.load).includes('alltime'), 'the container is what shows the whole record');
  const narrow = forView(set, { from: '20240601', to: '20240605' }, { cap: 3 });
  assert.ok(narrow.load.length <= 6, `${narrow.load.length} chunks for a five-day view (it was 6 of 367)`);
});

test('the overlays a view keeps are the ones nearest the middle of it', () => {
  const set = validateChunks([
    chunk('alltime', '20240101', '20241231'),
    chunk('jan', '20240105', '20240110'),
    chunk('jun', '20240601', '20240606'),
    chunk('dec', '20241220', '20241225'),
  ]);
  const plan = forView(set, { from: '20240101', to: '20241231' }, { cap: 1 });
  assert.deepEqual(ids(plan.load), ['alltime', 'jun'], 'the one over the middle of the view, not all three');
  assert.deepEqual(ids(forView(set, { from: '20240101', to: '20241231' }, { cap: 2 }).load), ['alltime', 'jun', 'dec'], 'two of them at a cap of two');
});

test('a view never loads more than twice the cap', () => {
  const days = chunksFromTemplate({ template: 'https://data.invalid/{start}.bin', period: 'day', start: '20240101', end: '20241231', format: 'fake' });
  const set = validateChunks([...days, chunk('alltime', '20240101', '20241231'), chunk('half', '20240101', '20240630')]);
  for (const cap of [1, 2, 3, 5]) {
    for (const window of [{ from: '20240101', to: '20241231' }, { from: '20240601', to: '20240605' }, { from: '20240301', to: '20240930' }]) {
      const load = forView(set, window, { cap }).load;
      assert.ok(load.length <= 2 * cap, `cap ${cap}, ${window.from}..${window.to}: ${load.length} chunks`);
    }
  }
});

test('the live case is untouched: yearly chunks, a rolling week inside the current year, a monthly overview', () => {
  const years = chunksFromTemplate({ template: 'https://data.invalid/{YYYY}.bin', period: 'year', start: '20001101', end: '20261125', format: 'fake' });
  const week = chunk('latest', '20261118', '20261125', { priority: 1 });
  const set = validateChunks([...years, week, chunk('alltime', '20001101', '20261130', { unit: 'month' })]);
  const recent = forView(set, { from: '20260818', to: '20261125' });
  assert.equal(recent.unit, 'day');
  assert.deepEqual(ids(recent.load), ['2026', 'latest'], 'the week loads beside its year');
  // ...and still owns the days it was published for.
  assert.deepEqual(ids(forSelection(recent.load, { from: '20261120', to: '20261125' }, 'day')), ['latest']);
  assert.equal(forView(set, { from: '20150101', to: '20261125' }).unit, 'month', 'a wide view is still the overview');
});

test('a bucket of an overlay that did not load comes from the container, and is not a gap', () => {
  const set = validateChunks([chunk('alltime', '20240101', '20240110'), chunk('patch', '20240105', '20240106', { priority: 2 })]);
  const plan = forView(set, { from: '20240101', to: '20240110' }, { cap: 0 });
  const loaded = plan.load;
  assert.deepEqual(ids(loaded), ['alltime'], 'only the container fits');
  assert.equal(ownerOf(loaded, '20240105').id, 'alltime', 'the loaded container owns what the absent patch would have');
  assert.deepEqual(gapsIn(loaded, axisFor(set, 'day')), [], 'nothing is reported as not loaded');
});

test('through the orchestrator: a container and many overlays open a handful of files, with no gaps', async () => {
  const days = chunksFromTemplate({ template: 'https://data.invalid/{start}.bin', period: 'day', start: '20240101', end: '20240110', format: 'fake' });
  const all = validateChunks([...days, chunk('alltime', '20240101', '20240110')]);
  const counts = Object.fromEntries(days.map((c, i) => [c.start, 100 + i]));
  // Each daily chunk has its own, fresher number for its own day; the
  // container has one for every day.
  const histograms = { alltime: counts };
  for (const c of days) histograms[c.id] = { [c.start]: 999 };
  const fake = fakeFormat({ settleOnMount: true, histograms });
  const clock = fakeTimers();
  const set = createChunkSet({ chunks: all, formats: { fake: fake.format }, timers: clock.timers, cap: 2 });
  set.setView({ from: '20240101', to: '20240110' });
  clock.advance(3000);
  await flush();
  clock.advance(3000);
  await flush();
  assert.ok(fake.opened.length <= 4, `opened ${fake.opened.length} of 11 chunks (it opened all 11)`);
  assert.ok(set.state.loaded.includes('alltime'));
  assert.deepEqual(set.state.gaps, [], 'the container covers every bucket of the axis');
  const histogram = set.state.histogram;
  assert.equal(Object.keys(histogram).length, 10, 'every bucket still has a number');
  for (const c of days) {
    const loaded = set.state.loaded.includes(c.id);
    assert.equal(histogram[c.start], loaded ? 999 : counts[c.start], `${c.id} ${loaded ? 'owns its bucket' : 'falls back to the container'}`);
  }
  set.destroy();
});

// --- T3: `touches()` measured a chunk in days where `covers()` measures it in buckets ---------------
//
// A month-unit chunk whose span ends on the 17th still owns the whole of that
// month on the axis. `forView` / `forSelection` measured its declared days, so
// a window on the 18th..30th found nothing and the axis was all gap.

const tail = { id: 'alltime', start: '20240115', end: '20240820', unit: 'month', format: 'fake', url: 'https://data.invalid/all.bin' };

test('a month-unit chunk reaches the ends of its buckets, as its axis does', () => {
  const set = validateChunks([tail]);
  // Before the 15th of January, and after the 20th of August: both inside the
  // chunk's first and last buckets.
  assert.deepEqual(ids(forSelection(set, { from: '20240105', to: '20240110' }, 'month')), ['alltime']);
  assert.deepEqual(ids(forView(set, { from: '20240105', to: '20240110' }).load), ['alltime']);
  assert.deepEqual(ids(forSelection(set, { from: '20240825', to: '20240830' }, 'month')), ['alltime']);
  assert.deepEqual(ids(forView(set, { from: '20240825', to: '20240830' }).load), ['alltime']);
  // And a window wholly outside its buckets is still nothing.
  assert.deepEqual(ids(forSelection(set, { from: '20231201', to: '20231231' }, 'month')), []);
  assert.deepEqual(ids(forView(set, { from: '20230101', to: '20231231' }).load), []);
});

test('a monthly overview rebuilt mid-month still draws the days after its last one', async () => {
  const fake = fakeFormat({ settleOnMount: true, histograms: { alltime: { 202611: 500, 202610: 400 } } });
  const clock = fakeTimers();
  const set = createChunkSet({
    chunks: [{ id: 'alltime', start: '20001101', end: '20261117', unit: 'month', format: 'fake', url: 'https://data.invalid/all.bin' }],
    formats: { fake: fake.format },
    timers: clock.timers,
  });
  set.setView({ from: '20261118', to: '20261130' });
  set.setSelection({ from: '20261120', to: '20261125' });
  clock.advance(1000);
  await flush();
  clock.advance(1000);
  await flush();
  assert.deepEqual(set.state.loaded, ['alltime']);
  assert.deepEqual(set.state.drawing, ['alltime']);
  assert.deepEqual(set.state.gaps, [], 'the whole axis was a gap');
  set.destroy();
});

test('a coarser unit still wins only by a whole bucket of DECLARED days', () => {
  // `coverage()` deliberately counts the days a chunk says it has: an overview
  // that runs to the 30th where the daily data ends on the 25th has not shown
  // five days more of anything.
  const years = chunksFromTemplate({ template: 'https://data.invalid/{YYYY}.bin', period: 'year', start: '20241101', end: '20261125', format: 'fake' });
  const set = [...years, chunk('alltime', '20001101', '20261130', { unit: 'month' })];
  assert.equal(forView(set, { from: '20260823', to: '20261130' }).unit, 'day');
  assert.equal(forView(set, { from: '20240601', to: '20241231' }, { cap: 3 }).unit, 'month');
});

// --- T4: a BigInt bucket count threw inside setValues ------------------------------------------------

test('a BigInt count is a count, and anything that is not a number is zero', () => {
  const axis = makeAxis({ unit: 'day', min: '20240101', max: '20240110' });
  const series = seriesFromBuckets(axis, { count_20240101: 5n, count_20240103: 'oops', count_20240105: 7, count_20240107: null, count_20240109: NaN });
  assert.equal(sumRange(series, 0, 0), 5, 'Parquet INT64 arrives as BigInt (repo pitfall 5)');
  assert.equal(sumRange(series, 2, 2), 0);
  assert.equal(sumRange(series, 4, 4), 7, 'one bad value must not poison the rest of the series');
  assert.equal(sumRange(series, 0, 9), 12);
  // The same at the lower boundary: makeSeries takes a plain array too.
  assert.equal(sumRange(makeSeries([1n, 2n, 'x']), 0, 2), 3);
});

// --- T2: a small body drag collapsed a selection wider than the view --------------------------------
//
// `_onMove`'s `body` branch clamped with the VIEW, and `clampSelection`
// shrinks to the bounds' width first: ninety days selected in a thirty-day
// view became thirty days after a twenty-pixel drag, and that went out
// through `onChange`. The keyboard path was fixed in the phase's own review;
// this one was missed.

test('dragging the body of a selection wider than the view keeps its width', () => {
  const { timeline, canvas, events } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' });
  timeline.setSelectionDays('20240310', '20240607'); // ninety days
  timeline.setViewDays('20240301', '20240330'); // thirty in view
  const width = timeline.selection.to - timeline.selection.from + 1;
  assert.equal(width, 90);
  assert.equal(timeline.hitTest(400, 10), 'body');
  canvas.fire('pointerdown', { clientX: 400, clientY: 10 });
  canvas.fire('pointermove', { clientX: 420, clientY: 10 });
  canvas.fire('pointerup', { clientX: 420, clientY: 10 });
  assert.equal(timeline.selection.to - timeline.selection.from + 1, 90, 'it moved, it did not collapse to the view');
  const moved = timeline.selectionDays();
  assert.ok(moved.from > '20240310', `it moved: ${moved.from}`);
  assert.deepEqual(events.at(-1).selection, moved, 'and what was emitted is what it holds');
  timeline.destroy();
});

// --- T5: setRamp([]) was accepted and then threw on every paint --------------------------------------

test('an empty or bogus ramp falls back to the default, in the setter and the constructor', () => {
  const { timeline, canvas, runFrames } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' }, { ramp: [] });
  assert.deepEqual(timeline.ramp, COUNT_RAMP);
  timeline.setValues({ count_20240105: 4 });
  runFrames(); // would throw inside rampColor on an empty ramp
  timeline.setRamp([]);
  assert.deepEqual(timeline.ramp, COUNT_RAMP);
  timeline.setRamp('nonsense');
  assert.deepEqual(timeline.ramp, COUNT_RAMP);
  timeline.setRamp([[0, '#fff']]);
  assert.deepEqual(timeline.ramp, [[0, '#fff']], 'a real ramp is still kept');
  runFrames();
  assert.ok(canvas.calls.some(([name]) => name === 'fillRect'));
  timeline.destroy();
});

// --- T6: TimelineCanvas was still live after destroy() ----------------------------------------------

test('after destroy() it says nothing and paints nothing', () => {
  const { timeline, canvas, events, runFrames, pending } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' });
  const painted = () => canvas.calls.filter(([name]) => name === 'clearRect').length;
  timeline.setValues({ count_20240105: 3 }); // queues a frame
  timeline.destroy();
  canvas.calls.length = 0;
  assert.equal(pending(), 0, 'the pending frame was cancelled');
  runFrames();
  assert.equal(painted(), 0);
  const said = events.length;
  timeline.setSelectionDays('20240105', '20240106');
  timeline.setViewDays('20240101', '20240201');
  timeline.openAt();
  timeline.shift(1);
  timeline.toStart();
  timeline.zoomBy(2);
  timeline.showAll();
  timeline.setSpan(10);
  timeline.fitToSelection();
  timeline.resize();
  runFrames();
  assert.equal(events.length, said, 'a destroyed timeline has no owner to tell');
  assert.equal(painted(), 0, 'and nothing to paint on');
  assert.equal(pending(), 0);
});

// --- T7: overflowDays went stale --------------------------------------------------------------------

test('overflowDays is reported once, by the event that carries it', () => {
  const { timeline, canvas, events } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' });
  timeline.showAll();
  timeline.zoomAt(400, 0.5); // zooming out at full extent: more time than the axis has
  const over = events.at(-1).overflowDays;
  assert.ok(over > 0, `asked for ${over} days`);
  const said = events.length;
  canvas.fire('keydown', { key: 'ArrowLeft' }); // any later event at all
  assert.equal(events.length, said + 1);
  assert.equal(events.at(-1).overflowDays, 0, 'a later event does not repeat it');
  timeline.destroy();
});

// --- T8: playback.toggle() depended on `this` -------------------------------------------------------

test('toggle() works detached from the object, the way an onclick is', () => {
  const clock = fakeTimers();
  let moved = 0;
  const playback = createPlayback({ step: () => (moved++, true), timers: clock.timers });
  const toggle = playback.toggle; // button.onclick = playback.toggle
  toggle();
  assert.equal(playback.state.playing, true);
  toggle();
  assert.equal(playback.state.playing, false);
  playback.destroy();
});

// --- T12: a lost pointerup left the canvas permanently mid-gesture -----------------------------------

test('a pointer that never reports its release does not hold the canvas mid-gesture', () => {
  for (const ending of ['pointercancel', 'lostpointercapture']) {
    const { timeline, canvas, events } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' });
    canvas.fire('pointerdown', { pointerId: 7, clientX: 300, clientY: 10 });
    canvas.fire('pointermove', { pointerId: 7, clientX: 340, clientY: 10 });
    assert.equal(events.at(-1).dragging, true);
    canvas.fire(ending, { pointerId: 7, clientX: 340, clientY: 10 });
    assert.equal(events.at(-1).dragging, false, `${ending} ends the gesture`);
    assert.equal(timeline._pointers.size, 0, `${ending} forgets the pointer, or the next press reads as a pinch`);
    timeline.destroy();
  }
});

test('leaving the canvas with no button held clears a pointer still recorded', () => {
  const { timeline, canvas, events } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' });
  canvas.fire('pointerdown', { pointerId: 3, clientX: 300, clientY: 10 });
  canvas.fire('pointermove', { pointerId: 3, clientX: 340, clientY: 10, buttons: 1 });
  canvas.fire('pointerleave', { pointerId: 3, clientX: 900, clientY: 10, buttons: 1 });
  assert.equal(timeline._pointers.size, 1, 'a button still down is a drag in flight, wherever the pointer is');
  canvas.fire('pointerleave', { pointerId: 3, clientX: 900, clientY: 10, buttons: 0 });
  assert.equal(timeline._pointers.size, 0);
  assert.equal(events.at(-1).dragging, false);
  timeline.destroy();
});

test('destroy() still removes every listener, including the new ones', () => {
  const { timeline, canvas } = canvasOn({ unit: 'day', min: '20240101', max: '20241231' });
  assert.ok(canvas.count() >= 8);
  timeline.destroy();
  assert.equal(canvas.count(), 0);
});

// --- the stub canvas ---------------------------------------------------------------------------------

function stubCanvas(width = 800, height = 60) {
  const listeners = new Map();
  const calls = [];
  const ctx = new Proxy({}, {
    get(target, name) {
      if (name === 'measureText') return (text) => ({ width: String(text).length * 6 });
      if (name in target) return target[name];
      return (...args) => {
        calls.push([name, args]);
      };
    },
    set(target, name, value) {
      target[name] = value;
      return true;
    },
  });
  return {
    style: {}, width: 0, height: 0, tabIndex: -1, calls, listeners,
    hasAttribute: () => false,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: (type, fn) => listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)),
    focus() {}, setPointerCapture() {},
    fire(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn({ preventDefault() {}, clientX: 0, clientY: 0, pointerId: 1, ...event });
    },
    count: () => [...listeners.values()].reduce((n, list) => n + list.length, 0),
  };
}

function canvasOn(axis, options = {}) {
  // Frames are run by hand, and a cancelled one really goes: the point of
  // `cancelAnimationFrame` here is that nothing is left queued.
  const queue = new Map();
  let seq = 0;
  globalThis.requestAnimationFrame = (fn) => {
    queue.set(++seq, fn);
    return seq;
  };
  globalThis.cancelAnimationFrame = (id) => queue.delete(id);
  const canvas = stubCanvas();
  const events = [];
  const timeline = new TimelineCanvas(canvas, { onChange: (e) => events.push(e), ...options });
  timeline.setAxis(axis);
  return {
    timeline, canvas, events,
    pending: () => queue.size,
    runFrames: () => {
      const due = [...queue.values()];
      queue.clear();
      for (const fn of due) fn();
    },
  };
}
