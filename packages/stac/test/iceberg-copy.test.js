import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcebergJson } from 'icebird/src/json.js';
import { buildArea } from '@cngeo/spec';
import {
  COPY_BYTES,
  SCOPE_ENTIRE,
  SCOPE_SAMPLE,
  SCOPE_SUBSET,
  createCopyDefinition,
  fillWorkingCopy,
  queryCopy,
} from '@cngeo/extract-core';
import { clearIcebirdModules, setIcebirdModules } from '../src/icebird-loader.js';
import { openIcebergTableWith } from '../src/iceberg-table.js';
import { ICEBERG_COPY_SOURCE_ID, icebergCopySource } from '../src/iceberg-copy.js';

// Offline throughout: icebird is injected (the seam a bundled host and Node
// both use) so an `IcebergTable` can be driven over a synthetic table. The
// harness below MIRRORS `iceberg-table.test.js`'s -- same schemas, same
// snapshots, same `dataEntry`/`fakeFooter`/`fakeIcebird`/`tableWith` -- rather
// than importing from it, because importing a test file runs its tests.

const GEOM_FIELD_ID = 5;

/** Two schemas: snapshot 20 writes the first, snapshot 40 the second. */
const SCHEMAS = [
  {
    'schema-id': 0,
    fields: [
      { id: 1, name: 'id', type: 'string' },
      { id: 2, name: 'feature_name', type: 'string' },
      { id: 6, name: 'size_rank', type: 'long' },
      { id: 7, name: 'tags', type: 'map<string, string>' },
      { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' },
    ],
  },
  {
    'schema-id': 1,
    fields: [
      { id: 1, name: 'id', type: 'string' },
      { id: 3, name: 'name', type: 'string' },
      { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry(EPSG:4269)' },
    ],
  },
];

const SNAPSHOTS = [
  { 'snapshot-id': 20, 'timestamp-ms': Date.UTC(2026, 0, 2), 'sequence-number': 2, 'schema-id': 0, summary: { operation: 'append', 'total-records': '100', 'total-data-files': '1' } },
  { 'snapshot-id': 40, 'timestamp-ms': Date.UTC(2026, 0, 4), 'sequence-number': 4, 'schema-id': 1, summary: { operation: 'append', 'total-records': '300', 'total-data-files': '3' } },
];

function metadataDoc(patch = {}) {
  return {
    'format-version': 3,
    location: 'https://h/warehouse/t',
    'current-schema-id': 0,
    'current-snapshot-id': 20,
    schemas: SCHEMAS,
    snapshots: SNAPSHOTS,
    'partition-specs': [{ 'spec-id': 0, fields: [] }],
    ...patch,
  };
}

/** An Iceberg geometry bound: little-endian float64 x, y. */
function bound(x, y) {
  const buffer = new ArrayBuffer(16);
  const view = new DataView(buffer);
  view.setFloat64(0, x, true);
  view.setFloat64(8, y, true);
  return new Uint8Array(buffer);
}

/** One data-file manifest entry, with the geometry bounds a v3 writer publishes. */
function dataEntry(path, rows, bbox, bytes = 1000) {
  return {
    data_file: {
      content: 0,
      file_path: path,
      record_count: BigInt(rows),
      file_size_in_bytes: BigInt(bytes),
      lower_bounds: bbox ? [{ key: GEOM_FIELD_ID, value: bound(bbox[0], bbox[1]) }] : [],
      upper_bounds: bbox ? [{ key: GEOM_FIELD_ID, value: bound(bbox[2], bbox[3]) }] : [],
    },
  };
}

/** A resolver that serves zero-filled bytes and records every read. */
function fakeResolver() {
  const reads = [];
  return {
    reads,
    reader(path, byteLength) {
      return Promise.resolve({
        byteLength: byteLength ?? 1024,
        slice(start, end) {
          const stop = end ?? byteLength ?? 1024;
          reads.push({ path, start, end: stop });
          return Promise.resolve(new ArrayBuffer(Math.max(0, stop - start)));
        },
      });
    },
  };
}

const point = (x, y) => ({ type: 'Point', coordinates: [x, y] });

/** A parquet footer with `count` row groups of `rowsPer` rows. */
function fakeFooter({ rowsPer = 100, boxes = null, count = 2, column = 'geometry' } = {}) {
  const groups = boxes ? boxes.length : count;
  return {
    row_groups: Array.from({ length: groups }, (_, i) => ({
      num_rows: rowsPer,
      columns: [
        { meta_data: { path_in_schema: ['id'], total_compressed_size: 10 } },
        {
          meta_data: {
            path_in_schema: [column],
            total_compressed_size: 100,
            ...(boxes ? { geospatial_statistics: { bbox: { xmin: boxes[i][0], ymin: boxes[i][1], xmax: boxes[i][2], ymax: boxes[i][3] } } } : {}),
          },
        },
      ],
    })),
  };
}

function fakeIcebird({ dataEntries = [], deleteEntries = [], rowsFor = () => [], metadata = metadataDoc(), deleteMaps, footer } = {}) {
  const calls = { metadata: [], manifests: [], readDataFile: [], deleteMaps: [], footers: [] };
  const resolver = fakeResolver();
  return {
    calls,
    resolver,
    urlResolver: () => resolver,
    parseIcebergJson,
    icebergMetadata: async () => metadata,
    icebergManifests: async (opts) => {
      calls.manifests.push(opts);
      const source = await opts.resolver.reader('https://h/warehouse/t/metadata/snap-1.avro', 2000);
      await source.slice(0, 2000);
      return { fake: 'manifest list' };
    },
    splitManifestEntries: () => ({ dataEntries, deleteEntries }),
    readParquetMetadata: async (file) => {
      calls.footers.push(file);
      if (footer === null) throw new Error('no footer here');
      return footer ?? fakeFooter();
    },
    fetchDeleteMaps: async (entries) => {
      calls.deleteMaps.push(entries);
      return deleteMaps ?? { positionDeletesMap: new Map(), equalityDeleteGroups: [] };
    },
    async *readDataFile(opts) {
      calls.readDataFile.push(opts);
      const source = await opts.resolver.reader(opts.dataEntry.data_file.file_path, Number(opts.dataEntry.data_file.file_size_in_bytes));
      await source.slice(0, 120);
      for (const batch of rowsFor(opts)) yield batch;
    },
  };
}

/** Open a table over a fake icebird, through the dropped-file entry point (no metadata fetch). */
async function tableWith(options = {}) {
  const icebird = fakeIcebird(options);
  setIcebirdModules(icebird);
  try {
    const table = await openIcebergTableWith(
      { metadata: options.metadata ?? metadataDoc(), tableUrl: 'https://h/warehouse/t', resolver: icebird.resolver, url: 'https://h/warehouse/t/metadata/v4.metadata.json' },
      options.tableOptions,
    );
    return { table, icebird };
  } finally {
    clearIcebirdModules();
  }
}

/** `count` rows along a line of longitude, with the schema-0 attribute columns. */
function rowsAlong(count, { x0 = -100, x1 = -80, y = 40 } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    geometry: point(count === 1 ? x0 : x0 + ((x1 - x0) * i) / (count - 1), y),
    id: `row-${i}`,
    feature_name: `name-${i}`,
    size_rank: i,
  }));
}

