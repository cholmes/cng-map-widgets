// parquet-index.js: the cng-pqidx/1.0 reader/writer module, tested in
// isolation (no network, no hyparquet, no fixtures) per design doc §16
// step 1 / §9.4. The round-trip-against-real-hyparquet-metadata test lives
// in parquet-index-roundtrip.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INDEX_SPEC, ParquetIndexError, parseParquetIndex, metadataFromIndex, indexCovers, indexFromMetadata } from '../src/parquet-index.js';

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

test('parseParquetIndex accepts a well-formed document, as an object or as a JSON string', () => {
  const index = parseParquetIndex(validDoc());
  assert.equal(index.spec, INDEX_SPEC);
  const same = parseParquetIndex(JSON.stringify(validDoc()));
  assert.equal(same.num_rows, 20);
});

test('parseParquetIndex rejects unparseable JSON', () => {
  assert.throws(() => parseParquetIndex('{not json'), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');
});

test('parseParquetIndex rejects a non-object document', () => {
  assert.throws(() => parseParquetIndex('42'), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');
  assert.throws(() => parseParquetIndex([1, 2, 3]), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');
});

test('parseParquetIndex rejects a document whose spec major is not 1', () => {
  assert.throws(
    () => parseParquetIndex(validDoc({ spec: 'cng-pqidx/2.0' })),
    (err) => err instanceof ParquetIndexError && err.reason === 'spec',
  );
  assert.throws(
    () => parseParquetIndex(validDoc({ spec: undefined })),
    (err) => err instanceof ParquetIndexError && err.reason === 'spec',
  );
  assert.throws(
    () => parseParquetIndex(validDoc({ spec: 'cng-pqidx/0.9' })),
    (err) => err instanceof ParquetIndexError && err.reason === 'spec',
  );
  assert.throws(
    () => parseParquetIndex(validDoc({ spec: 'not-even-the-right-shape' })),
    (err) => err instanceof ParquetIndexError && err.reason === 'spec',
  );
});

// Reviewer finding 9: spec §6.8 rule 1 says a 1.0 client MUST be able to
// read any 1.x document by ignoring unknown keys; only a MAJOR bump means
// refuse. `parseParquetIndex` used to accept the one literal string
// 'cng-pqidx/1.0' and nothing else.
test('parseParquetIndex accepts any cng-pqidx/1.x minor, ignoring unknown keys', () => {
  const doc = validDoc({ spec: 'cng-pqidx/1.1', 'an-unknown-1.1-key': { future: true } });
  const index = parseParquetIndex(doc);
  assert.equal(index.spec, 'cng-pqidx/1.1');
  assert.equal(index.num_rows, 20);
});

test('parseParquetIndex rejects a parallel array of the wrong length', () => {
  const doc = validDoc();
  doc.columns[1].offset = [200]; // 1 entry, but row_groups.num_rows.length is 2
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && err.reason === 'invalid' && /offset/.test(err.message));
});

// Reviewer finding 12: every byte offset/length/count in the document must
// be a non-negative safe integer -- a negative offset, a float, NaN, or a
// number past Number.MAX_SAFE_INTEGER (which `BigInt(...)` in
// metadataFromIndex would accept just fine, silently producing a plan that
// reads garbage) must all be refused here instead.
test('parseParquetIndex rejects a negative, fractional, or unsafe-integer offset/length/num_values/uncompressed', () => {
  const bad = (mutate) => {
    const doc = validDoc();
    mutate(doc);
    assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && err.reason === 'invalid', JSON.stringify(doc.columns));
  };
  bad((d) => { d.columns[0].offset[0] = -4; });
  bad((d) => { d.columns[0].length[0] = 100.5; });
  bad((d) => { d.columns[1].num_values = [10, Number.MAX_SAFE_INTEGER + 2]; });
  bad((d) => { d.columns[1].uncompressed[0] = Number.NaN; });
  bad((d) => { d.row_groups.num_rows[0] = -1; });
});

test('parseParquetIndex accepts a scalar num_values that is itself a valid non-negative integer', () => {
  const doc = validDoc();
  doc.columns[0].num_values = 10; // scalar form, as 'id' already uses
  const index = parseParquetIndex(doc);
  assert.equal(index.columns[0].num_values, 10);
});

test('parseParquetIndex rejects coverage.file_columns missing when complete is false (D4)', () => {
  const doc = validDoc();
  doc.coverage.complete = false;
  delete doc.coverage.file_columns;
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && /file_columns/.test(err.message));
});

