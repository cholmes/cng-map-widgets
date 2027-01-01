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
  INDEX_SPEC_1_1,
  specVersionFor,
  widenedBound,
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
  assert.equal(INDEX_SPEC_1_1, 'cng-pqidx/1.1');
  assert.equal(typeof specVersionFor, 'function');
  assert.equal(typeof widenedBound, 'function');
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

// Finding 4: an unusable `computed_statistics` block is DROPPED, not a
// reason to refuse the whole document. §6.8 rule 1 promises a 1.0 client can
// read any 1.1 document by ignoring what it adds, and §6.9 relies on it --
// throwing here sent `parquet-io.js` back to the full footer
// (`index-unusable`, `reason: 'invalid'`) over a key a 1.0 client would have
// ignored outright. Same treatment `geometry.derived` already got.

const unusableBlocks = {
  'an array of the wrong length': { population: { min: [0], max: [50000, 9000000] } },
  'a NaN entry': { population: { min: [0, NaN], max: [50000, 9000000] } },
  'a non-numeric entry': { population: { min: [0, 'not a number'], max: [50000, 9000000] } },
  'a {b64} raw-bytes entry': { population: { min: [0, { b64: 'AAEC' }], max: [50000, 9000000] } },
  'an entry that is not an object': { population: [1, 2] },
  'neither min nor max': { population: { nulls: [0, 0] } },
};

for (const [what, block] of Object.entries(unusableBlocks)) {
  test(`parseParquetIndex: drops a computed_statistics block with ${what}, and still parses the document`, () => {
    const index = parseParquetIndex(validDoc({ computed_statistics: block }));
    assert.equal(index.computedStatistics, undefined, 'the unusable block is dropped');
    assert.equal(index.spec, INDEX_SPEC, 'the rest of the document parsed normally');
    assert.deepEqual(index.coverage.columns, ['id', 'n']);
    assert.equal(index.columns.length, 2);
  });
}

test('parseParquetIndex: drops a computed_statistics that is not an object at all, and still parses the document', () => {
  const index = parseParquetIndex(validDoc({ computed_statistics: [] }));
  assert.equal(index.computedStatistics, undefined);
  assert.equal(index.num_rows, 20);
});

// Finding 5: §6.9's own example carries `"level": { "min": [0, 2, 1] }` with
// no `max` at all, and the reader used to refuse it -- the spec and its
// reference reader disagreed on the spec's own worked example.
test("parseParquetIndex: accepts a one-sided computed_statistics block (the spec's own §6.9 example), reading the absent side as all-null", () => {
  const index = parseParquetIndex(
    validDoc({
      computed_statistics: {
        population: { min: [0, 1200], max: [50000, 9000000] },
        level: { min: [0, 2] },
      },
    }),
  );
  assert.deepEqual(index.computedStatistics.level, { min: [0, 2], max: [null, null] });
  assert.deepEqual(index.computedStatistics.population, { min: [0, 1200], max: [50000, 9000000] });

  const maxOnly = parseParquetIndex(validDoc({ computed_statistics: { level: { max: [1, 3] } } }));
  assert.deepEqual(maxOnly.computedStatistics.level, { min: [null, null], max: [1, 3] });
});

// Finding 7: `parseParquetIndex` mutated the caller's own object
// (`d.computedStatistics = …; return d`), so parse-then-reserialize
// published a duplicate camelCase block beside the snake_case one.
test('parseParquetIndex: does not mutate its input, and its result reserializes without a camelCase duplicate', () => {
  const doc = validDoc({ computed_statistics: { population: { min: [0, 1200], max: [50000, 9000000] } } });
  const index = parseParquetIndex(doc);
  assert.equal('computedStatistics' in doc, false, 'the caller\'s own object is untouched');
  assert.ok(index.computedStatistics, 'the parsed copy carries it');

  const reserialized = JSON.parse(JSON.stringify({ ...index, computedStatistics: undefined }));
  assert.equal('computedStatistics' in reserialized, false);
  assert.ok(reserialized.computed_statistics, 'the wire form is the snake_case one, unchanged');
});

// Finding 2: `Number(bigint)` past 2^53 rounds, and rounding the wrong way
// moves a bound INWARD -- a min rounded up prunes away the group holding the
// true match. `widenedBound` compares in BigInt space and nudges one ULP
// outward where Number() rounded the wrong way.
test('widenedBound: a bigint past the safe-integer range never produces a bound that excludes the true value', () => {
  // 2^53 + 1 rounds DOWN to 2^53. Sound as a min (underestimates); as a max
  // it would exclude the true value, so it steps up.
  const plus1 = 9007199254740993n; // 2^53 + 1
  assert.equal(widenedBound(plus1, 'min'), 9007199254740992);
  assert.ok(BigInt(widenedBound(plus1, 'min')) <= plus1);
  assert.equal(widenedBound(plus1, 'max'), 9007199254740994);
  assert.ok(BigInt(widenedBound(plus1, 'max')) >= plus1);

  // 2^53 + 3 rounds UP to 2^53 + 4 (ties-to-even). Mirror image.
  const plus3 = 9007199254740995n;
  assert.equal(widenedBound(plus3, 'max'), 9007199254740996);
  assert.ok(BigInt(widenedBound(plus3, 'max')) >= plus3);
  assert.equal(widenedBound(plus3, 'min'), 9007199254740994);
  assert.ok(BigInt(widenedBound(plus3, 'min')) <= plus3);

  // Negative, both directions.
  const neg = -9007199254740993n; // -(2^53 + 1), rounds toward zero to -2^53
  assert.ok(BigInt(widenedBound(neg, 'min')) <= neg);
  assert.ok(BigInt(widenedBound(neg, 'max')) >= neg);
  assert.equal(widenedBound(neg, 'min'), -9007199254740994);

  // Inside the safe range: exact, untouched.
  assert.equal(widenedBound(1200n, 'min'), 1200);
  assert.equal(widenedBound(1200n, 'max'), 1200);

  // Finding 8: ±Infinity cannot be carried by JSON, and a tightened bound
  // would be unsound -- `null` (no claim) is the answer.
  assert.equal(widenedBound(Infinity, 'max'), null);
  assert.equal(widenedBound(-Infinity, 'min'), null);
  assert.equal(widenedBound(NaN, 'min'), null);
  assert.equal(widenedBound(null, 'min'), null);
});

test('parseParquetIndex: a bigint past 2^53 in computed_statistics is widened outward, not merely coerced', () => {
  const doc = validDoc({ computed_statistics: { big: { min: [9007199254740995n, null], max: [9007199254740993n, null] } } });
  const index = parseParquetIndex(doc);
  assert.equal(index.computedStatistics.big.min[0], 9007199254740994); // <= the true 2^53+3
  assert.equal(index.computedStatistics.big.max[0], 9007199254740994); // >= the true 2^53+1
});

test('parseParquetIndex: stamps nothing on spec, but specVersionFor names the minor a 1.1 feature needs', () => {
  assert.equal(specVersionFor(validDoc()), INDEX_SPEC);
  assert.equal(specVersionFor(validDoc({ computed_statistics: { n: { min: [0, 0], max: [1, 1] } } })), INDEX_SPEC_1_1);
  assert.equal(specVersionFor({ geometry: { column: 'bbox', derived: 'data' } }), INDEX_SPEC_1_1);
  assert.equal(specVersionFor({ geometry: { column: 'geom' } }), INDEX_SPEC);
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