const EMPTY = createCopyDefinition();

// --- describe() ------------------------------------------------------------

test('describe: the projection, the snapshot and the live row count, with no network', async () => {
  const { table, icebird } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 3, [-100, 40, -80, 40])] });
  const before = icebird.resolver.reads.length;
  const source = icebergCopySource(table);
  const described = await source.describe();

  assert.equal(source.id, ICEBERG_COPY_SOURCE_ID);
  assert.equal(described.snapshotId, '20', 'the current snapshot at construction');
  // Every SCALAR column, plus the geometry column -- not `features()`' own
  // default of none: a column the copy did not fetch is one no local filter
  // can touch. The MAP column is left out, because it can never be a value.
  assert.deepEqual(described.columns.map((c) => c.name), ['id', 'feature_name', 'size_rank', 'geometry']);
  assert.deepEqual(described.columns.map((c) => c.kind), ['text', 'text', 'number', 'geometry']);
  assert.equal(described.geometryColumn, 'geometry');
  // The COPY's crs: `features()` reprojects, so what the copy holds is lon/lat
  // whatever the table's own CRS is.
  assert.equal(described.crs, 'OGC:CRS84');
  assert.equal(described.sourceCrs, 'OGC:CRS84');
  assert.equal(described.totalRows, 100, "the snapshot summary's live count");
  assert.equal(described.totalRowsExact, true);
  assert.equal(icebird.resolver.reads.length, before, 'describe() reads nothing');
});

