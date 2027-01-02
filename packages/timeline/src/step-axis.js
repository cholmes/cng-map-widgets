// @cngeo/timeline -- the step axis: the alphabet an axis counts in.
//
// Until 0.7 a timeline could only count in calendar days or months, because
// every consultation of a bucket key went straight to `keys.js`. That is the
// right default -- most published chunk sets are dated -- but it is not the
// only ordered, labelled axis worth scrubbing. A weather forecast's natural
// axis is its lead times (`+0h`, `+3h`, ... `+384h`): ordered, labelled, and
// not a calendar at all.
//
// A STEP AXIS is that alphabet, behind one small interface: how a key becomes
// an ordinal, how an ordinal becomes a key, how a key is read by a person, and
// how a run of them is labelled across a width of pixels. The calendar is one
// implementation of it (`'day'`, `'month'`), registered here; `listAxis` is
// another, for an axis that is simply a list of steps.
//
// The one subtle member is BASE SPACE. Every public boundary of this package
// speaks one interchange currency -- `ChunkDescriptor.start`/`.end`,
// `setView`, `setSelection`, `TimelineCanvas.viewDays()` -- and on a calendar
// axis that currency is the day key, which is why a monthly axis has to say
// which days its buckets cover. An axis whose buckets are its own finest step
// has no such projection to make: its base space IS its bucket space, and
// `toBase`/`fromBase` are the identity. Writing it this way is what lets
// chunks.js, the orchestrator and the canvas go on speaking one currency
// without knowing whether it is a date.

import { CngError } from '@cngeo/spec';
import { bucketKeyOfDay, civilFromDays, compareKeys, dayRangeOfKey, daysFromCivil, formatKey, indexKey, keyIndex, unitOfKey } from './keys.js';

const invalid = (message, context) => new CngError(message, 'TIMELINE_INVALID', { retryable: false, context });

/**
 * @typedef {Object} StepAxis
 * @property {string} unit        Its name, as a `ChunkDescriptor.unit` names it.
 * @property {boolean} calendar   True for the built-in `'day'`/`'month'`; a consumer that
 *   offers `<input type="date">` or a "last 30 days" preset should check this before it does.
 * @property {string} base        The unit of its base space (`'day'` for the calendar pair,
 *   its own `unit` for a self-based axis).
 * @property {number} basePerStep Base-space keys per bucket, for zoom arithmetic. 1, or 30.44 for months.
 * @property {number|null} count  How many steps there are, when the axis is finite. Null for the calendar.
 * @property {(key: string) => boolean} knows  Whether this key is one of its steps. Used to tell
 *   a key of one unit from a key of another, where a calendar once did it by counting digits.
 * @property {(key: string) => number} index   The key's absolute ordinal. Throws for a key it does not know.
 * @property {(index: number) => string} key   The inverse.
 * @property {(key: string) => string} format  The key as a person reads it.
 * @property {(a: string, b: string) => number} compare
 * @property {(key: string) => [string, string]} toBase    First and last base key the bucket covers.
 * @property {(baseKey: string) => string} fromBase        The bucket a base key falls in.
 * @property {(axis: object, domain: [number, number], width: number) => { index: number, label: string, major: boolean }[]} ticks
 */

/** @type {Map<string, StepAxis>} */
const AXES = new Map();

/**
 * Register a step axis, so that chunks naming `axis.unit` can be read.
 *
 * Registering over a built-in (`'day'`, `'month'`) is refused: a chunk set
 * somewhere else on the page would silently change meaning.
 * @param {StepAxis} axis
 * @returns {StepAxis} the axis, so a caller can register and keep it in one line.
 * @throws {CngError} `TIMELINE_INVALID`
 */
export function registerStepAxis(axis) {
  const unit = axis?.unit;
  if (typeof unit !== 'string' || !unit) throw invalid('A step axis needs a unit: the name its chunks use.', { unit });
  if (BUILT_IN.has(unit)) throw invalid(`"${unit}" is a built-in step axis and cannot be replaced.`, { unit });
  for (const member of ['knows', 'index', 'key', 'format', 'toBase', 'fromBase', 'ticks']) {
    if (typeof axis[member] !== 'function') throw invalid(`The "${unit}" step axis has no ${member}().`, { unit, member });
  }
  AXES.set(unit, axis);
  return axis;
}

/**
 * The step axis a unit names.
 * @param {string} unit
 * @returns {StepAxis}
 * @throws {CngError} `TIMELINE_INVALID` naming the units that ARE known, because
 *   the usual cause is a chunk built before its axis was registered.
 */
