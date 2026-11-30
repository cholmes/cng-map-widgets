// The two CDN loader seams in this package reset their cache on a failed
// dynamic import() and used to rethrow the raw error, so a caller following
// the documented `isCngError(err)` pattern could not tell what had failed.
// Node has no network imports, so the real import() fails here with no
// network at all -- which is exactly the shape the browser sees offline.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isCngError } from '@cngeo/spec';
import { loadPmtiles, clearPmtilesModules, PMTILES_CDN } from '../src/pmtiles-loader.js';
import { loadLayerControl, clearLayerControlModules, LAYER_CONTROL_CDN } from '../src/layer-control-loader.js';

afterEach(() => {
  clearPmtilesModules();
  clearLayerControlModules();
});

for (const [name, load, url] of [
  ['pmtiles', loadPmtiles, PMTILES_CDN],
  ['the layer panel', loadLayerControl, LAYER_CONTROL_CDN.js],
]) {
  test(`a failed import of ${name} rejects with a coded, retryable NETWORK error`, async () => {
    await assert.rejects(load(), (err) => {
      assert.ok(isCngError(err), `${err?.name}: not a CngError`);
      assert.equal(err.code, 'NETWORK');
      assert.equal(err.retryable, true);
      assert.ok(err.message.includes(url), err.message);
      assert.ok(err.cause, 'the original error is kept as `cause`');
      return true;
    });
    // Not remembered: the next call tries again (and fails the same way).
    await assert.rejects(load(), (err) => err.code === 'NETWORK');
  });
}