test('parseParquetIndex accepts coverage.complete: false WITH file_columns', () => {
  const doc = validDoc();
  doc.coverage.complete = false;
  doc.coverage.file_columns = ['id', 'n', 'extra'];
  const index = parseParquetIndex(doc);
  assert.equal(index.coverage.complete, false);
});

// Reviewer finding 7: `columns[]` MUST be in schema-leaf (depth-first,
// file) order (spec §6.4/§6.6).
test('parseParquetIndex rejects columns[] out of schema-leaf order', () => {
  const doc = validDoc();
  doc.columns = [doc.columns[1], doc.columns[0]]; // 'n' before 'id' -- the schema says id, n
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && err.reason === 'invalid' && /order/i.test(err.message));
});

test('parseParquetIndex rejects columns[] with an extra entry beyond the schema leaves', () => {
  const doc = validDoc();
  doc.columns.push({ path: 'ghost', type: 'INT32', codec: 'SNAPPY', encodings: ['PLAIN'], offset: [0, 0], length: [0, 0], num_values: 0 });
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && err.reason === 'invalid');
});

test('parseParquetIndex accepts columns[] in the correct schema-leaf order (sanity)', () => {
  const index = parseParquetIndex(validDoc());
  assert.deepEqual(index.columns.map((c) => c.path), ['id', 'n']);
});

test('parseParquetIndex rejects a half-covered struct: a leaf with no columns[] entry', () => {
  const doc = validDoc();
  // Turn 'n' into a 2-leaf struct (n.a, n.b) but leave only one columns[] entry.
  doc.schema = [
    { name: 'schema', num_children: 2 },
    { type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL', name: 'id', converted_type: 'UTF8' },
    { name: 'n', repetition_type: 'OPTIONAL', num_children: 2 },
    { type: 'INT32', repetition_type: 'OPTIONAL', name: 'a' },
    { type: 'INT32', repetition_type: 'OPTIONAL', name: 'b' },
  ];
  doc.columns = [
    { path: 'id', type: 'BYTE_ARRAY', codec: 'SNAPPY', encodings: ['PLAIN'], offset: [4, 500], length: [100, 100], num_values: 10 },
    { path: 'n.a', type: 'INT32', codec: 'SNAPPY', encodings: ['PLAIN'], offset: [200, 700], length: [40, 40], num_values: 10 },
    // n.b is missing -- a half-covered struct.
  ];
  assert.throws(
    () => parseParquetIndex(doc),
    (err) => err instanceof ParquetIndexError && /half-covered/.test(err.message),
  );
});

test('parseParquetIndex rejects coverage.columns naming a column schema does not have, and vice versa', () => {
  const extraCovered = validDoc();
  extraCovered.coverage.columns = ['id', 'n', 'ghost'];
  assert.throws(() => parseParquetIndex(extraCovered), (err) => err instanceof ParquetIndexError);

  const extraSchema = validDoc();
  extraSchema.schema.push({ type: 'DOUBLE', repetition_type: 'OPTIONAL', name: 'uncovered' });
  extraSchema.schema[0].num_children = 3;
  assert.throws(() => parseParquetIndex(extraSchema), (err) => err instanceof ParquetIndexError);
});

test('parseParquetIndex requires num_values on every columns[] entry', () => {
  const doc = validDoc();
  delete doc.columns[0].num_values;
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError && /num_values/.test(err.message));
});

