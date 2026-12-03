import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, crc32Update, crc32Final, crc32Combine } from '../src/crc32.js';

const enc = new TextEncoder();

test('crc32 matches the published IEEE check values', () => {
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(enc.encode('The quick brown fox jumps over the lazy dog')), 0x414fa339);
});

test('crc32Update accumulates across chunk boundaries', () => {
  const whole = enc.encode('the quick brown fox');
  let state = crc32Update(whole.subarray(0, 4));
  state = crc32Update(whole.subarray(4, 11), state);
  state = crc32Update(whole.subarray(11), state);
  assert.equal(crc32Final(state), crc32(whole));
});

test('crc32Combine reproduces crc32(a ++ b) for every split of a random buffer', () => {
  // Deterministic pseudo-random bytes: a seeded LCG, so a failure is
  // reproducible rather than a flake.
  let seed = 0x2545f491;
  const data = new Uint8Array(4096);
  for (let i = 0; i < data.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    data[i] = (seed >>> 16) & 0xff;
  }
  for (const split of [0, 1, 2, 3, 7, 100, 101, 255, 256, 1023, 2048, 4095, 4096]) {
    const a = data.subarray(0, split);
    const b = data.subarray(split);
    assert.equal(
      crc32Combine(crc32(a), crc32(b), b.length),
      crc32(data),
      `split at ${split}`,
    );
  }
});

test('the table-driven update agrees with the bit-at-a-time definition', () => {
  // `crc32Update` is table-driven for speed (28.5 -> 296.2 MB/s, measured
  // on 64 MiB). The definition it has to match is the shift-and-xor loop,
  // written out here so the optimization cannot drift from it -- whole and
  // across every chunk boundary, since the spool updates incrementally.
  const bitwise = (bytes, seed = 0xffffffff) => {
    let crc = seed >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let b = 0; b < 8; b++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    return crc >>> 0;
  };
  let seed = 0x7f4a7c15;
  const data = new Uint8Array(1031); // a prime length, so no boundary is special
  for (let i = 0; i < data.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    data[i] = (seed >>> 16) & 0xff;
  }
  assert.equal(crc32Update(data), bitwise(data));
  for (let cut = 0; cut <= data.length; cut++) {
    assert.equal(
      crc32Update(data.subarray(cut), crc32Update(data.subarray(0, cut))),
      bitwise(data),
      `chunked at ${cut}`,
    );
  }
  // Every single byte value, so no table entry is untested.
  const all = new Uint8Array(256);
  for (let i = 0; i < 256; i++) all[i] = i;
  assert.equal(crc32Update(all), bitwise(all));
});

test('crc32Combine with an empty tail is the head CRC', () => {
  const a = enc.encode('header');
  assert.equal(crc32Combine(crc32(a), crc32(new Uint8Array(0)), 0), crc32(a));
});

test('crc32Combine handles a length past 2^31 without int32 wraparound', () => {
  // The combine operator only reads `lenB` as a bit pattern, so this is
  // checkable without materialising 2 GiB: combining a 2^31+1-byte tail
  // must agree with doing it in two steps of known lengths.
  const half = 1 << 30;
  const crcHead = 0x12345678;
  const crcMidZeroRun = 0; // crc32 of any all-zero run is not 0, but the
  // identity below never needs it: combining is associative over lengths.
  const once = crc32Combine(crc32Combine(crcHead, crcMidZeroRun, half), crcMidZeroRun, half + 1);
  const twice = crc32Combine(crcHead, crc32Combine(crcMidZeroRun, crcMidZeroRun, half + 1), 2 * half + 1);
  assert.equal(once, twice);
});
