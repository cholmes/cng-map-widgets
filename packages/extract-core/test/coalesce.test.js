// Adaptive range-read coalescing (spec-draft/parquet-sidecar.md §16 step 9).
//
// Three layers, tested separately:
//   1. `coalesceRanges` -- the pure policy. Every threshold edge.
//   2. `coalescingBuffer` -- the AsyncBuffer wrapper: a burst of slices
//      becomes fewer underlying reads, each caller still gets exactly the
//      bytes it asked for, and a failure/abort still reaches every waiter.
//   3. The whole stack over a real parquet file and a counting fake host:
//      fewer HTTP requests, identical rows, and `est.requests` telling the
//      truth about the count.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { coalesceRanges, coalescingBuffer, resolveCoalescePolicy, COALESCE_DEFAULTS, plannedRequestCount } from '../src/coalesce.js';
import { openParquetFile, readRows } from '../src/parquet-io.js';
import { estimate, queryRows } from '../src/index.js';
import { rangeFetch } from './helpers/fake-parquet-host.js';
import { buildScenes, scenesDataset, scenesHost } from './helpers/scenes-fixture.js';

const ALL_ROWS = { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' } };

const r = (startByte, endByte) => ({ startByte, endByte });
const policy = (over = {}) => resolveCoalescePolicy({ ...over });

// --- 1. the pure policy ---------------------------------------------------

test('coalesceRanges merges touching and overlapping ranges', () => {
  assert.deepEqual(coalesceRanges([r(0, 10), r(10, 20)], policy()), [r(0, 20)]);
  assert.deepEqual(coalesceRanges([r(0, 10), r(5, 20)], policy()), [r(0, 20)]);
});

test('coalesceRanges sorts its input and is not confused by order', () => {
  assert.deepEqual(coalesceRanges([r(100, 110), r(0, 10)], policy({ gapBytes: 1024, wasteRatio: 10 })), [r(0, 110)]);
});

test('coalesceRanges merges across a gap at the threshold and not past it', () => {
  // useful bytes are large enough that the waste caps do not bind.
  const useful = 1_000_000;
  const near = [r(0, useful), r(useful + 1024, useful + 1024 + useful)];
  assert.deepEqual(coalesceRanges(near, policy({ gapBytes: 1024 })), [r(0, useful + 1024 + useful)]);
  assert.deepEqual(coalesceRanges(near, policy({ gapBytes: 1023 })), near);
});

test('coalesceRanges refuses a merge whose span would exceed maxSpanBytes', () => {
  const ranges = [r(0, 400), r(500, 900)];
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 1024, maxSpanBytes: 1000 })), [r(0, 900)]);
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 1024, maxSpanBytes: 899 })), ranges);
});

test('coalesceRanges never splits a single range larger than maxSpanBytes', () => {
  assert.deepEqual(coalesceRanges([r(0, 10_000)], policy({ maxSpanBytes: 100 })), [r(0, 10_000)]);
});

test('coalesceRanges caps the wasted bytes of one merge absolutely', () => {
  const ranges = [r(0, 1_000_000), r(1_010_000, 2_000_000)];
  const gap = 10_000;
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 65_536, maxWasteBytes: gap })), [r(0, 2_000_000)]);
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 65_536, maxWasteBytes: gap - 1 })), ranges);
});

test('coalesceRanges caps the wasted bytes of one merge relative to what it reads', () => {
  // 1,000 useful bytes either side of a 600-byte gap: 600 > 0.5 * 2,000 is
  // false, so it merges at ratio 0.5 but not at 0.25 (600 > 500).
  const ranges = [r(0, 1_000), r(1_600, 2_600)];
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 65_536, wasteRatio: 0.5 })), [r(0, 2_600)]);
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 65_536, wasteRatio: 0.25 })), ranges);
});

