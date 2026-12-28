// `ctx.deliveryOrder` on the hyparquet engine's `run()`: 'file' (the
// default, AGENTS.md pitfall 9 -- downloads depend on stable output order)
// delivers `onBatch` strictly in row-group order, holding a faster later
// read until every earlier one has arrived. 'completion' hands each row
// group's batch to `onBatch` the moment ITS OWN read finishes, so a slow
// early row group no longer holds up every later one -- the fix behind
// ImagerySearch's "first scenes" latency (recipe 7).
//
// Every test here runs the production engine against a real parquet file
// served over a fake, latency-controlled `fetch` (see
// helpers/fake-parquet-host.js) -- the only faked thing is the network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { createHyparquetEngine } from '../src/engine-hyparquet.js';
import { openFakeHostedParquet, enginePlanFor } from './helpers/fake-parquet-host.js';

async function runCollect(enginePlan, ctx = {}) {
  const engine = createHyparquetEngine();
  const ids = [];
  const deliveries = []; // one entry per onBatch call, in the order onBatch was actually invoked
  const progress = [];
  const result = await engine.run(
    enginePlan,
    async (batch) => {
      deliveries.push([...batch.columns.id]);
      for (const v of batch.columns.id) ids.push(v);
    },
    { onProgress: (p) => progress.push({ ...p }), ...ctx },
  );
  return { result, ids, deliveries, progress };
}

test("deliveryOrder: 'completion' delivers a later row group before an earlier, slower one", async () => {
  // Request ordinal 0..1 are the footer reads; the row-group reads follow.
  // Each successive group is made FASTER than the one before it, so
  // completion order is the exact reverse of row-group (file) order. Each
  // run gets its OWN handle/host: `rangeFetch`'s `delayMs(ordinal)` counts
  // requests against one host, and reusing a handle across two runs would
  // let the second run's ordinals drift past the point the delay curve
  // actually varies.
  const timing = { groups: 8, rowsPerGroup: 5, delayMs: (ordinal) => Math.max(0, 200 - ordinal * 20) };

  const fileOrder = await runCollect(enginePlanFor({ handle: (await openFakeHostedParquet(timing)).handle }), { maxConcurrentRequests: 8 });
  assert.equal(fileOrder.deliveries[0][0], 'g0-r0', "default ('file') delivery order is unchanged: group 0 first, however fast group 7 finishes");
  assert.deepEqual(fileOrder.ids.slice(0, 5), ['g0-r0', 'g0-r1', 'g0-r2', 'g0-r3', 'g0-r4']);

  const completion = await runCollect(enginePlanFor({ handle: (await openFakeHostedParquet(timing)).handle }), { maxConcurrentRequests: 8, deliveryOrder: 'completion' });
  assert.equal(completion.deliveries[0][0], 'g7-r0', "'completion' delivers group 7's batch as soon as ITS read finishes, first");
  assert.deepEqual(completion.deliveries.at(-1), ['g0-r0', 'g0-r1', 'g0-r2', 'g0-r3', 'g0-r4'], 'group 0 (the slowest) arrives last');
  // Still every row, still correct -- just reordered.
  assert.deepEqual(completion.ids.slice().sort(), fileOrder.ids.slice().sort());
  assert.equal(completion.result.rows, fileOrder.result.rows);
  assert.equal(completion.result.requests, fileOrder.result.requests);
  assert.equal(completion.result.readBytes, fileOrder.result.readBytes);
});

test("deliveryOrder: 'completion' is bounded by maxConcurrentRequests, same as 'file'", async () => {
  const log = [];
  const { handle } = await openFakeHostedParquet({ groups: 8, rowsPerGroup: 5, delayMs: () => 80, log });
  const t0 = performance.now();
  await runCollect(enginePlanFor({ handle }), { maxConcurrentRequests: 8, deliveryOrder: 'completion' });
  const ms = performance.now() - t0;
  // 8 row groups, each 80ms, 8-way concurrency: about one read's worth of
  // wall time, not 8x -- the same parallelism 'file' mode already proved
  // in engine-concurrency.test.js.
  assert.ok(ms < 8 * 80, `expected well under 640ms for 8-way parallel reads, got ${Math.round(ms)}ms`);
});

