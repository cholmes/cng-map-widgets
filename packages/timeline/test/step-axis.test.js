// A timeline driven by an axis that is not a calendar.
//
// The acceptance criteria of issue #42, as tests: stepping, playback and
// label rendering over a custom axis, and the calendar unchanged beside it.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createChunkSet, createPlayback, forSelection, forView, hasStepAxis, listAxis, makeAxis,
  registerStepAxis, stepAxisOf, stepUnits, ticks, TimelineCanvas, validateChunks,
} from '../src/index.js';
import { fakeFormat, fakeTimers, flush } from './helpers/fake-format.js';

/** The same stub canvas and hand-run frames the canvas suite uses. */
function stubCanvas(width = 800, height = 60) {
  const listeners = new Map();
  const calls = [];
  const ctx = new Proxy({}, {
    get(target, name) {
      if (name === 'measureText') return (text) => ({ width: String(text).length * 6 });
      if (name in target) return target[name];
      return (...args) => calls.push([name, args]);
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
  };
}

function frames() {
  const queue = [];
  globalThis.requestAnimationFrame = (fn) => queue.push(fn);
  globalThis.cancelAnimationFrame = () => {};
  return () => {
    for (const fn of queue.splice(0)) fn();
  };
}

// A forecast's lead times: ordered, labelled, and not a calendar. Seconds as
// the key (what a Zarr store's own coordinate carries), hours as the label.
const LEADS = [0, 3, 6, 9, 12, 24, 48, 72, 120, 168, 240, 384];
const leadSteps = LEADS.map((h) => ({ key: String(h * 3600).padStart(7, '0'), label: `+${h}h` }));
const KEY = (h) => String(h * 3600).padStart(7, '0');

// Registered once for the whole file: `registerStepAxis` is deliberately a
// one-way door, so re-registering the same unit per test would throw.
const lead = registerStepAxis(listAxis({ unit: 'lead', steps: leadSteps }));

const chunk = (over) => ({
  id: 'run', start: KEY(0), end: KEY(384), unit: 'lead', format: 'fake',
  url: 'https://example.org/run.bin', ...over,
});

test('a list axis orders, labels and round-trips its own keys', () => {
  assert.equal(lead.unit, 'lead');
  assert.equal(lead.calendar, false);
  assert.equal(lead.count, 12);
  assert.equal(lead.index(KEY(168)), 9);
  assert.equal(lead.key(9), KEY(168));
  assert.equal(lead.format(KEY(168)), '+168h');
  assert.equal(lead.knows(KEY(168)), true);
  assert.equal(lead.knows('20240101'), false);
  // Its base space is itself, so a bucket is one step and covers only itself.
  assert.equal(lead.base, 'lead');
  assert.equal(lead.basePerStep, 1);
  assert.deepEqual(lead.toBase(KEY(3)), [KEY(3), KEY(3)]);
  assert.equal(lead.fromBase(KEY(3)), KEY(3));
});

test('ordering is the publisher\'s, not the key text\'s', () => {
  // "+168h" sorts before "+3h" as text. The axis orders by position, which is
  // the whole reason a step is a list entry and not a parsed string.
  assert.equal(lead.compare(KEY(3), KEY(168)), -1);
  assert.ok(lead.index(KEY(3)) < lead.index(KEY(168)));
});

test('a key the axis does not list is refused, never clamped', () => {
  // Silently reading an unknown step as step 0 would draw the wrong slice and
  // report the right one.
  assert.throws(() => lead.index(KEY(5)), (err) => err.code === 'TIMELINE_INVALID');
  assert.throws(() => stepAxisOf('gefs-member'), (err) => {
    assert.match(err.message, /unknown unit/);
    assert.match(err.message, /registerStepAxis/);
    return err.code === 'TIMELINE_INVALID';
  });
});

test('a built-in axis cannot be replaced', () => {
  for (const unit of ['day', 'month']) {
    assert.throws(() => registerStepAxis(listAxis({ unit, steps: ['a', 'b'] })), (err) => err.code === 'TIMELINE_INVALID');
  }
  assert.ok(hasStepAxis('day') && hasStepAxis('month') && hasStepAxis('lead'));
  assert.ok(stepUnits().includes('lead'));
});

test('a list axis refuses a duplicate or keyless step', () => {
  assert.throws(() => listAxis({ unit: 'dup', steps: ['a', 'a'] }), (err) => err.code === 'TIMELINE_INVALID');
  assert.throws(() => listAxis({ unit: 'none', steps: [{ label: 'x' }] }), (err) => err.code === 'TIMELINE_INVALID');
  assert.throws(() => listAxis({ unit: 'empty', steps: [] }), (err) => err.code === 'TIMELINE_INVALID');
});

test('makeAxis draws a custom axis, and keyAt/indexOf speak its keys', () => {
  const axis = makeAxis({ unit: 'lead', min: KEY(0), max: KEY(384) });
  assert.equal(axis.unit, 'lead');
  assert.equal(axis.count, 12);
  assert.equal(axis.origin, 0);
  assert.equal(axis.keyAt(9), KEY(168));
  assert.equal(axis.indexOf(KEY(168)), 9);
  assert.equal(axis.steps, lead);

  // An axis over part of the list is offset by its origin, as a calendar one is.
  const tail = makeAxis({ unit: 'lead', min: KEY(24), max: KEY(384) });
  assert.equal(tail.origin, 5);
  assert.equal(tail.count, 7);
  assert.equal(tail.indexOf(KEY(24)), 0);
});

test('labels come from the axis, thinned to fit the width', () => {
  const axis = makeAxis({ unit: 'lead', min: KEY(0), max: KEY(384) });
  const wide = ticks(axis, [0, 12], 1200);
  assert.deepEqual(wide.map((t) => t.label), leadSteps.map((s) => s.label));
  assert.deepEqual(wide.map((t) => t.index), [...leadSteps.keys()]);

  // Too narrow for twelve labels: fewer, and every one still a real step.
  const narrow = ticks(axis, [0, 12], 160);
  assert.ok(narrow.length < wide.length, `${narrow.length} < ${wide.length}`);
  for (const t of narrow) assert.ok(leadSteps.some((s) => s.label === t.label), t.label);
  // Thinning keeps landing on the same steps rather than sliding between sets.
  assert.deepEqual(narrow.map((t) => t.index % 5), narrow.map(() => 0));
});

test('chunks on a custom axis validate without being read as dates', () => {
  const [c] = validateChunks([chunk()]);
  assert.equal(c.unit, 'lead');
  assert.equal(c.start, KEY(0));
  assert.equal(c.end, KEY(384));
  // The refusal names the axis, not ISO 8601 -- the failure a date parser gave.
  assert.throws(() => validateChunks([chunk({ start: '+0h' })]), (err) => {
    assert.match(err.message, /not a step of the "lead" axis/);
    return err.code === 'TIMELINE_INVALID';
  });
  assert.throws(() => validateChunks([chunk({ unit: 'nope' })]), (err) => {
    assert.match(err.message, /registerStepAxis/);
    return err.code === 'TIMELINE_INVALID';
  });
  // A chunk whose end precedes its start is still caught, by position.
  assert.throws(() => validateChunks([chunk({ start: KEY(384), end: KEY(0) })]), (err) => err.code === 'TIMELINE_INVALID');
});

test('forView and forSelection work in the custom axis\'s own space', () => {
  const runs = validateChunks([
    chunk({ id: 'early', start: KEY(0), end: KEY(24) }),
    chunk({ id: 'late', start: KEY(48), end: KEY(384) }),
  ]);
  assert.deepEqual(forView(runs, { from: KEY(0), to: KEY(24) }).load.map((c) => c.id), ['early']);
  assert.equal(forView(runs, { from: KEY(0), to: KEY(24) }).unit, 'lead');
  assert.deepEqual(forView(runs, { from: KEY(0), to: KEY(384) }).load.map((c) => c.id), ['early', 'late']);
  assert.deepEqual(forSelection(runs, { from: KEY(120), to: KEY(240) }, 'lead').map((c) => c.id), ['late']);
  // A selection inside the gap between them draws from neither.
  assert.deepEqual(forSelection(runs, { from: KEY(24), to: KEY(24) }, 'lead').map((c) => c.id), ['early']);
});

test('a chunk set loads, draws and steps on a custom axis', async () => {
  const clock = fakeTimers();
  const fake = fakeFormat({ settleOnMount: true });
  const set = createChunkSet({ chunks: validateChunks([chunk()]), formats: { fake: fake.format }, timers: clock.timers });

  set.setView({ from: KEY(0), to: KEY(384) });
  await flush();
  clock.advance(1000);
  await flush();

  assert.equal(set.state.unit, 'lead');
  assert.equal(set.state.axis.min, KEY(0));
  assert.equal(set.state.axis.max, KEY(384));
  assert.deepEqual(set.state.loaded, ['run']);
  assert.deepEqual(set.state.gaps, []);

  set.setSelection({ from: KEY(24), to: KEY(48) });
  await flush();
  assert.deepEqual(set.state.drawing, ['run']);
  // The window handed to the mount is in the axis's own keys.
  const window = fake.mounts.get('run').window;
  assert.equal(window.unit, 'lead');
  assert.deepEqual(window.ranges, [[KEY(24), KEY(48)]]);

  set.destroy();
});

test('playback steps a custom axis one step at a time', async () => {
  const seen = [];
  const axis = makeAxis({ unit: 'lead', min: KEY(0), max: KEY(384) });
  let i = 0;
  const play = createPlayback({
    speed: 8,
    step: () => {
      i = (i + 1) % axis.count;
      seen.push(axis.keyAt(i));
      return true;
    },
  });
  play.play();
  await new Promise((r) => setTimeout(r, 900));
  play.pause();
  assert.ok(seen.length >= 2, `stepped ${seen.length} times`);
  // Every step it landed on is a real step of the axis, in order.
  for (const key of seen) assert.ok(lead.knows(key), key);
  assert.equal(seen[0], KEY(3));
});

test('the canvas paints a custom axis and reports its own keys back', () => {
  const runFrames = frames();
  const canvas = stubCanvas();
  let event = null;
  const tl = new TimelineCanvas(canvas, { onChange: (e) => { event = e; } });
  tl.setAxis({ unit: 'lead', min: KEY(0), max: KEY(384) });
  tl.setValues({ [KEY(24)]: 5, [KEY(48)]: 9 });
  runFrames();

  assert.ok(canvas.calls.some(([name]) => name === 'fillRect'), 'painted');
  assert.ok(canvas.calls.some(([name]) => name === 'fillText'), 'labelled');
  // The labels it drew are this axis's own, not a calendar's.
  const text = canvas.calls.filter(([name]) => name === 'fillText').map(([, args]) => String(args[0]));
  assert.ok(text.some((t) => t.startsWith('+')), text.slice(0, 6).join(','));

  // What it reports back is the axis's own keys, where a calendar axis reports days.
  tl.setSelectionDays(KEY(24), KEY(120));
  runFrames();
  assert.equal(tl.selectionDays().from, KEY(24));
  assert.equal(tl.selectionDays().to, KEY(120));
  assert.ok(lead.knows(tl.viewDays().from), tl.viewDays().from);
  assert.equal(event.unit, 'lead');

  tl.destroy();
});

test('the calendar is untouched beside it', () => {
  const days = makeAxis({ unit: 'day', min: '20240101', max: '20240131' });
  assert.equal(days.count, 31);
  assert.equal(days.keyAt(0), '20240101');
  assert.equal(days.steps.calendar, true);
  assert.equal(days.steps.base, 'day');

  const months = makeAxis({ unit: 'month', min: '202401', max: '202412' });
  assert.equal(months.count, 12);
  assert.equal(months.steps.basePerStep, 30.44);
  assert.deepEqual(months.steps.toBase('202402'), ['20240201', '20240229']);
  assert.equal(ticks(months, [0, 12], 1200)[0].label, 'Jan 2024');
});