export function stepAxisOf(unit) {
  const axis = AXES.get(unit);
  if (axis) return axis;
  throw invalid(
    `unknown unit ${JSON.stringify(unit)}: this timeline counts in ${[...AXES.keys()].map((u) => `"${u}"`).join(', ')}.` +
      ' A custom axis must be registered with registerStepAxis() before a chunk names it.',
    { unit, known: [...AXES.keys()] },
  );
}

/** Whether a unit is known, without throwing. */
export function hasStepAxis(unit) {
  return AXES.has(unit);
}

/** Every registered unit, finest built-in first. */
export function stepUnits() {
  return [...AXES.keys()];
}

// ------------------------------------------------------------- the calendar

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Month-axis steps, in months. Every one divides the absolute month ordinal
// evenly, so ticks land on January (or on quarters) with no alignment pass.
const MONTH_STEPS = [1, 3, 12, 24, 60, 120, 600];
// Day-axis steps wider than a week, in months.
const DAY_MONTH_STEPS = [1, 3, 12, 60];

function* monthStarts(fromDay, toDay) {
  let [y, m] = civilFromDays(Math.floor(fromDay));
  let d = daysFromCivil(y, m, 1);
  while (d <= toDay) {
    yield [d, y, m];
    if (++m > 12) {
      m = 1;
      y += 1;
    }
    d = daysFromCivil(y, m, 1);
  }
}

/**
 * The calendar's own ticks, generated from the calendar rather than by
 * scanning the visible buckets, so the work is proportional to the labels
 * drawn and not to the span.
 * @returns {{ index: number, label: string, major: boolean }[]}
 */
export function calendarTicks(axis, domain, width) {
  const span = domain[1] - domain[0];
  if (!(span > 0) || !(width > 0)) return [];
  const px = width / span;
  const a0 = axis.origin + domain[0];
  const a1 = axis.origin + domain[1];
  const out = [];
  const push = (abs, label, major) => {
    if (abs >= a0 && abs < a1) out.push({ index: abs - axis.origin, label, major });
  };

  if (axis.unit === 'month') {
    const step = MONTH_STEPS.find((s) => s * px >= MIN_LABEL_PX) || MONTH_STEPS[MONTH_STEPS.length - 1];
    for (let i = Math.ceil(a0 / step) * step; i < a1; i += step) {
      const y = Math.floor(i / 12);
      const m = i - y * 12 + 1;
      push(i, step >= 12 ? String(y) : m === 1 ? `${MON[0]} ${y}` : MON[m - 1], m === 1);
    }
    return out;
  }

  if (px >= MIN_LABEL_PX) {
    for (let i = Math.ceil(a0); i < a1; i++) {
      const [, m, d] = civilFromDays(i);
      push(i, d === 1 ? `${MON[m - 1]} ${d}` : String(d), d === 1);
    }
    return out;
  }
  if (px * 7 >= MIN_LABEL_PX) {
    // A day-of-month grid, not a rolling week: ticks that drift with the
    // domain make the axis look like it is sliding under the bars.
    for (const [start, , m] of monthStarts(a0, a1)) {
      for (const d of [1, 8, 15, 22]) push(start + d - 1, d === 1 ? MON[m - 1] : String(d), d === 1);
    }
    return out;
  }
  const step = DAY_MONTH_STEPS.find((s) => s * 30.44 * px >= MIN_LABEL_PX) || DAY_MONTH_STEPS[DAY_MONTH_STEPS.length - 1];
  for (const [start, y, m] of monthStarts(a0, a1)) {
    if (step >= 12) {
      if (m === 1 && y % (step / 12) === 0) push(start, String(y), true);
    } else if ((m - 1) % step === 0) {
      push(start, m === 1 ? String(y) : MON[m - 1], m === 1);
    }
  }
  return out;
}


// The two built-ins delegate to keys.js rather than reimplementing it: the
// civil-calendar arithmetic there is tested to the day and ported from a
// shipped product, and a second copy is how the two drift.
const calendarAxis = (unit) => ({
  unit,
  calendar: true,
  base: 'day',
  basePerStep: unit === 'month' ? 30.44 : 1,
  count: null,
  knows: (key) => {
    try {
      return unitOfKey(key) === unit;
    } catch {
      return false;
    }
  },
  index: (key) => keyIndex(key, unit),
  key: (i) => indexKey(i, unit),
  format: (key) => formatKey(key, unit),
  compare: compareKeys,
  toBase: (key) => dayRangeOfKey(key, unit),
  fromBase: (dayKey) => bucketKeyOfDay(dayKey, unit),
  ticks: calendarTicks,
});

