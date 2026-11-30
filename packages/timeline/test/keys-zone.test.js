// A zone that is not UTC, set before anything here creates a `Date`: Node
// reads the zone once, so this cannot be a test inside another file.
//
// Pacific/Auckland is UTC+13 in January, so a date read in the machine's zone
// lands on the day BEFORE the one written -- the failure this pins.

process.env.TZ = 'Pacific/Auckland';

const { test } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { dayKeyOfDate } = await import('../src/keys.js');
const { validateChunks } = await import('../src/chunks.js');

test('the zone really is UTC+13, or this file proves nothing', () => {
  assert.equal(new Date(Date.UTC(2024, 0, 1)).getHours(), 13);
});

test('a date-time with no zone, and a day key, are UTC calendar days', () => {
  assert.equal(dayKeyOfDate('20240101'), '20240101');
  assert.equal(dayKeyOfDate('2024-01-01'), '20240101');
  assert.equal(dayKeyOfDate('2024-01-01T00:00:00'), '20240101');
  assert.equal(dayKeyOfDate('2024-01-01 00:00'), '20240101');
  assert.equal(dayKeyOfDate('2024-12-31T23:59:59.999'), '20241231');
  assert.equal(dayKeyOfDate('2024-01-01T00:00:00Z'), '20240101');
  assert.equal(dayKeyOfDate('2024-01-01T00:00:00+14:00'), '20231231', 'an offset that is given is honoured');
  assert.equal(dayKeyOfDate(new Date(Date.UTC(2024, 0, 1))), '20240101', 'a Date is the instant it is');
  assert.equal(dayKeyOfDate(null), null);
  assert.equal(dayKeyOfDate(undefined), null);
});

test('a string the ISO patterns do not match is refused, not read in the machine\'s zone', () => {
  for (const text of ['2024/01/01', 'Jan 1 2024', '1 January 2024', 'now', '2024']) {
    assert.throws(() => dayKeyOfDate(text), (err) => err.code === 'TIMELINE_INVALID' && err.message.includes(text), text);
  }
  // A well-formed string that names no real day is still just "not a date".
  assert.equal(dayKeyOfDate('2024-13-45'), null);
});

test('a chunk descriptor with such a date is refused by validateChunks, naming it', () => {
  assert.throws(
    () => validateChunks([{ id: 'a', start: '2024/01/01', end: '2024/01/31', unit: 'day', url: 'https://data.invalid/a.bin' }]),
    (err) => err.code === 'TIMELINE_INVALID',
  );
  // The forms a catalog or `describePmtilesChunk` really produces keep working.
  const [chunk] = validateChunks([{ id: 'a', start: '2024-01-01T00:00:00Z', end: '20240131', unit: 'day', url: 'https://data.invalid/a.bin' }]);
  assert.equal(chunk.start, '20240101');
  assert.equal(chunk.end, '20240131');
});
