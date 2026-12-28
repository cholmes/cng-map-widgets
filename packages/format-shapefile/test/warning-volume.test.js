// A warning is per FIELD, not per row.
//
// `dbfRecord` raises a warning for every value it could not store as
// declared, and the format plugin collects them for `close()` to return,
// where `extract-core`'s `download()` re-emits each one as a 'warning'
// event. On a column that always needs one -- a `timestamp` with a
// time-of-day, a numeric column wider than its field, a non-ASCII name
// column -- that is one warning object PER ROW.
//
// Measured before the fix, on a plain array: 5,000 rows x 2 such columns
// gave 5,000 warnings and 875 KB of JSON. The streaming rewrite's whole
// claim is that peak memory does not grow with the download, and this grew
// with it -- the memory harness just never exercised a schema that
// triggers one (its columns are an int, an ASCII label and a float).
//
// So the collector folds by code + field and counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWarningCollector, dbfFields, dbfRecord } from '../src/dbf.js';
import { createShapefileFormat } from '../src/shapefile-writer.js';

test('a collector folds repeats by code and field, and counts them', () => {
  const warnings = createWarningCollector();
  const { fields } = dbfFields([
    { name: 'when', schemaType: 'timestamp' },
    { name: 'big', schemaType: 'int64' },
  ]);
  for (let i = 0; i < 5_000; i++) dbfRecord(fields, [new Date('2020-01-01T12:34:56Z'), 10n ** 30n], warnings);

  const list = warnings.list();
  assert.equal(list.length, 2, JSON.stringify(list.map((w) => [w.code, w.context?.field])));
  const byCode = Object.fromEntries(list.map((w) => [w.code, w]));
  assert.equal(byCode['shapefile-date-truncated'].context.occurrences, 5_000);
  assert.equal(byCode['shapefile-numeric-overflow'].context.occurrences, 5_000);
  // The message says how many, so a UI is not reporting one value when
  // it means every one.
  assert.match(byCode['shapefile-numeric-overflow'].message, /5,?000 values/);
  // And it stays flat: ten times the rows, the same two warnings.
  for (let i = 0; i < 45_000; i++) dbfRecord(fields, [new Date('2020-01-01T12:34:56Z'), 10n ** 30n], warnings);
  assert.equal(warnings.list().length, 2);
  assert.equal(warnings.list()[0].context.occurrences, 50_000);
});

test('one occurrence is reported exactly as it always was', () => {
  const warnings = createWarningCollector();
  const { fields } = dbfFields([{ name: 'big', schemaType: 'int64' }]);
  dbfRecord(fields, [10n ** 30n], warnings);
  const [only] = warnings.list();
  assert.equal(only.code, 'shapefile-numeric-overflow');
  assert.equal(only.context.occurrences, 1);
  assert.doesNotMatch(only.message, /values/);
});

test('the same code on two different fields stays two warnings', () => {
  const warnings = createWarningCollector();
  const { fields } = dbfFields([
    { name: 'a', schemaType: 'int64' },
    { name: 'b', schemaType: 'int64' },
  ]);
  dbfRecord(fields, [10n ** 30n, 10n ** 30n], warnings);
  assert.equal(warnings.list().length, 2);
});

test('a plain array still works, for a caller that wants every occurrence', () => {
  const array = [];
  const { fields } = dbfFields([{ name: 'big', schemaType: 'int64' }]);
  dbfRecord(fields, [10n ** 30n], array);
  dbfRecord(fields, [10n ** 30n], array);
  assert.equal(array.length, 2);
});

test("a download's warnings are bounded by the schema, not by the row count", async () => {
  const wkbPoint = (x, y) => {
    const buf = new Uint8Array(21);
    const v = new DataView(buf.buffer);
    buf[0] = 1;
    v.setUint32(1, 1, true);
    v.setFloat64(5, x, true);
    v.setFloat64(13, y, true);
    return buf;
  };
  const rows = 20_000;
  const format = createShapefileFormat({ backend: 'memory' });
  const writer = await format.open({
    writer: { write() {}, close: async () => {} },
    schema: [
      { name: 'name', type: 'string' },
      { name: 'when', type: 'timestamp' },
      { name: 'geometry', type: 'geometry' },
    ],
    geometryColumn: 'geometry',
    crs: 'EPSG:4326',
    options: {},
    attribution: [],
  });
  await writer.writeBatch({
    rows,
    // Both columns need a warning on every single row.
    columns: {
      name: Array.from({ length: rows }, () => '漢'.repeat(40)),
      when: Array.from({ length: rows }, () => new Date('2020-01-01T12:34:56Z')),
    },
    geometry: Array.from({ length: rows }, (_, i) => wkbPoint(i / 1000, 0)),
  });
  const result = await writer.close();

  assert.equal(result.rows, rows);
  assert.ok(result.warnings.length <= 4, `${result.warnings.length} warnings for ${rows} rows`);
  const truncated = result.warnings.find((w) => w.code === 'shapefile-value-truncated');
  assert.equal(truncated.context.occurrences, rows);
  // And the whole result still serializes -- a BigInt or an unbounded list
  // in here is what used to make that fail.
  assert.ok(JSON.stringify(result).length < 4_000);
});
