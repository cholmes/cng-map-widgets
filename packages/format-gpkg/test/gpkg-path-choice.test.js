// Which of the two writers a page gets, and -- the part that actually
// matters to a user -- whether the ceiling extract-core derives from the
// format's declared capabilities tells the truth about the path that will
// really run.
//
// The hazard this guards: `memoryFactor` is read off whichever object
// extract-core has (the lazy descriptor before `load()`, the resolved
// plugin after), so a descriptor that advertised the OPFS path's
// `memoryFactor: 0` in a browser that then fell back to sql.js would
// promise an unbounded GeoPackage and die at ~353 MiB. The rule is
// therefore one-directional: before the probe, report the FALLBACK
// numbers; after it, report what was chosen.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveCeiling, memoryFactorOf, UNBOUNDED_BYTES, MEMORY_BUDGET_DEFAULT } from '@cngeo/extract-core';
import { gpkgFormatDescriptor, probeGpkgPath } from '../src/index.js';
import { APPROX_BYTES, APPROX_BYTES_OPFS, APPROX_BYTES_UNPROBED } from '../src/cdn.js';
import { OPFS_CAPABILITIES } from '../src/opfs-writer.js';
import { SQLJS_CAPABILITIES } from '../src/gpkg-writer.js';
import { fakeWorkerFactory } from './helpers/fake-opfs-worker.js';
import { setSqlJsModule, clearSqlJsModule } from '../src/cdn.js';
import { initializedSqlJs } from './helpers/sqljs-setup.js';

const filesystemSink = { kind: 'filesystem' };
const blobSink = { kind: 'blob' };

// NOTE on ordering: `probeGpkgPath()` caches, by design (a page probes
// once). Each test below therefore passes `force: true`, and the last one
// leaves the descriptor on the sql.js path -- which is the honest state
// for Node, where there is no OPFS.

test('before any probe the descriptor under-promises: the sql.js ceiling, both payloads’ weight', () => {
  assert.equal(gpkgFormatDescriptor.path, 'unprobed');
  assert.equal(gpkgFormatDescriptor.streaming, false);
  assert.equal(memoryFactorOf(gpkgFormatDescriptor), 2.9);
  // The weight a picker shows spans the two possible payloads, with the
  // bigger (OPFS, the common case in a current browser) as the estimate.
  assert.equal(gpkgFormatDescriptor.approxBytes, APPROX_BYTES_UNPROBED);
  assert.equal(APPROX_BYTES_UNPROBED.min, APPROX_BYTES.min);
  assert.equal(APPROX_BYTES_UNPROBED.max, APPROX_BYTES_OPFS.max);
  assert.ok(APPROX_BYTES_OPFS.estimate > APPROX_BYTES.estimate, 'the OPFS payload is the heavier one');

  const ceiling = effectiveCeiling({ format: gpkgFormatDescriptor, sink: filesystemSink });
  assert.equal(ceiling.outputBytes, Math.floor(MEMORY_BUDGET_DEFAULT / 2.9));
  assert.ok(ceiling.outputBytes < 360 * 1024 ** 2 && ceiling.outputBytes > 345 * 1024 ** 2, `~353 MiB, got ${ceiling.outputBytes}`);
});

test('a successful probe makes the descriptor streaming, and its ceiling the sink’s', async () => {
  const { spawnWorker } = fakeWorkerFactory({ probeOk: true });
  const decided = await probeGpkgPath({ force: true, spawnWorker });

  assert.deepEqual(decided, { path: 'opfs', reason: null });
  assert.equal(gpkgFormatDescriptor.path, 'opfs');
  assert.equal(gpkgFormatDescriptor.streaming, true);
  assert.equal(gpkgFormatDescriptor.capabilities, OPFS_CAPABILITIES);
  assert.equal(memoryFactorOf(gpkgFormatDescriptor), 0);
  assert.equal(gpkgFormatDescriptor.approxBytes, APPROX_BYTES_OPFS);

  // Disk-bound, exactly like `geojson`: unbounded into a filesystem sink...
  assert.equal(effectiveCeiling({ format: gpkgFormatDescriptor, sink: filesystemSink }).outputBytes, UNBOUNDED_BYTES);
  // ...and still the blob sink's own 256 MiB where that is where the bytes
  // must land. Streaming does not conjure room in a Blob.
  const blob = effectiveCeiling({ format: gpkgFormatDescriptor, sink: blobSink });
  assert.equal(blob.outputBytes, blob.blobBytes);
  assert.equal(blob.outputBytes, 256 * 1024 ** 2);
});