test("deliveryOrder: 'completion' honours filter.limit, by COMPLETION order -- a documented, deliberate difference from 'file'", async () => {
  // Group 7 (the last, file-order) finishes first; group 0 last. A limit
  // that fits exactly one group's rows is satisfied by whichever group
  // completes first in each mode.
  const makePlan = async () =>
    (await openFakeHostedParquet({ groups: 8, rowsPerGroup: 5, delayMs: (ordinal) => Math.max(0, 200 - ordinal * 20) })).handle;

  const fileHandle = await makePlan();
  const fileOrder = await runCollect(enginePlanFor({ handle: fileHandle, filter: { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' }, limit: 5 } }), {
    maxConcurrentRequests: 8,
    limit: 5,
  });
  assert.deepEqual(fileOrder.ids, ['g0-r0', 'g0-r1', 'g0-r2', 'g0-r3', 'g0-r4'], "'file' mode's limit is satisfied by the FIRST row group, in file order");

  const completionHandle = await makePlan();
  const completion = await runCollect(
    enginePlanFor({ handle: completionHandle, filter: { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' }, limit: 5 } }),
    { maxConcurrentRequests: 8, limit: 5, deliveryOrder: 'completion' },
  );
  assert.deepEqual(completion.ids, ['g7-r0', 'g7-r1', 'g7-r2', 'g7-r3', 'g7-r4'], "'completion' mode's limit is satisfied by whichever row group finishes FIRST -- here group 7, the fastest");
  assert.equal(completion.result.rows, 5);

  // Deterministic for the SAME query against the SAME (fake) network
  // timing: running it again gives the identical set, not a random one.
  const again = await runCollect(
    enginePlanFor({ handle: await makePlan(), filter: { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' }, limit: 5 } }),
    { maxConcurrentRequests: 8, limit: 5, deliveryOrder: 'completion' },
  );
  assert.deepEqual(again.ids, completion.ids);
});

test("deliveryOrder: 'completion' still propagates cancellation and leaves no read unhandled", async () => {
  const controller = new AbortController();
  const { handle } = await openFakeHostedParquet({ groups: 20, rowsPerGroup: 4, delayMs: () => 20, signal: controller.signal });
  const engine = createHyparquetEngine();

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    let delivered = 0;
    await assert.rejects(
      engine.run(
        enginePlanFor({ handle }),
        async () => {
          delivered += 1;
          if (delivered === 2) controller.abort('user cancelled');
        },
        { signal: controller.signal, maxConcurrentRequests: 6, deliveryOrder: 'completion' },
      ),
      (err) => err.code === 'CANCELLED',
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test("deliveryOrder: 'completion' progress counters stay monotonic and end on the real totals", async () => {
  const { handle } = await openFakeHostedParquet({ groups: 10, rowsPerGroup: 6, delayMs: (o) => Math.max(0, 100 - o * 10) });
  const run = await runCollect(enginePlanFor({ handle }), { maxConcurrentRequests: 10, deliveryOrder: 'completion' });
  let prev = { rowGroupsDone: 0, requests: 0, bytesRead: 0, rowsScanned: 0, rowsMatched: 0 };
  for (const p of run.progress) {
    for (const k of Object.keys(prev)) assert.ok(p[k] >= prev[k], `${k} went backwards: ${prev[k]} -> ${p[k]}`);
    assert.equal(p.rowGroupsTotal, 10);
    prev = p;
  }
  assert.equal(run.progress.at(-1).rowGroupsDone, 10);
  assert.equal(run.result.requests, 10);
});
