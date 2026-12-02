// The CDN loader: a failed load must not be remembered.
//
// `loadHyparquet` kept its Promise.all forever, failure included, so one CDN
// hiccup at the moment of the first `Geocoder.load()` made every later load
// reject with that same stale rejection until the page was reloaded. A
// dynamic `import()` of an absolute URL cannot run under plain Node ESM, so
// the loader takes an `importer` seam and this test drives the CDN path
// through it. (`@cngeo/extract-core` carries the same loader and the same
// test.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CDN, loadHyparquet, setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

test('a failed load is not remembered: the next call tries again', async () => {
  await assert.rejects(loadHyparquet({ importer: () => Promise.reject(new Error('network down')) }), (err) => {
    assert.equal(err.code, 'NETWORK');
    assert.equal(err.retryable, true);
    assert.equal(err.cause.message, 'network down');
    assert.deepEqual(err.context.urls, [CDN.hyparquet, CDN.hyparquetCompressors]);
    return true;
  });
  const working = async (url) => (url === CDN.hyparquet ? { parquetMetadataAsync: () => {} } : { compressors: { snappy: () => {} } });
  const loaded = await loadHyparquet({ importer: working });
  assert.equal(typeof loaded.hyparquet.parquetMetadataAsync, 'function');
  assert.equal(typeof loaded.compressors.snappy, 'function');

  // A successful load is remembered: no second import.
  let calls = 0;
  await loadHyparquet({
    importer: (url) => {
      calls += 1;
      return working(url);
    },
  });
  assert.equal(calls, 0);
});

test('setHyparquetModules still short-circuits the loader entirely', async () => {
  const modules = { hyparquet: { marker: 'injected' }, compressors: {} };
  setHyparquetModules(modules);
  try {
    assert.equal(
      await loadHyparquet({
        importer: () => {
          throw new Error('the importer must not be called when modules are injected');
        },
      }),
      modules,
    );
  } finally {
    clearHyparquetModules();
  }
});
