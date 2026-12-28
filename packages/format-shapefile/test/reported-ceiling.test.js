// The bug report this package's streaming rewrite came from, pinned as
// arithmetic. A user on the published download demo
// (examples/download-demo, which hands `download()` a `memorySink()`)
// picked Shapefile output and saw:
//
//   Rows: ~41,162 (range 0-340,512)
//   Output: ~72,502,525 B (range 0-599,776,000 B)
//   Ceiling exceeded: outputBytes.
//
// Two things had to be true at once for that to happen, and this file
// asserts both of them against the real `effectiveCeiling` and the real
// `estimateShapefileBytes`:
//
//   1. the format declared itself buffering, so its `outputBytes` ceiling
//      was `memoryBudget / memoryFactor` = 1 GiB / 3 = 357,913,941 B --
//      a number about the writer's peak memory, not about Shapefile;
//   2. `estimate.js` gates on `outputBytes.max`, not `.estimate`, and the
//      row model was 8.3x wide (340,512 against 41,162) because only 6 of
//      8 row groups survived pruning and row counts within a group are
//      modelled, not known.
//
// 599,776,000 > 357,913,941, so the run was refused -- while the likely
// output, 72,502,525 B, is a fifth of the ceiling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveCeiling, MEMORY_BUDGET_DEFAULT } from '@cngeo/extract-core';
import { estimateShapefileBytes } from '../src/shapefile-writer.js';
import { shapefileFormatDescriptor, SPOOL_CAPABILITIES, MEMORY_CAPABILITIES } from '../src/index.js';

// The reported run, reconstructed. Both reported byte figures come from
// ONE linear per-row model: 599,776,000 / 340,512 === 1761.3946 B/row,
// and 41,162 * 1761.3946 === 72,502,524.8, which is the 72,502,525 the UI
// showed. So `max` is 8.27x `estimate` for exactly one reason: `rows.max`
// is 8.27x `rows.estimate`.
const REPORTED_ROWS = { min: 0, max: 340_512, estimate: 41_162, exact: false };
const REPORTED_PER_ROW = 599_776_000 / 340_512;
// A schema and geometry size that reproduce that per-row figure, which
// `estimateShapefileBytes` models as schema.length * 40 + 90 +
// avgGeometryBytes + 60. The real run's column count is unknown; any
// split of the 1611.4 non-fixed bytes gives the same two totals.
const REPORTED_SCHEMA = Array.from({ length: 9 }, (_, i) => ({ name: `c${i}`, type: 'string' }));
const REPORTED_CTX = { avgGeometryBytes: REPORTED_PER_ROW - (9 * 40 + 90) - 60 };

test('diagnosis: the reported estimate is reproduced exactly by estimateShapefileBytes', () => {
  const bytes = estimateShapefileBytes(REPORTED_SCHEMA, REPORTED_ROWS, REPORTED_CTX);
  assert.equal(Math.round(bytes.max), 599_776_000);
  assert.equal(Math.round(bytes.estimate), 72_502_525);
  // 8.3x wide, but under the `estimate-wide` warning's 10x threshold, so
  // the user got no hint that `max` was a model rather than a measurement.
  assert.ok(bytes.max / bytes.estimate < 10);
});

test('diagnosis: a buffering Shapefile refused that run on every sink the demo could use', () => {
  const buffering = { streaming: false, capabilities: MEMORY_CAPABILITIES };
  const bytes = estimateShapefileBytes(REPORTED_SCHEMA, REPORTED_ROWS, REPORTED_CTX);

  // What the format used to declare: no memoryFactor on a `streaming:
  // false` plugin, i.e. `memoryFactorOf` -> 3.
  const old = effectiveCeiling({ format: { streaming: false, capabilities: {} }, sink: { kind: 'memory' } });
  assert.equal(old.outputBytes, Math.floor(MEMORY_BUDGET_DEFAULT / 3)); // 357,913,941
  assert.ok(bytes.max > old.outputBytes, 'the reported max breached the old ceiling');
  assert.ok(bytes.estimate < old.outputBytes, 'the reported estimate did not');

  // And it was not the sink's fault: a blob sink is lower still, and a
  // filesystem sink made no difference at all, because the derivation is
  // about the format's own buffers.
  assert.equal(effectiveCeiling({ format: buffering, sink: { kind: 'filesystem' } }).outputBytes, effectiveCeiling({ format: buffering, sink: { kind: 'memory' } }).outputBytes);
});

test('fix: the spool path streams, so the reported run is bounded by Shapefile, not by memory', () => {
  const format = { streaming: true, capabilities: SPOOL_CAPABILITIES };
  const bytes = estimateShapefileBytes(REPORTED_SCHEMA, REPORTED_ROWS, REPORTED_CTX);

  for (const kind of ['memory', 'filesystem', 'stream']) {
    const ceiling = effectiveCeiling({ format, sink: { kind } });
    // 2 GiB: the .shp/.dbf format limit, declared by the format itself --
    // an honest ceiling about Shapefile rather than about a writer's heap.
    assert.equal(ceiling.outputBytes, 2 * 1024 ** 3);
    assert.ok(bytes.max < ceiling.outputBytes, `${kind}: the reported max now fits`);
  }

  // A blob sink still caps at 256 MiB, and must: `blobSink` really does
  // refuse above that at write time. The reported max is over it; the
  // reported estimate is not.
  assert.equal(effectiveCeiling({ format, sink: { kind: 'blob' } }).outputBytes, 256 * 1024 ** 2);
});

test('fix: the memory fallback is ~1x the output, not 3x', () => {
  const ceiling = effectiveCeiling({ format: { streaming: false, capabilities: MEMORY_CAPABILITIES }, sink: { kind: 'memory' } });
  const bytes = estimateShapefileBytes(REPORTED_SCHEMA, REPORTED_ROWS, REPORTED_CTX);
  assert.ok(ceiling.outputBytes > bytes.max, 'even the no-spool fallback takes the reported run');
  assert.ok(MEMORY_CAPABILITIES.memoryFactor < 1.5);
});

test('the lazy descriptor is conservative until probed', () => {
  // Same rule as @cngeo/format-gpkg: `estimate()` reads capabilities off
  // whichever object it has, and an unprobed descriptor must never
  // over-promise.
  assert.equal(shapefileFormatDescriptor.path, 'unprobed');
  assert.equal(shapefileFormatDescriptor.streaming, false);
  assert.equal(shapefileFormatDescriptor.capabilities.memoryFactor, MEMORY_CAPABILITIES.memoryFactor);
});