test('a run accumulates waste: three small gaps can exhaust the budget the first did not', () => {
  const ranges = [r(0, 100), r(200, 300), r(400, 500), r(600, 700)];
  // ratio 1.0: after merging all four, useful = 400, waste = 300 -- allowed.
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 65_536, wasteRatio: 1 })), [r(0, 700)]);
  // ratio 0.5 stops after the first merge (useful 200, waste 100 is allowed;
  // useful 300, waste 200 is not).
  assert.deepEqual(coalesceRanges(ranges, policy({ gapBytes: 65_536, wasteRatio: 0.5 })), [r(0, 300), r(400, 700)]);
});

test('a disabled policy is null, and coalesceRanges/coalescingBuffer are then no-ops', () => {
  assert.equal(resolveCoalescePolicy(false), null);
  assert.equal(resolveCoalescePolicy({ gapBytes: 0 }), null);
  // Nothing asked for is OFF: the measured request win does not pay for its
  // bytes at the engine's default concurrency (resolveCoalescePolicy's note).
  assert.equal(resolveCoalescePolicy(undefined), null);
  assert.equal(resolveCoalescePolicy(true)?.gapBytes, COALESCE_DEFAULTS.gapBytes);
  const file = { byteLength: 10, slice: () => new ArrayBuffer(0) };
  assert.equal(coalescingBuffer(file, null), file);
});

// --- 2. the AsyncBuffer wrapper ------------------------------------------

/** An in-memory AsyncBuffer that counts and records every slice it is asked for. */
function countingBuffer(bytes, { fail } = {}) {
  const calls = [];
  return {
    calls,
    byteLength: bytes.byteLength,
    async slice(start, end = bytes.byteLength) {
      calls.push([start, end]);
      if (fail) throw new Error('boom');
      return bytes.buffer.slice(start, end);
    },
  };
}

const sample = new Uint8Array(Array.from({ length: 4096 }, (_, i) => i % 251));

test('coalescingBuffer turns one burst of nearby slices into a single read', async () => {
  const inner = countingBuffer(sample);
  const buffer = coalescingBuffer(inner, policy({ gapBytes: 64, wasteRatio: 2 }));
  const [a, b, c] = await Promise.all([buffer.slice(0, 100), buffer.slice(140, 200), buffer.slice(220, 300)]);
  assert.equal(inner.calls.length, 1);
  assert.deepEqual(inner.calls[0], [0, 300]);
  assert.deepEqual(new Uint8Array(a), sample.slice(0, 100));
  assert.deepEqual(new Uint8Array(b), sample.slice(140, 200));
  assert.deepEqual(new Uint8Array(c), sample.slice(220, 300));
});

test('coalescingBuffer leaves a far-apart slice alone', async () => {
  const inner = countingBuffer(sample);
  const buffer = coalescingBuffer(inner, policy({ gapBytes: 64 }));
  await Promise.all([buffer.slice(0, 100), buffer.slice(2000, 2100)]);
  assert.equal(inner.calls.length, 2);
});

test('coalescingBuffer does not merge across a batch boundary (separate ticks)', async () => {
  const inner = countingBuffer(sample);
  const buffer = coalescingBuffer(inner, policy({ gapBytes: 1024, wasteRatio: 10 }));
  await buffer.slice(0, 100);
  await buffer.slice(140, 200);
  assert.equal(inner.calls.length, 2);
});

test('coalescingBuffer defaults the end of an open-ended slice to the file length', async () => {
  const inner = countingBuffer(sample);
  const buffer = coalescingBuffer(inner, policy());
  const whole = await buffer.slice(4000);
  assert.equal(whole.byteLength, 96);
  assert.deepEqual(inner.calls[0], [4000, 4096]);
});

test('coalescingBuffer propagates one failed merged read to every waiter', async () => {
  const inner = countingBuffer(sample, { fail: true });
  const buffer = coalescingBuffer(inner, policy({ gapBytes: 64, wasteRatio: 2 }));
  const results = await Promise.allSettled([buffer.slice(0, 100), buffer.slice(140, 200)]);
  assert.equal(inner.calls.length, 1);
  assert.deepEqual(
    results.map((x) => x.status),
    ['rejected', 'rejected'],
  );
});