test('describe: `fields` narrows the projection, and the kinds come with it', async () => {
  const { table } = await tableWith();
  const described = await icebergCopySource(table, { fields: ['size_rank'] }).describe();
  assert.deepEqual(described.columns.map((c) => c.name), ['size_rank', 'geometry']);
});

test('describe: a snapshot with no summary gives a row count that is not exact', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({ snapshots: [{ 'snapshot-id': 10, 'timestamp-ms': Date.UTC(2026, 0, 1), 'sequence-number': 1, 'schema-id': 0 }], 'current-snapshot-id': 10 }),
  });
  const described = await icebergCopySource(table).describe();
  assert.equal(described.totalRows, null);
  assert.equal(described.totalRowsExact, false);
});

// --- a whole small table ---------------------------------------------------

test('fillWorkingCopy: a whole small table comes back complete, scoped `entire`', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(3)],
  });
  const { copy, cursor } = await fillWorkingCopy(icebergCopySource(table), EMPTY);

  assert.equal(copy.rows.length, 3);
  assert.deepEqual(copy.rows.map((r) => r.id), ['row-0', 'row-1', 'row-2']);
  // Geometry is stripped out of the row and lives in the parallel array.
  assert.equal(copy.rows[0].geometry, undefined);
  assert.deepEqual(copy.geometries[0], point(-100, 40));
  assert.deepEqual(copy.bboxes.slice(0, 4), new Float64Array([-100, 40, -100, 40]));

  assert.equal(copy.provenance.complete, true);
  assert.equal(copy.provenance.scope, SCOPE_ENTIRE);
  assert.equal(copy.provenance.sourceId, 'iceberg');
  assert.equal(copy.provenance.rows, 3);
  assert.equal(copy.provenance.totalRows, 100);
  assert.equal(copy.provenance.totalRowsExact, true);
  assert.equal(copy.provenance.byteLimited, false);
  assert.equal(copy.provenance.rowLimited, false);
  assert.ok(copy.provenance.bytes > 0, 'decoded bytes are charged');
  assert.equal(cursor.snapshotId, '20');
  assert.equal(cursor.rows, 3);
});

test('fillWorkingCopy: the copy answers a filter locally, with no further read', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 4, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(4)],
  });
  const { copy } = await fillWorkingCopy(icebergCopySource(table), EMPTY);
  const reads = icebird.resolver.reads.length;

  const result = queryCopy(copy, { conditions: [{ column: 'size_rank', kind: 'number', op: 'gte', value: '2' }] });
  assert.equal(result.count, 2, 'the copy is the denominator, and the count is exact');
  assert.deepEqual(result.indexes.map((i) => copy.rows[i].id), ['row-2', 'row-3']);
  assert.deepEqual(result.missingColumns, []);
  assert.equal(icebird.resolver.reads.length, reads, 'zero network');
});

// --- a bbox-bounded copy ---------------------------------------------------

function boxArea(w, s, e, n) {
  return buildArea({
    name: 'box',
    geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
    source: 'draw',
    features: [],
  });
}