const BUILT_IN = new Set(['day', 'month']);
AXES.set('day', calendarAxis('day'));
AXES.set('month', calendarAxis('month'));

/** `'day'` or `'month'`, by a calendar key's width. Unchanged, and calendar-only. */
export { unitOfKey };

// ------------------------------------------------------------------ a list

// A label needs this much room before the next one, or they collide. The same
// figure axis.js uses for the calendar.
const MIN_LABEL_PX = 54;
// Strides tried in order, so that a thinned axis keeps landing on the same
// steps as it thins rather than sliding between two sets of them.
const STRIDES = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];

/**
 * A step axis that is simply an ordered list of steps.
 *
 * This is the axis for anything whose steps are published rather than
 * computed: a forecast's lead times, an ensemble's members, a list of model
 * runs. Keys are the list's own, so they survive a round trip through a URL
 * or a saved layer; ordinals are positions in the list, so ordering is the
 * publisher's and not a parse of the key text.
 *
 * ```js
 * const lead = listAxis({
 *   unit: 'lead',
 *   steps: [{ key: '000', label: '+0h' }, { key: '003', label: '+3h' }],
 * });
 * registerStepAxis(lead);
 * ```
 *
 * A bare string is taken as a step whose key and label are the same, so
 * `steps: ['Jan', 'Feb']` is the short form.
 *
 * @param {{ unit: string, steps: ({ key: string, label?: string }|string)[], format?: (step: object, index: number) => string }} options
 * @returns {StepAxis}
 * @throws {CngError} `TIMELINE_INVALID`
 */
export function listAxis(options) {
  const unit = options?.unit;
  if (typeof unit !== 'string' || !unit) throw invalid('listAxis needs a unit: the name its chunks use.', { unit });
  const raw = options?.steps;
  if (!Array.isArray(raw) || !raw.length) throw invalid(`The "${unit}" axis needs a non-empty list of steps.`, { unit });

  const keys = [];
  const labels = [];
  const at = new Map();
  raw.forEach((step, i) => {
    const key = typeof step === 'string' ? step : step?.key;
    if (typeof key !== 'string' || !key) throw invalid(`Step ${i} of the "${unit}" axis has no key.`, { unit, index: i, step });
    if (at.has(key)) throw invalid(`The "${unit}" axis lists the step "${key}" twice: a step's key must be its own.`, { unit, key });
    at.set(key, i);
    keys.push(key);
    labels.push(typeof step === 'string' ? step : (step.label ?? key));
  });
  if (typeof options.format === 'function') {
    raw.forEach((step, i) => {
      labels[i] = String(options.format(typeof step === 'string' ? { key: step } : step, i));
    });
  }

  const indexOf = (key) => {
    const i = at.get(key);
    // A key this axis does not list is refused rather than clamped. A
    // timeline that silently read an unknown step as step 0 would draw the
    // wrong slice and report the right one.
    if (i === undefined) {
      throw invalid(`The "${unit}" axis has no step ${JSON.stringify(key)}.`, { unit, key, steps: keys.length });
    }
    return i;
  };

  return {
    unit,
    calendar: false,
    base: unit,
    basePerStep: 1,
    count: keys.length,
    steps: keys.map((key, i) => ({ key, label: labels[i] })),
    knows: (key) => at.has(key),
    index: indexOf,
    key: (i) => {
      const n = Math.round(i);
      // Clamped, not refused: the canvas asks for the key under a pixel, and a
      // domain may legitimately run a fraction past either end.
      return keys[n < 0 ? 0 : n >= keys.length ? keys.length - 1 : n];
    },
    format: (key) => (at.has(key) ? labels[at.get(key)] : String(key)),
    compare: (a, b) => {
      const ia = indexOf(a);
      const ib = indexOf(b);
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    },
    toBase: (key) => {
      indexOf(key);
      return [key, key];
    },
    fromBase: (key) => key,
    ticks: (axis, domain, width) => {
      const span = domain[1] - domain[0];
      if (!(span > 0) || !(width > 0)) return [];
      const px = width / span;
      const stride = STRIDES.find((s) => s * px >= MIN_LABEL_PX) ?? STRIDES[STRIDES.length - 1];
      const a0 = axis.origin + domain[0];
      const a1 = axis.origin + domain[1];
      const out = [];
      for (let i = Math.ceil(a0 / stride) * stride; i < a1; i += stride) {
        if (i < 0 || i >= keys.length) continue;
        if (i < a0) continue;
        // Every tick of a list axis is major: there is no January to be
        // quieter than, and the canvas uses `major` only to pick a weight.
        out.push({ index: i - axis.origin, label: labels[i], major: true });
      }
      return out;
    },
  };
}