test('coalescingBuffer turns a SYNCHRONOUS slice failure into a rejection, never a hang', async () => {
  // A dead in-flight read throws from `slice` rather than returning a
  // rejected promise (cancellation.test.js's `broken` handle is exactly
  // this). Inside the flush microtask that would be an unhandled exception
  // with every waiter left pending forever.
  const buffer = coalescingBuffer(
    {
      byteLength: 100,
      slice: () => {
        throw new Error('The user aborted a request.');
      },
    },
    policy(),
  );
  await assert.rejects(buffer.slice(0, 10), /aborted a request/);
});

// --- 3. the whole stack over a real parquet file -------------------------

/**
 * A parquet file whose selected columns are separated by a `pad` column, so
 * the gap between the chunks a projection reads is a size the test chooses.
 * @param {{ gap: number, groups?: number, rowsPerGroup?: number }} opts
 */
function buildPaddedParquet({ gap, groups = 4, rowsPerGroup = 8 }) {
  const a = [];
  const pad = [];
  const b = [];
  const rows = groups * rowsPerGroup;
  // Random-ish, incompressible payload so the pad column's chunk really is
  // about `gap` bytes per row group (snappy would squash a constant).
  let seed = 1;
  const noise = (n) => {
    let s = '';
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      s += String.fromCharCode(33 + (seed % 90));
    }
    return s;
  };
  for (let i = 0; i < rows; i++) {
    a.push(`a-${i}`);
    b.push(i);
    pad.push(noise(Math.ceil(gap / rowsPerGroup)));
  }
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'a', data: a, type: 'STRING', nullable: true },
      { name: 'pad', data: pad, type: 'STRING', nullable: true },
      { name: 'b', data: b, type: 'INT32', nullable: true },
    ],
    rowGroupSize: rowsPerGroup,
    compressed: false,
    createdBy: '@cngeo/extract-core coalesce test',
  });
  return new Uint8Array(buffer);
}

// The policies below raise `wasteRatio` well above its default because this
// fixture's two selected columns are a few hundred bytes a row group, so the
// pad gap dwarfs them -- the adaptive bound does its job and refuses, which
// is what the "large gap" test asserts with the DEFAULT policy. Raising it
// here isolates the gap/span mechanism from the ratio.

/** Read every row group of a file through `openParquetFile`, counting range requests. */
async function readAll(bytes, opts) {
  const log = [];
  const handle = await openParquetFile('https://example.invalid/padded.parquet', rangeFetch(bytes, { log }), opts);
  const footerRequests = log.length;
  const rows = [];
  for (const rg of handle.rowGroups) {
    rows.push(...(await readRows(handle, { rowStart: rg.rowStart, rowEnd: rg.rowEnd, columns: ['a', 'b'] })));
  }
  return { rows, handle, rowRequests: log.length - footerRequests, log };
}

test('a projection whose chunks sit a small gap apart reads fewer ranges, and the same rows', async () => {
  const bytes = buildPaddedParquet({ gap: 30_000 });
  const plain = await readAll(bytes, { coalesce: false });
  const merged = await readAll(bytes, { coalesce: { gapBytes: 65_536, wasteRatio: 1000 } });
  assert.deepEqual(merged.rows, plain.rows);
  assert.ok(plain.rowRequests > merged.rowRequests, `expected fewer requests than ${plain.rowRequests}, got ${merged.rowRequests}`);
  assert.equal(merged.rowRequests, plain.handle.rowGroups.length, 'one range per row group');
});