test('parseParquetIndex accepts and carries geometry.bbox_split without interpreting it', () => {
  const doc = validDoc();
  doc.geometry = { column: 'n', bbox: [[1, 2, 3, 4], null], bbox_split: [null, [[1, 2, 3, 4], [5, 6, 7, 8]]] };
  const index = parseParquetIndex(doc);
  assert.deepEqual(index.geometry.bbox_split, [null, [[1, 2, 3, 4], [5, 6, 7, 8]]]);
});

test('parseParquetIndex rejects geometry.column naming an uncovered column', () => {
  const doc = validDoc();
  doc.geometry = { column: 'ghost', bbox: [null, null] };
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError);
});

test('parseParquetIndex rejects a geometry.bbox of the wrong length', () => {
  const doc = validDoc();
  doc.geometry = { column: 'n', bbox: [[1, 2, 3, 4]] }; // 1 entry, needs 2
  assert.throws(() => parseParquetIndex(doc), (err) => err instanceof ParquetIndexError);
});

// --- metadataFromIndex ---

test('metadataFromIndex revives BigInt fields (pitfall 5) for row counts, offsets, sizes, num_values', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  assert.equal(typeof metadata.num_rows, 'bigint');
  assert.equal(metadata.num_rows, 20n);
  const rg0 = metadata.row_groups[0];
  assert.equal(typeof rg0.num_rows, 'bigint');
  for (const col of rg0.columns) {
    assert.equal(typeof col.meta_data.num_values, 'bigint');
    assert.equal(typeof col.meta_data.total_compressed_size, 'bigint');
    assert.equal(typeof col.meta_data.data_page_offset, 'bigint');
  }
});

// Reviewer finding 3: `validDoc()`'s `id` column carries no `uncompressed`
// field at all -- an index whose publisher ran `--no-uncompressed`, or
// never asked for it. A missing `uncompressed` must not become a LIE
// (`total_uncompressed_size: 0n`, indistinguishable from "this column is
// zero bytes uncompressed"); it must be absent from the rebuilt metadata,
// exactly as it would be absent from hyparquet's own parse of a footer
// that never recorded one -- there is no such footer in practice, but the
// shape this rebuilds must still agree with "I don't know", which is
// `undefined`, not `0n`.
test('metadataFromIndex omits total_uncompressed_size (not 0n) when the index never carried one for that column', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  const idCol = metadata.row_groups[0].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'id').meta_data;
  const nCol = metadata.row_groups[0].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data;
  assert.equal(idCol.total_uncompressed_size, undefined, '"id" never had an uncompressed figure: omitted, not zeroed');
  assert.equal(typeof nCol.total_uncompressed_size, 'bigint', '"n" declared one: still a real BigInt');
  assert.equal(nCol.total_uncompressed_size, 80n);
});

test('metadataFromIndex: dict[g] === 1 sets dictionary_page_offset to the same start as data_page_offset; 0 (or absent) leaves it unset', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  const idCol = (g) => metadata.row_groups[g].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'id').meta_data;
  const nCol = (g) => metadata.row_groups[g].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data;
  assert.equal(idCol(0).dictionary_page_offset, 4n); // 'id' has dict: [1, 1]
  assert.equal(idCol(0).data_page_offset, 4n);
  assert.equal(nCol(0).dictionary_page_offset, undefined); // 'n' has no dict field at all
  assert.equal(nCol(0).data_page_offset, 200n);
});

test('metadataFromIndex: a scalar num_values applies to every row group; an array is read per-group', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  const idCol = (g) => metadata.row_groups[g].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'id').meta_data;
  // 'id' declares num_values: 10 (a scalar) -- must hold for BOTH row groups.
  assert.equal(idCol(0).num_values, 10n);
  assert.equal(idCol(1).num_values, 10n);
  const nCol = (g) => metadata.row_groups[g].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data;
  // 'n' declares num_values as an explicit array [10, 10].
  assert.equal(nCol(0).num_values, 10n);
  assert.equal(nCol(1).num_values, 10n);
});