test('fillWorkingCopy: an area bounds the copy -- the box goes down, and rows outside it are dropped', async () => {
  const { table, icebird } = await tableWith({
    // Two files; the second cannot touch the area and is never opened.
    dataEntries: [
      dataEntry('https://h/d/a.parquet', 5, [-100, 39, -80, 41]),
      dataEntry('https://h/d/far.parquet', 5, [20, 39, 40, 41]),
    ],
    rowsFor: () => [rowsAlong(5)], // -100, -95, -90, -85, -80
  });
  const definition = createCopyDefinition({ area: boxArea(-92, 39, -83, 41) });
  const { copy } = await fillWorkingCopy(icebergCopySource(table), definition);

  assert.deepEqual(copy.rows.map((r) => r.id), ['row-2', 'row-3'], '-90 and -85 only');
  assert.equal(copy.provenance.complete, true);
  assert.equal(copy.provenance.scope, SCOPE_SUBSET, 'an area bounds it, so it is a subset');
  assert.deepEqual(
    icebird.calls.readDataFile.map((c) => c.dataEntry.data_file.file_path),
    ['https://h/d/a.parquet'],
    'the far file was pruned by its manifest bounds',
  );
});

test('fillWorkingCopy: an antimeridian-crossing area reads a union box and still filters exactly', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, [-180, 39, 180, 41])],
    rowsFor: () => [[
      { geometry: point(179, 40), id: 'east', feature_name: 'e', size_rank: 0 },
      { geometry: point(-179, 40), id: 'west', feature_name: 'w', size_rank: 1 },
      { geometry: point(0, 40), id: 'middle', feature_name: 'm', size_rank: 2 },
    ]],
  });
  const area = buildArea({
    name: 'wrap',
    geometry: {
      type: 'MultiPolygon',
      coordinates: [
        [[[178, 39], [180, 39], [180, 41], [178, 41], [178, 39]]],
        [[[-180, 39], [-178, 39], [-178, 41], [-180, 41], [-180, 39]]],
      ],
    },
    source: 'draw',
    features: [],
  });
  const { copy } = await fillWorkingCopy(icebergCopySource(table), createCopyDefinition({ area }));
  // The box handed to `features()` spans the globe (a superset, so nothing is
  // pruned away); the row-level test is what bounds the copy.
  assert.deepEqual(copy.rows.map((r) => r.id).sort(), ['east', 'west']);
});

// --- conditions ------------------------------------------------------------

test('fillWorkingCopy: conditions are applied after decode, so the copy holds only matching rows', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 5, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(5)],
  });
  const definition = createCopyDefinition({
    conditions: [{ column: 'size_rank', kind: 'number', op: 'lt', value: '2' }],
  });
  const { copy } = await fillWorkingCopy(icebergCopySource(table), definition);

  assert.deepEqual(copy.rows.map((r) => r.id), ['row-0', 'row-1']);
  assert.equal(copy.provenance.complete, true, 'every row the filter selects IS held');
  assert.equal(copy.provenance.scope, SCOPE_SUBSET);
  // And the copy agrees with itself: re-asking the same question locally
  // returns everything it holds.
  assert.equal(queryCopy(copy, { conditions: definition.conditions }).count, 2);
});

test('fillWorkingCopy: two conditions AND, and a text operator goes through the one evaluator', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 5, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(5)],
  });
  const definition = createCopyDefinition({
    conditions: [
      { column: 'feature_name', kind: 'text', op: 'contains', value: 'name-' },
      { column: 'size_rank', kind: 'number', op: 'eq', value: '3' },
    ],
  });
  const { copy } = await fillWorkingCopy(icebergCopySource(table), definition);
  assert.deepEqual(copy.rows.map((r) => r.id), ['row-3']);
});

test('fillWorkingCopy: a condition on a column outside the projection leaves the copy INCOMPLETE and says so', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(3)],
  });
  const source = icebergCopySource(table, { fields: ['id'] });
  const definition = createCopyDefinition({
    conditions: [{ column: 'size_rank', kind: 'number', op: 'gte', value: '1' }],
  });
  const { copy } = await fillWorkingCopy(source, definition);

  assert.equal(copy.rows.length, 3, 'the filter could not be applied, so every row is held');
  assert.equal(copy.provenance.complete, false, 'the copy holds MORE than the definition selects');
  assert.match(copy.provenance.reason, /size_rank/);
  assert.match(copy.provenance.reason, /could not be applied/);
});

