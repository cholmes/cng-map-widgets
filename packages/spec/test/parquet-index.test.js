// @cngeo/spec now hosts the cng-pqidx/1.0 reader/writer (moved from
// @cngeo/extract-core, which re-exports it): geocoder-core's only runtime
// dependency is @cngeo/spec, and a later gazetteer sidecar reader needs
// this module without pulling in extract-core. Full behavioral coverage
// stays in packages/extract-core/test/parquet-index.test.js and
// parquet-index-roundtrip.test.js -- this just locks the public surface.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INDEX_SPEC,
  ParquetIndexError,
  parseParquetIndex,
  metadataFromIndex,
  indexCovers,
  indexFromMetadata,
} from '../src/index.js';

test('spec exports the pqidx reader', () => {
  assert.equal(INDEX_SPEC, 'cng-pqidx/1.0');
  assert.equal(typeof parseParquetIndex, 'function');
  assert.equal(typeof metadataFromIndex, 'function');
  assert.equal(typeof indexCovers, 'function');
  assert.equal(typeof indexFromMetadata, 'function');
  assert.equal(typeof ParquetIndexError, 'function');
  assert.ok(new ParquetIndexError('x', 'invalid') instanceof Error);
});
