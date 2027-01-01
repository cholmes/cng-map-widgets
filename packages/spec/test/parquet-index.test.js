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
  jsonableStat,
} from '../src/index.js';

test('spec exports the pqidx reader', () => {
  assert.equal(INDEX_SPEC, 'cng-pqidx/1.0');
  assert.equal(typeof parseParquetIndex, 'function');
  assert.equal(typeof metadataFromIndex, 'function');
  assert.equal(typeof indexCovers, 'function');
  assert.equal(typeof indexFromMetadata, 'function');
  assert.equal(typeof ParquetIndexError, 'function');
  assert.equal(typeof jsonableStat, 'function');
  assert.ok(new ParquetIndexError('x', 'invalid') instanceof Error);
});

// --- Task 12: computed_statistics (pqidx 1.1, additive) -------------------
//
// This is the reader's real home (task 7 moved parquet-index.js here), so
// new coverage of a reader-side feature belongs here rather than in
// extract-core's test (which keeps its own 31 tests against the
// re-export shim, untouched by this task). The generator side --
// `tools/make-parquet-index.mjs`'s `--computed-stats`/`--computed-bbox`,
// and `--check` re-reading the real data to catch a doctored value -- is
// covered in `packages/extract-core/test/make-parquet-index-cli.test.js`,
// which already drives that CLI as a real child process.

/** A minimal, valid cng-pqidx/1.0 document: 2 row groups, 2 top-level columns. */
function validDoc(overrides = {}) {
  const doc = {
    spec: INDEX_SPEC,
    file: { href: 'items.parquet', byte_length: 1000 },
    num_rows: 20,
    coverage: { columns: ['id', 'n'], complete: true, file_columns: ['id', 'n'], statistics: ['n'] },
    schema: [
      { name: 'schema', num_children: 2 },
      { type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL', name: 'id', converted_type: 'UTF8' },
      { type: 'INT32', repetition_type: 'OPTIONAL', name: 'n' },
    ],
    row_groups: { num_rows: [10, 10] },
    columns: [
      { path: 'id', type: 'BYTE_ARRAY', codec: 'SNAPPY', encodings: ['PLAIN_DICTIONARY', 'PLAIN'], offset: [4, 500], length: [100, 100], num_values: 10, dict: [1, 1] },
      { path: 'n', type: 'INT32', codec: 'SNAPPY', encodings: ['PLAIN'], offset: [200, 700], length: [40, 40], num_values: [10, 10], uncompressed: [80, 80], min: [0, 10], max: [9, 19], null_count: [0, 0] },
    ],
  };
  return { ...doc, ...overrides };
}

test('parseParquetIndex: a 1.0 fixture with no computed_statistics key leaves index.computedStatistics undefined', () => {
  const index = parseParquetIndex(validDoc());
  assert.equal(index.computedStatistics, undefined);
});

test('parseParquetIndex: round-trips a well-formed computed_statistics block onto index.computedStatistics (camelCase)', () => {
  const doc = validDoc({
    computed_statistics: {
      population: { min: [0, 1200], max: [50000, 9000000] },
      level: { min: [0, 2], max: [1, 3] },
    },
  });
  const index = parseParquetIndex(doc);
  assert.deepEqual(index.computedStatistics, {
    population: { min: [0, 1200], max: [50000, 9000000] },
    level: { min: [0, 2], max: [1, 3] },
  });
  // And via a raw JSON string, the other accepted input shape.
  const same = parseParquetIndex(JSON.stringify(doc));
  assert.deepEqual(same.computedStatistics.population.max, [50000, 9000000]);
});

test('parseParquetIndex: a null entry in computed_statistics means "unknown for this group", carried through as null', () => {
  const doc = validDoc({ computed_statistics: { population: { min: [0, null], max: [null, 9000000] } } });
  const index = parseParquetIndex(doc);
  assert.deepEqual(index.computedStatistics.population, { min: [0, null], max: [null, 9000000] });
});

test('parseParquetIndex: a BigInt value in computed_statistics is coerced to a Number (pitfall 5)', () => {
  // Passed as an object, not a JSON string -- JSON has no BigInt literal,
  // so this is the "a caller handed us an already-parsed value with a raw
  // hyparquet BigInt still in it" shape, not a round trip through
  // JSON.stringify (which would throw on the BigInt itself).
  const doc = validDoc({ computed_statistics: { population: { min: [0n, 1200], max: [50000n, 9000000n] } } });
  const index = parseParquetIndex(doc);
  assert.deepEqual(index.computedStatistics.population, { min: [0, 1200], max: [50000, 9000000] });
  assert.equal(typeof index.computedStatistics.population.min[0], 'number');
  assert.equal(typeof index.computedStatistics.population.max[0], 'number');
});

test('parseParquetIndex: rejects a computed_statistics array of the wrong length', () => {
  const doc = validDoc({ computed_statistics: { population: { min: [0], max: [50000, 9000000] } } });
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && err.reason === 'invalid' && /computed_statistics/.test(err.message));
});

test('parseParquetIndex: rejects a non-finite computed_statistics value', () => {
  const nan = validDoc({ computed_statistics: { population: { min: [0, NaN], max: [50000, 9000000] } } });
  assert.throws(() => parseParquetIndex(nan), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');

  const str = validDoc({ computed_statistics: { population: { min: [0, 'not a number'], max: [50000, 9000000] } } });
  assert.throws(() => parseParquetIndex(str), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');
});

test('parseParquetIndex: rejects computed_statistics that is not an object, or an entry that is not one', () => {
  assert.throws(() => parseParquetIndex(validDoc({ computed_statistics: [] })), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');
  assert.throws(
    () => parseParquetIndex(validDoc({ computed_statistics: { population: [1, 2] } })),
    (err) => err instanceof ParquetIndexError && err.reason === 'invalid',
  );
});

test('parseParquetIndex: accepts geometry.derived as a string (e.g. "data"), and rejects a non-string value', () => {
  const doc = validDoc({
    coverage: { columns: ['id', 'n'], complete: true, file_columns: ['id', 'n'], statistics: ['n'], geometry_statistics: ['id'] },
    geometry: { column: 'id', bbox: [null, null], derived: 'data' },
  });
  const index = parseParquetIndex(doc);
  assert.equal(index.geometry.derived, 'data');

  const bad = validDoc({
    coverage: { columns: ['id', 'n'], complete: true, file_columns: ['id', 'n'], statistics: ['n'], geometry_statistics: ['id'] },
    geometry: { column: 'id', bbox: [null, null], derived: 42 },
  });
  assert.throws(() => parseParquetIndex(bad), (err) => err instanceof ParquetIndexError && err.reason === 'invalid' && /derived/.test(err.message));
});