test('fillWorkingCopy: one unapplicable condition does not switch the others off', async () => {
  // It used to: `const where = outside.length ? [] : compiled.where` dropped
  // EVERY predicate as soon as one named a column the projection excludes, so
  // a copy asked for "id contains 1 AND size_rank >= 1" held all five rows --
  // a superset so wide it was no longer the thing the definition asked for,
  // and the opposite of `queryCopy`, which matches NOTHING in that situation.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 5, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(5)],
  });
  const source = icebergCopySource(table, { fields: ['id'] });
  const definition = createCopyDefinition({
    conditions: [
      { column: 'id', kind: 'text', op: 'contains', value: 'row-1' },
      { column: 'size_rank', kind: 'number', op: 'gte', value: '1' },
    ],
  });
  const { copy } = await fillWorkingCopy(source, definition);

  assert.deepEqual(copy.rows.map((r) => r.id), ['row-1'], 'the condition that CAN be applied still is');
  assert.equal(copy.provenance.complete, false, 'and the one that cannot still makes the copy incomplete');
  assert.match(copy.provenance.reason, /size_rank/);
});

// --- the caller stopping the read -----------------------------------------

test('read: onBatch resolving false stops the read and reports it, without cancelling the caller', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [
      dataEntry('https://h/d/a.parquet', 2, [-100, 40, -80, 40]),
      dataEntry('https://h/d/b.parquet', 2, [-100, 40, -80, 40]),
      dataEntry('https://h/d/c.parquet', 2, [-100, 40, -80, 40]),
    ],
    rowsFor: () => [rowsAlong(2)],
  });
  const seen = [];
  const result = await icebergCopySource(table).read({
    definition: EMPTY,
    budget: COPY_BYTES,
    maxRows: 100,
    onBatch: async (batch) => {
      seen.push(batch.rows.length);
      return false; // one batch is enough
    },
  });

  assert.deepEqual(seen, [2], 'exactly one batch was handed on');
  assert.equal(result.complete, false);
  assert.match(result.reason, /stopped before it finished/);
  assert.equal(result.byteLimited, false, 'no rail was hit; the caller asked');
  assert.equal(result.rowLimited, false);
  assert.equal(icebird.calls.readDataFile.length, 1, 'and the other two files were never opened');
  // Not a race won: `features()` awaits `onFeatures` and stops on `false`, so
  // the second file is not fetched because the stop ARRIVED first, not because
  // a microtask happened to beat a network read.
  assert.equal(seen.length, 1, 'the handler was asked once and answered once');
});

test('fillWorkingCopy: the row rail stops it and the copy reports `rowLimited`, not `complete`', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 10, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(10)],
  });
  const { copy } = await fillWorkingCopy(icebergCopySource(table), EMPTY, { maxRows: 3 });

  assert.equal(copy.rows.length, 3);
  assert.equal(copy.provenance.complete, false);
  assert.equal(copy.provenance.rowLimited, true);
  assert.equal(copy.provenance.scope, SCOPE_SAMPLE, 'nothing bounds it, so there is nothing to promise');
});

test('fillWorkingCopy: the compressed byte budget stops it and the copy reports `byteLimited`', async () => {
  const { table } = await tableWith({
    dataEntries: [
      dataEntry('https://h/d/a.parquet', 200, [-100, 40, -80, 40]),
      dataEntry('https://h/d/b.parquet', 200, [-100, 40, -80, 40]),
    ],
    rowsFor: () => [rowsAlong(4)],
    footer: fakeFooter({ count: 3 }), // 110 compressed bytes per group, of the columns read
  });
  // The two currencies: this is `features()`' COMPRESSED planned bytes, not
  // the copy's decoded budget, which is left at its default here.
  const { copy } = await fillWorkingCopy(icebergCopySource(table, { maxBytes: 150 }), EMPTY);

  assert.equal(copy.provenance.complete, false);
  assert.equal(copy.provenance.byteLimited, true);
  assert.ok(copy.rows.length > 0, 'the first row group is always allowed, so something is drawn');
  assert.match(copy.provenance.reason, /MB of this table holds/);
});

