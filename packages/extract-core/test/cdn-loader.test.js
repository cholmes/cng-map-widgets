// The CDN loader: what happens when the network is having a bad second.
//
// `loadHyparquet` kept its Promise.all forever, failure included, so a single
// CDN hiccup at the moment of the first `estimate()`/`download()` made every
// later call reject with that same stale rejection until the page was
// reloaded. A dynamic `import()` of an absolute URL cannot run under plain
// Node ESM, so the loader takes an `importer` seam (as `@cngeo/stac`'s
// MiniSearch loader does) and these tests drive the CDN path through it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CDN, loadHyparquet, loadHyparquetWriter, setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

test('a failed load is not remembered: the next call tries again', async () => {
  const urls = [];
  const failing = (url) => {
    urls.push(url);
    return Promise.reject(new Error('network down'));
  };
  await assert.rejects(loadHyparquet({ importer: failing }), (err) => {
    assert.equal(err.code, 'NETWORK');
    assert.equal(err.retryable, true, 'a CDN hiccup is worth retrying');
    assert.equal(err.cause.message, 'network down', 'the original failure is kept as the cause');
    assert.deepEqual(err.context.urls, [CDN.hyparquet, CDN.hyparquetCompressors]);
    return true;
  });
  assert.ok(urls.includes(CDN.hyparquet));

  const working = async (url) => (url === CDN.hyparquet ? { parquetMetadataAsync: () => {} } : { compressors: { snappy: () => {} } });
  const loaded = await loadHyparquet({ importer: working });
  assert.equal(typeof loaded.hyparquet.parquetMetadataAsync, 'function');
  assert.equal(typeof loaded.compressors.snappy, 'function');

  // ...and a successful load IS remembered: no second import.
  let calls = 0;
  await loadHyparquet({
    importer: (url) => {
      calls += 1;
      return working(url);
    },
  });
  assert.equal(calls, 0);
});

test('a failed writer load is not remembered either', async () => {
  await assert.rejects(loadHyparquetWriter({ importer: () => Promise.reject(new Error('nope')) }), (err) => {
    assert.equal(err.code, 'NETWORK');
    assert.deepEqual(err.context.urls, [CDN.hyparquetWriter]);
    return true;
  });
  const writer = await loadHyparquetWriter({ importer: async () => ({ ParquetWriter: class {} }) });
  assert.equal(typeof writer.ParquetWriter, 'function');
});

test('setHyparquetModules still short-circuits the loader entirely', async () => {
  const hyparquet = { marker: 'injected' };
  const compressors = { snappy: () => {} };
  const writer = { ParquetWriter: class {} };
  setHyparquetModules({ hyparquet, compressors, writer });
  try {
    const never = () => {
      throw new Error('the importer must not be called when modules are injected');
    };
    assert.equal((await loadHyparquet({ importer: never })).hyparquet, hyparquet);
    assert.equal((await loadHyparquet({ importer: never })).compressors, compressors);
    assert.equal(await loadHyparquetWriter({ importer: never }), writer);
  } finally {
    clearHyparquetModules();
  }
});