test('load() after a successful probe resolves the streaming plugin', async () => {
  const { spawnWorker } = fakeWorkerFactory({ probeOk: true });
  await probeGpkgPath({ force: true, spawnWorker });
  const plugin = await gpkgFormatDescriptor.load();
  assert.equal(plugin.id, 'gpkg');
  assert.equal(plugin.streaming, true);
  assert.equal(plugin.capabilities.memoryFactor, 0);
  // Same `estimateBytes` either way: output size does not depend on how
  // the file was written.
  assert.equal(plugin.estimateBytes, gpkgFormatDescriptor.estimateBytes);
});

test('a refused probe keeps the sql.js numbers and records why', async () => {
  const { spawnWorker } = fakeWorkerFactory({ probeOk: false, probeReason: 'no-sync-access-handle' });
  const decided = await probeGpkgPath({ force: true, spawnWorker });

  assert.deepEqual(decided, { path: 'sqljs', reason: 'no-sync-access-handle' });
  assert.equal(gpkgFormatDescriptor.path, 'sqljs');
  assert.equal(gpkgFormatDescriptor.pathReason, 'no-sync-access-handle');
  assert.equal(gpkgFormatDescriptor.streaming, false);
  assert.equal(gpkgFormatDescriptor.capabilities, SQLJS_CAPABILITIES);
  assert.equal(memoryFactorOf(gpkgFormatDescriptor), 2.9);
  assert.equal(gpkgFormatDescriptor.approxBytes, APPROX_BYTES);
  assert.equal(effectiveCeiling({ format: gpkgFormatDescriptor, sink: filesystemSink }).outputBytes, Math.floor(MEMORY_BUDGET_DEFAULT / 2.9));
});

test('the probe is cached: a second call does not spawn another worker', async () => {
  const first = fakeWorkerFactory({ probeOk: true });
  await probeGpkgPath({ force: true, spawnWorker: first.spawnWorker });
  const second = fakeWorkerFactory({ probeOk: false, probeReason: 'should-not-be-asked' });
  const again = await probeGpkgPath({ spawnWorker: second.spawnWorker });
  assert.equal(again.path, 'opfs');
  assert.equal(second.worker.received.length, 0);
});

test('in Node -- no Worker, no OPFS -- load() falls back to the sql.js writer', async () => {
  const SQL = await initializedSqlJs;
  setSqlJsModule(SQL);
  try {
    const decided = await probeGpkgPath({ force: true });
    assert.deepEqual(decided, { path: 'sqljs', reason: 'no-worker' });
    const plugin = await gpkgFormatDescriptor.load();
    assert.equal(plugin.streaming, false);
    assert.equal(plugin.capabilities.memoryFactor, 2.9);
    // And it really is a working writer, not just a shape.
    const written = [];
    const writer = await plugin.open({
      writer: { write: async (b) => written.push(b), close: async () => {} },
      schema: [{ name: 'id', type: 'string' }],
      geometryColumn: 'geometry',
      crs: 'EPSG:4326',
      options: {},
      attribution: [],
    });
    const result = await writer.close();
    assert.equal(result.rows, 0);
    assert.ok(written[0].byteLength > 0);
  } finally {
    clearSqlJsModule();
  }
});