test('metadataFromIndex carries min/max/null_count statistics, BigInt null_count included', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  const nCol = (g) => metadata.row_groups[g].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data;
  assert.equal(nCol(0).statistics.min_value, 0);
  assert.equal(nCol(0).statistics.max_value, 9);
  assert.equal(nCol(1).statistics.min_value, 10);
  assert.equal(nCol(1).statistics.max_value, 19);
  assert.equal(nCol(0).statistics.null_count, 0n);
  assert.equal(typeof nCol(0).statistics.null_count, 'bigint');
  // 'id' carries no statistics at all -- no column should pretend to have some.
  const idCol = metadata.row_groups[0].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'id').meta_data;
  assert.equal(idCol.statistics, undefined);
});

test('metadataFromIndex revives a base64-boxed raw-bytes statistic to a Uint8Array', () => {
  const doc = validDoc();
  doc.columns[1].min = [{ b64: Buffer.from([1, 2, 3]).toString('base64') }, null];
  doc.columns[1].max = [null, null];
  delete doc.columns[1].null_count;
  const metadata = metadataFromIndex(parseParquetIndex(doc));
  const stat = metadata.row_groups[0].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data.statistics;
  assert.ok(stat.min_value instanceof Uint8Array);
  assert.deepEqual(Array.from(stat.min_value), [1, 2, 3]);
});

test('metadataFromIndex copies logical_type verbatim (GEOMETRY included), unmodified by schema pass-through', () => {
  const doc = validDoc();
  doc.schema[2] = { type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL', name: 'n', logical_type: { type: 'GEOMETRY', crs: 'OGC:CRS84' } };
  const metadata = metadataFromIndex(parseParquetIndex(doc));
  assert.deepEqual(metadata.schema[2].logical_type, { type: 'GEOMETRY', crs: 'OGC:CRS84' });
});

test('metadataFromIndex attaches geospatial_statistics only to the declared geometry column, from geometry.bbox[g]', () => {
  const doc = validDoc();
  doc.geometry = { column: 'n', bbox: [[1, 2, 3, 4], null] };
  const metadata = metadataFromIndex(parseParquetIndex(doc));
  const nCol0 = metadata.row_groups[0].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data;
  assert.deepEqual(nCol0.geospatial_statistics.bbox, { xmin: 1, ymin: 2, xmax: 3, ymax: 4 });
  const nCol1 = metadata.row_groups[1].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'n').meta_data;
  assert.equal(nCol1.geospatial_statistics, undefined); // bbox[1] is null
  const idCol0 = metadata.row_groups[0].columns.find((c) => c.meta_data.path_in_schema.join('.') === 'id').meta_data;
  assert.equal(idCol0.geospatial_statistics, undefined); // not the geometry column
});

// --- indexCovers ---

test('indexCovers: ok when every requested column is in coverage.columns', () => {
  const index = parseParquetIndex(validDoc());
  assert.deepEqual(indexCovers(index, ['id']), { ok: true });
  assert.deepEqual(indexCovers(index, ['id', 'n']), { ok: true });
});

test('indexCovers: names what is missing, without touching the footer', () => {
  const index = parseParquetIndex(validDoc());
  assert.deepEqual(indexCovers(index, ['id', 'geometry', 'links']), { ok: false, missing: ['geometry', 'links'] });
});

// --- indexFromMetadata misuse (the generator-input half of this module) ---

test('indexFromMetadata rejects a request for a column the footer does not have', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  assert.throws(
    () => indexFromMetadata(metadata, { file: { href: 'x.parquet', byteLength: 1 }, columns: ['id', 'ghost'] }),
    (err) => err instanceof ParquetIndexError && /ghost/.test(err.message),
  );
});

test('indexFromMetadata rejects missing options.file', () => {
  const metadata = metadataFromIndex(parseParquetIndex(validDoc()));
  assert.throws(() => indexFromMetadata(metadata, {}), (err) => err instanceof ParquetIndexError);
});