test('fillWorkingCopy: the decoded byte rail is the copy\'s own, and is reported the same way', async () => {
  const { table } = await tableWith({
    dataEntries: [
      dataEntry('https://h/d/a.parquet', 4, [-100, 40, -80, 40]),
      dataEntry('https://h/d/b.parquet', 4, [-100, 40, -80, 40]),
    ],
    rowsFor: () => [rowsAlong(4)],
  });
  // Small enough that the first batch alone spends it. The first batch is
  // always kept, however big.
  const { copy } = await fillWorkingCopy(icebergCopySource(table), EMPTY, { budget: 64 });
  assert.equal(copy.provenance.byteLimited, true);
  assert.equal(copy.provenance.complete, false);
  assert.equal(copy.rows.length, 4, 'the first batch is kept whatever it cost');
});

// --- the snapshot pin ------------------------------------------------------

test('read: the snapshot is pinned at construction and survives a change of current', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(2)],
  });
  const source = icebergCopySource(table); // current is 20
  assert.equal(source.snapshotId, '20');

  // Somebody commits, and the table's own `current` moves. The source does not.
  table.metadata['current-snapshot-id'] = 40;
  assert.equal(table.currentSnapshotId, '40');

  const { copy } = await fillWorkingCopy(source, EMPTY);
  assert.equal(copy.provenance.totalRows, 100, 'still snapshot 20, whose summary says 100');
  assert.deepEqual(icebird.calls.manifests.map((c) => c.snapshotId), [20n], 'the manifests of 20, not 40');
  // Snapshot 40 renames `feature_name` to `name`; the copy keeps 20's columns.
  assert.deepEqual(copy.columns.map((c) => c.name), ['id', 'feature_name', 'size_rank', 'geometry']);
});

test('read: a cursor from another snapshot is refused -- another snapshot is another table', async () => {
  const { table } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 2, [-100, 40, -80, 40])], rowsFor: () => [rowsAlong(2)] });
  await assert.rejects(
    () => icebergCopySource(table).read({
      definition: EMPTY,
      budget: COPY_BYTES,
      maxRows: 10,
      onBatch: async () => true,
      startCursor: { snapshotId: '40', featuresRead: 2, rows: 2 },
    }),
    (err) => err.code === 'COPY_INVALID' && /another table/i.test(err.message),
  );
});

test('read: resuming re-reads from the start and skips what the cursor already counted', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 5, [-100, 40, -80, 40])],
    rowsFor: () => [rowsAlong(5)],
  });
  const source = icebergCopySource(table);
  const { copy, cursor } = await fillWorkingCopy(source, EMPTY, { maxRows: 2 });
  assert.deepEqual(copy.rows.map((r) => r.id), ['row-0', 'row-1']);
  const firstReads = icebird.resolver.reads.length;

  const more = await fillWorkingCopy(source, EMPTY, { maxRows: 2, startCursor: cursor });
  assert.deepEqual(more.copy.rows.map((r) => r.id), ['row-2', 'row-3'], 'the next two');
  assert.ok(icebird.resolver.reads.length > firstReads, 'and the file was read again: there is no offset');
});

// --- a table with nothing to draw ------------------------------------------

test('a geometry-less table still makes a usable copy: the columns, the count, and why there are no rows', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({
      schemas: [{ 'schema-id': 0, fields: [{ id: 1, name: 'id', type: 'string' }, { id: 2, name: 'total', type: 'long' }] }],
    }),
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, null)],
  });
  const source = icebergCopySource(table);
  assert.equal(source.geometryColumn, null);

  const { copy } = await fillWorkingCopy(source, EMPTY);
  assert.deepEqual(copy.columns.map((c) => c.name), ['id', 'total'], 'the schema is real and is held');
  assert.equal(copy.geometryColumn, null);
  assert.equal(copy.rows.length, 0);
  assert.equal(copy.provenance.complete, false, 'the table has rows and the copy has none of them');
  assert.equal(copy.provenance.totalRows, 100);
  assert.match(copy.provenance.reason, /no geometry or geography column/);
  // And it answers a query without throwing, which is what "usable" means here.
  assert.equal(queryCopy(copy, {}).count, 0);
});

// --- refusals --------------------------------------------------------------

test('icebergCopySource refuses anything that is not an open table', () => {
  for (const bad of [null, undefined, {}, { features: 1 }]) {
    assert.throws(() => icebergCopySource(bad), (err) => err.code === 'COPY_INVALID');
  }
});