test('a projection whose chunks sit a large gap apart is not merged -- bounded waste', async () => {
  const bytes = buildPaddedParquet({ gap: 400_000 });
  const plain = await readAll(bytes, { coalesce: false });
  const merged = await readAll(bytes, { coalesce: true }); // the default policy, asked for
  assert.deepEqual(merged.rows, plain.rows);
  assert.equal(merged.rowRequests, plain.rowRequests);
  const bytesOf = (log) => log.reduce((n, e) => n + (e.end - e.start), 0);
  assert.equal(bytesOf(merged.log), bytesOf(plain.log));
});

test('plannedRequestCount predicts the range count a row-group read really issues', async () => {
  for (const gap of [30_000, 400_000]) {
    const bytes = buildPaddedParquet({ gap });
    for (const coalesce of [false, { gapBytes: 65_536, wasteRatio: 1000 }]) {
      const run = await readAll(bytes, { coalesce });
      const predicted = run.handle.rowGroups.reduce((n, rg) => n + plannedRequestCount(rg, ['a', 'b'], resolveCoalescePolicy(coalesce)), 0);
      assert.equal(predicted, run.rowRequests, `gap ${gap}, coalesce ${JSON.stringify(coalesce)}`);
    }
  }
});

// --- 4. the estimate tells the truth about the count ---------------------

test('est.requests is the range count a query really issues, with and without coalescing', async () => {
  for (const coalesce of [true, false]) {
    const host = scenesHost(buildScenes());
    const est = await estimate(scenesDataset(), null, ALL_ROWS, { fetch: host.fetch, coalesce });
    host.reset();
    const query = await queryRows(scenesDataset(), null, ALL_ROWS, { fetch: host.fetch, coalesce });
    assert.equal(query.rows.length, 12);
    // Reading a part's footer has always counted as the ONE request the
    // model calls it (it is three: a length probe, a tail, the rest of the
    // footer) -- what this asserts is the other half of the sum, the row
    // reads, which is the half that used to be out by about 4x.
    // A row read is anything that is neither the one-byte length probe nor a
    // read that runs to the end of the file (the footer).
    const rowReads = host.log.filter((e) => e.end !== null && e.end < host.bytes.byteLength && !(e.start === 0 && e.end === 1)).length;
    assert.equal(est.requests, 1 + rowReads, `coalesce ${String(coalesce)}`);
    assert.equal(query.plan.requests, est.requests);
  }
});

test('est.coalesce discloses the policy, the bytes it wastes and what it saves', async () => {
  const host = scenesHost(buildScenes());
  const est = await estimate(scenesDataset(), null, ALL_ROWS, { fetch: host.fetch, coalesce: true });
  assert.equal(est.coalesce.gapBytes, COALESCE_DEFAULTS.gapBytes);
  assert.ok(est.coalesce.requestsWithout >= est.requests);
  assert.ok(est.coalesce.wasteBytes >= 0);
  // `readBytes` keeps its meaning: the column-chunk bytes, exact. The waste
  // is reported beside it, never folded into it.
  assert.equal(est.readBytes.exact, true);
  const off = await estimate(scenesDataset(), null, ALL_ROWS, { fetch: host.fetch, coalesce: false });
  assert.equal(off.coalesce, null);
  assert.deepEqual(off.readBytes, est.readBytes);
});

test('cancelling a read aborts the merged request in flight', async () => {
  const bytes = buildPaddedParquet({ gap: 30_000 });
  const controller = new AbortController();
  const log = [];
  const handle = await openParquetFile('https://example.invalid/padded.parquet', rangeFetch(bytes, { log, delayMs: () => 50 }), {
    coalesce: { gapBytes: 65_536, wasteRatio: 1000 },
    signal: controller.signal,
  });
  const rg = handle.rowGroups[0];
  const reading = readRows(handle, { rowStart: rg.rowStart, rowEnd: rg.rowEnd, columns: ['a', 'b'] });
  controller.abort('test');
  await assert.rejects(reading, (err) => err.code === 'CANCELLED');
});
