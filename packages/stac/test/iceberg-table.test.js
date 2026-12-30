import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcebergJson } from 'icebird/src/json.js';
import { clearIcebirdModules, loadIcebird, setIcebirdModules, ICEBIRD_MODULES, ICEBIRD_REQUIRED_EXPORTS, ICEBIRD_URLS } from '../src/icebird-loader.js';
import {
  DEFAULT_BYTE_BUDGET,
  DEFAULT_FEATURE_LIMIT,
  boxesIntersect,
  decodeGeoBound,
  geometryBbox,
  openIcebergTable,
  openIcebergTableWith,
  rowRangesForBbox,
  settleIntegers,
  splitMetadataUrl,
} from '../src/iceberg-table.js';

// Everything here is offline but the last test. icebird is injected (the seam
// a bundled host and Node both use), so the class can be driven over a
// synthetic table: three snapshots, two schemas, data files whose manifest
// bounds are chosen to make pruning visible.

// --- splitMetadataUrl ------------------------------------------------------

test('splitMetadataUrl: the layout every Iceberg writer produces', () => {
  assert.deepEqual(splitMetadataUrl('https://h/a/b/t/metadata/v4.metadata.json'), {
    tableUrl: 'https://h/a/b/t',
    metadataFileName: 'v4.metadata.json',
  });
  // DuckDB names the file after a UUID; iceberg-go after a version number.
  assert.deepEqual(splitMetadataUrl('https://h/t/metadata/b4b63c08-0183-4cdc-9f8b-d257f668c972.metadata.json'), {
    tableUrl: 'https://h/t',
    metadataFileName: 'b4b63c08-0183-4cdc-9f8b-d257f668c972.metadata.json',
  });
  assert.deepEqual(splitMetadataUrl('https://h/t/metadata/v4.metadata.json.gz'), { tableUrl: 'https://h/t', metadataFileName: 'v4.metadata.json.gz' });
  assert.deepEqual(splitMetadataUrl('http://h/t/metadata/V4.METADATA.JSON'), { tableUrl: 'http://h/t', metadataFileName: 'V4.METADATA.JSON' });
  // A table may itself be called `metadata`; the LAST such folder wins.
  assert.deepEqual(splitMetadataUrl('https://h/metadata/t/metadata/v1.metadata.json'), { tableUrl: 'https://h/metadata/t', metadataFileName: 'v1.metadata.json' });
});

for (const [name, url] of [
  ['a query string (icebird joins paths, so a query would land mid-URL)', 'https://h/t/metadata/v4.metadata.json?x=1'],
  ['a fragment', 'https://h/t/metadata/v4.metadata.json#top'],
  ['no metadata/ folder', 'https://h/t/v4.metadata.json'],
  ['a file that is not metadata.json', 'https://h/t/metadata/version-hint.text'],
  ['a directory', 'https://h/t/metadata/'],
  ['an s3 address a browser cannot fetch', 's3://bucket/t/metadata/v4.metadata.json'],
  ['a file address', 'file:///Users/me/t/metadata/v4.metadata.json'],
  ['a bare path', '/t/metadata/v4.metadata.json'],
  ['the empty string', ''],
  ['not a string', 42],
  ['null', null],
]) {
  test(`splitMetadataUrl: ${name} is refused`, () => {
    assert.equal(splitMetadataUrl(url), null);
  });
}

// --- geometryBbox / boxesIntersect -----------------------------------------

for (const [name, geometry, expected] of [
  ['a point', { type: 'Point', coordinates: [-80.4, 36.1] }, [-80.4, 36.1, -80.4, 36.1]],
  ['a line', { type: 'LineString', coordinates: [[0, 0], [2, 5], [-1, 3]] }, [-1, 0, 2, 5]],
  ['a polygon with a hole', { type: 'Polygon', coordinates: [[[0, 0], [4, 0], [4, 4], [0, 0]], [[1, 1], [2, 1], [2, 2], [1, 1]]] }, [0, 0, 4, 4]],
  ['a multipolygon', { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 1], [0, 0]]], [[[8, -2], [9, 3], [8, -2]]]] }, [0, -2, 9, 3]],
  ['a point with a z ordinate', { type: 'Point', coordinates: [5, 6, 700] }, [5, 6, 5, 6]],
]) {
  test(`geometryBbox: ${name}`, () => {
    assert.deepEqual(geometryBbox(geometry), expected);
  });
}

test('geometryBbox: a GeometryCollection merges its members\' boxes', () => {
  const box = geometryBbox({
    type: 'GeometryCollection',
    geometries: [
      { type: 'Point', coordinates: [-10, 0] },
      { type: 'LineString', coordinates: [[0, 5], [3, 9]] },
    ],
  });
  assert.deepEqual(box, [-10, 0, 3, 9]);
});

test('geometryBbox: an empty collection, an empty geometry and nothing at all are all null', () => {
  // Null means "cannot be ruled out", which is how the caller treats it: the
  // row is kept rather than dropped.
  assert.equal(geometryBbox({ type: 'GeometryCollection', geometries: [] }), null);
  assert.equal(geometryBbox({ type: 'Polygon', coordinates: [] }), null);
  assert.equal(geometryBbox({ type: 'Point' }), null);
  assert.equal(geometryBbox(null), null);
});

test('geometryBbox: a collection whose only drawable member has a box still yields it', () => {
  const box = geometryBbox({
    type: 'GeometryCollection',
    geometries: [{ type: 'Point' }, { type: 'Point', coordinates: [1, 2] }],
  });
  assert.deepEqual(box, [1, 2, 1, 2]);
});

test('boxesIntersect: overlapping, containing, touching and disjoint', () => {
  const a = [0, 0, 10, 10];
  assert.equal(boxesIntersect(a, [5, 5, 15, 15]), true, 'overlapping');
  assert.equal(boxesIntersect(a, [2, 2, 3, 3]), true, 'contained');
  assert.equal(boxesIntersect([2, 2, 3, 3], a), true, 'containing');
  // Touching counts: a feature exactly on the view's edge is in view.
  assert.equal(boxesIntersect(a, [10, 10, 20, 20]), true, 'touching at a corner');
  assert.equal(boxesIntersect(a, [-5, 0, 0, 10]), true, 'touching along an edge');
  assert.equal(boxesIntersect(a, [11, 0, 20, 10]), false, 'east of it');
  assert.equal(boxesIntersect(a, [0, 11, 10, 20]), false, 'north of it');
  assert.equal(boxesIntersect(a, [-20, -20, -1, -1]), false, 'away entirely');
});

// --- decodeGeoBound --------------------------------------------------------

/** An Iceberg geometry bound: little-endian float64 x, y, then any extra ordinates. */
function bound(x, y, ...extra) {
  const buffer = new ArrayBuffer(16 + extra.length * 8);
  const view = new DataView(buffer);
  view.setFloat64(0, x, true);
  view.setFloat64(8, y, true);
  extra.forEach((value, i) => view.setFloat64(16 + i * 8, value, true));
  return new Uint8Array(buffer);
}

test('decodeGeoBound: the 16-byte x,y point an Iceberg v3 writer publishes', () => {
  // Measured on the live fixtures: field 5's lower bound is
  // ddaf39074fc665c0 18b2bad573fa3140 -> (-174.197…, 17.978…).
  const bounds = [{ key: 5, value: bound(-174.197147, 17.97833) }];
  const [x, y] = decodeGeoBound(bounds, 5);
  assert.ok(Math.abs(x - -174.197147) < 1e-9, `x ${x}`);
  assert.ok(Math.abs(y - 17.97833) < 1e-9, `y ${y}`);
});

test('decodeGeoBound: a bound with z (24 bytes) or z and m (32) still gives x and y', () => {
  assert.deepEqual(decodeGeoBound([{ key: 5, value: bound(1, 2, 300) }], 5), [1, 2]);
  assert.deepEqual(decodeGeoBound([{ key: 5, value: bound(1, 2, 300, 4) }], 5), [1, 2]);
});

test('decodeGeoBound: the bound is found by field id, not position', () => {
  const bounds = [
    { key: 1, value: bound(99, 99) },
    { key: 5, value: bound(1, 2) },
  ];
  assert.deepEqual(decodeGeoBound(bounds, 5), [1, 2]);
  assert.equal(decodeGeoBound(bounds, 4), null, 'a field with no bound published');
});

test('decodeGeoBound: a key that arrives as a BigInt still matches', () => {
  // Avro longs reach JS as BigInt; comparing with === against a number would
  // silently find no bound and stop every file being pruned.
  assert.deepEqual(decodeGeoBound([{ key: 5n, value: bound(1, 2) }], 5), [1, 2]);
});

for (const [name, value] of [
  ['too short to hold two float64s', new Uint8Array(12)],
  ['empty', new Uint8Array(0)],
  ['not bytes at all', 'MTIzNA=='],
  ['a plain array', [1, 2]],
  ['null', null],
]) {
  test(`decodeGeoBound: a bound that is ${name} gives null, so the file is kept`, () => {
    // Conservative, like every pruning rule in these packages: a bound that
    // cannot be read must never be read as "this file is empty".
    assert.equal(decodeGeoBound([{ key: 5, value }], 5), null);
  });
}

test('decodeGeoBound: no bounds published at all gives null', () => {
  assert.equal(decodeGeoBound(undefined, 5), null);
  assert.equal(decodeGeoBound([], 5), null);
});

test('decodeGeoBound: a NaN bound is treated as no bound', () => {
  const nan = new Uint8Array(16).fill(0xff);
  assert.equal(decodeGeoBound([{ key: 5, value: nan }], 5), null);
});

// --- settleIntegers --------------------------------------------------------

const withProps = (...props) => props.map((properties) => ({ type: 'Feature', geometry: null, properties }));

test('settleIntegers: a column of safe BigInts becomes numbers', () => {
  const features = withProps({ pop: 1200n }, { pop: 350n });
  settleIntegers(features, ['pop']);
  assert.deepEqual(features.map((f) => f.properties.pop), [1200, 350]);
  assert.equal(typeof features[0].properties.pop, 'number');
});

test('settleIntegers: one value past the safe range turns the WHOLE column into strings', () => {
  // Mixing types in a column would break a MapLibre expression, and rounding
  // the big one would quietly change an id.
  const features = withProps({ id: 9007199254740993n }, { id: 7n }, { id: 42 });
  settleIntegers(features, ['id']);
  assert.deepEqual(features.map((f) => f.properties.id), ['9007199254740993', '7', '42']);
});

test('settleIntegers: a negative value past the safe range counts too', () => {
  const features = withProps({ id: -9007199254740993n }, { id: 1n });
  settleIntegers(features, ['id']);
  assert.deepEqual(features.map((f) => f.properties.id), ['-9007199254740993', '1']);
});

test('settleIntegers: columns are decided one at a time', () => {
  const features = withProps({ id: 9007199254740993n, pop: 5n }, { id: 1n, pop: 6n });
  settleIntegers(features, ['id', 'pop']);
  assert.deepEqual(features[0].properties, { id: '9007199254740993', pop: 5 });
});

test('settleIntegers: strings and floats in a settled column are left alone', () => {
  const features = withProps({ v: 9007199254740993n }, { v: 'already text' }, { v: 1.5 });
  settleIntegers(features, ['v']);
  assert.deepEqual(features.map((f) => f.properties.v), ['9007199254740993', 'already text', 1.5]);
});

test('settleIntegers: the result survives JSON.stringify', () => {
  // AGENTS.md pitfall 5: one BigInt anywhere makes JSON.stringify THROW, and
  // a GeoJSON source is serialised on its way to MapLibre.
  const features = withProps({ id: 10n, big: 9007199254740993n });
  settleIntegers(features, ['id', 'big']);
  assert.equal(JSON.parse(JSON.stringify(features))[0].properties.big, '9007199254740993');
});

// --- the table, over an injected fake icebird ------------------------------

const GEOM_FIELD_ID = 5;

/** Two schemas: the table renames a column and adds one, which is the schema-evolution case. */
const SCHEMAS = [
  {
    'schema-id': 0,
    fields: [
      { id: 1, name: 'id', type: 'string' },
      { id: 2, name: 'feature_name', type: 'string' },
      { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' },
    ],
  },
  {
    'schema-id': 1,
    fields: [
      { id: 1, name: 'id', type: 'string' },
      { id: 3, name: 'name', type: 'string' },
      { id: 4, name: 'size_rank', type: 'long' },
      { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry(EPSG:4269)' },
    ],
  },
];

const SNAPSHOTS = [
  // No summary at all: a writer that published none must give nulls, not zeros.
  { 'snapshot-id': 10, 'timestamp-ms': Date.UTC(2026, 0, 1), 'sequence-number': 1, 'schema-id': 0 },
  { 'snapshot-id': 20, 'timestamp-ms': Date.UTC(2026, 0, 2), 'sequence-number': 2, 'schema-id': 0, summary: { operation: 'append', 'total-records': '100', 'total-data-files': '1' } },
  // Merge-on-read: 200 written, 20 hidden by position deletes -> 180 live.
  { 'snapshot-id': 30, 'timestamp-ms': Date.UTC(2026, 0, 3), 'sequence-number': 3, 'schema-id': 0, summary: { operation: 'overwrite', 'total-records': '200', 'total-position-deletes': '20', 'total-data-files': '2' } },
  // Equality deletes hide rows by value and the summary cannot say how many.
  { 'snapshot-id': 40, 'timestamp-ms': Date.UTC(2026, 0, 4), 'sequence-number': 4, 'schema-id': 1, summary: { operation: 'delete', 'total-records': '300', 'total-equality-deletes': '5', 'total-data-files': '3' } },
];

function metadataDoc(patch = {}) {
  return {
    'format-version': 3,
    location: 'https://h/warehouse/t',
    'current-schema-id': 1,
    'current-snapshot-id': 40,
    schemas: SCHEMAS,
    snapshots: SNAPSHOTS,
    'partition-specs': [{ 'spec-id': 0, fields: [] }],
    ...patch,
  };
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

/**
 * An icebird stand-in. `rowsFor(opts)` returns the batches one data file
 * yields; every read goes through the resolver it was handed, so the table's
 * own request and byte counters move exactly as they would for real.
 */
/**
 * A parquet footer with `rowGroups` groups of `rowsPer` rows, each carrying
 * a native GeospatialStatistics bbox from `boxes[i]` -- what the row-group
 * narrowing reads. `boxes: null` is a footer with no statistics at all.
 */
function fakeFooter({ rowsPer = 100, boxes = null, column = 'geometry' } = {}) {
  const count = boxes ? boxes.length : 2;
  return {
    row_groups: Array.from({ length: count }, (_, i) => ({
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
  const calls = { metadata: [], manifests: [], readDataFile: [], deleteMaps: [] };
  const resolver = fakeResolver();
  return {
    calls,
    resolver,
    urlResolver: () => resolver,
    // icebird's real parser: it keeps a 19-digit snapshot id as a BigInt,
    // which is the whole reason this package does not use JSON.parse. A
    // stand-in here would hide exactly the defect it exists for.
    parseIcebergJson,
    icebergMetadata: async (opts) => {
      calls.metadata.push(opts);
      // A real one reads the file; this records the read so a test can prove
      // the dropped-file path never performs it.
      const source = await opts.resolver.reader(`${opts.tableUrl}/metadata/${opts.metadataFileName}`, 9588);
      await source.slice(0, 9588);
      return metadata;
    },
    icebergManifests: async (opts) => {
      calls.manifests.push(opts);
      const source = await opts.resolver.reader('https://h/warehouse/t/metadata/snap-1.avro', 2000);
      await source.slice(0, 2000);
      return { fake: 'manifest list' };
    },
    splitManifestEntries: () => ({ dataEntries, deleteEntries }),
    readParquetMetadata: async (file) => {
      calls.footers = calls.footers ?? [];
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

// --- snapshots -------------------------------------------------------------

test('snapshots: newest first, with the current one flagged', async () => {
  const { table } = await tableWith();
  assert.deepEqual(table.snapshots.map((s) => s.id), ['40', '30', '20', '10']);
  assert.deepEqual(table.snapshots.map((s) => s.current), [true, false, false, false]);
  assert.equal(table.currentSnapshotId, '40');
  assert.equal(table.formatVersion, 3);
  assert.equal(table.location, 'https://h/warehouse/t');
});

test('snapshots: a 64-bit id is carried as a string of digits', async () => {
  // `2423705212070091269` is one of the live fixtures' ids; as a double it
  // would come back as …1270 and select the wrong commit.
  const big = '2423705212070091269';
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-snapshot-id': 2423705212070091269n,
      snapshots: [{ 'snapshot-id': 2423705212070091269n, 'timestamp-ms': Date.UTC(2026, 0, 1), 'sequence-number': 1, 'schema-id': 1 }],
    }),
  });
  assert.equal(table.currentSnapshotId, big);
  assert.equal(table.snapshots[0].id, big);
  assert.equal(table.snapshots[0].current, true);
});

test('snapshots: the live row count is total-records minus the position deletes', async () => {
  const { table } = await tableWith();
  const byId = Object.fromEntries(table.snapshots.map((s) => [s.id, s]));
  assert.equal(byId['30'].rows, 180, '200 written, 20 hidden by position deletes');
  assert.equal(byId['30'].files, 2);
  assert.equal(byId['30'].operation, 'overwrite');
});

test('snapshots: with equality deletes, total-records stands in -- the summary cannot say how many are hidden', async () => {
  const { table } = await tableWith();
  const snapshot = table.snapshots.find((s) => s.id === '40');
  assert.equal(snapshot.rows, 300);
  assert.equal(snapshot.operation, 'delete');
});

test('snapshots: a snapshot with no summary reports nulls, not zeros', async () => {
  // Zero rows and "the writer did not say" are different facts, and only one
  // of them should ever be printed as a count.
  const { table } = await tableWith();
  const snapshot = table.snapshots.find((s) => s.id === '10');
  assert.equal(snapshot.rows, null);
  assert.equal(snapshot.files, null);
  assert.equal(snapshot.operation, null);
});

test('snapshots: the commit time is an ISO string, and a missing one is null', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({ snapshots: [...SNAPSHOTS, { 'snapshot-id': 50, 'sequence-number': 5, 'schema-id': 1 }] }),
  });
  assert.equal(table.snapshots.find((s) => s.id === '40').timestamp, '2026-01-04T00:00:00.000Z');
  assert.equal(table.snapshots.find((s) => s.id === '50').timestamp, null);
  assert.equal(table.snapshots.at(-1).id, '50', 'and it sorts last rather than first');
});

test('snapshots: a table with none at all is an empty list, not a throw', async () => {
  const { table } = await tableWith({ metadata: metadataDoc({ snapshots: [], 'current-snapshot-id': null }) });
  assert.deepEqual(table.snapshots, []);
  assert.equal(table.currentSnapshotId, null);
  assert.equal(table.rowCount(), null);
});

test('rowCount: the asked-for snapshot\'s live rows', async () => {
  const { table } = await tableWith();
  assert.equal(table.rowCount(), 300, 'the current snapshot by default');
  assert.equal(table.rowCount('30'), 180);
  assert.equal(table.rowCount('10'), null);
});

// --- resolveSnapshotId -----------------------------------------------------

for (const [name, wanted] of [
  ['an id the table no longer has', '999999'],
  ['a word', 'latest'],
  ['an empty string', ''],
  ['null', null],
  ['undefined', undefined],
  ['a negative number', -1],
]) {
  test(`resolveSnapshotId: ${name} falls back to the current snapshot`, async () => {
    // A STAC document can name a snapshot a re-upload dropped. A stale pin
    // must not turn a readable table into an error.
    const { table } = await tableWith();
    assert.equal(table.resolveSnapshotId(wanted), '40');
  });
}

test('resolveSnapshotId: an id the table has is kept, given as a string or a number', async () => {
  const { table } = await tableWith();
  assert.equal(table.resolveSnapshotId('20'), '20');
  assert.equal(table.resolveSnapshotId(20), '20');
  assert.equal(table.resolveSnapshotId(20n), '20');
});

// --- schema ----------------------------------------------------------------

test('schema: a snapshot reads the columns IT was written with, not the current ones', async () => {
  // The whole point of time travel on an evolving table: snapshot 20 predates
  // the rename, and its features carry `feature_name`.
  const { table } = await tableWith();
  assert.deepEqual(table.schema({ snapshotId: '20' }).fields.map((f) => f.name), ['id', 'feature_name', 'geometry']);
  assert.equal(table.schema({ snapshotId: '20' }).schemaId, 0);
  assert.deepEqual(table.schema().fields.map((f) => f.name), ['id', 'name', 'size_rank', 'geometry']);
  assert.equal(table.schema().schemaId, 1);
});

test('schema: a snapshot that names no schema, and an id the table lacks, both give the current schema', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({ snapshots: [{ 'snapshot-id': 60, 'timestamp-ms': Date.UTC(2026, 1, 1), 'sequence-number': 6 }], 'current-snapshot-id': 60 }),
  });
  assert.equal(table.schema({ snapshotId: '60' }).schemaId, 1);
  assert.equal(table.schema({ snapshotId: 'nope' }).schemaId, 1);
});

test('schema: a format-v1 table\'s single `schema` is read', async () => {
  const { table } = await tableWith({
    metadata: {
      'format-version': 1,
      location: 'https://h/warehouse/t',
      schema: { fields: [{ id: 1, name: 'g', type: 'geometry' }] },
      snapshots: [],
      'current-snapshot-id': null,
    },
  });
  assert.deepEqual(table.schema().fields.map((f) => f.name), ['g']);
  assert.equal(table.schema().geometry.name, 'g');
});

test('schema: the geometry column is the first geo column, or the one named', async () => {
  const two = metadataDoc({
    'current-schema-id': 7,
    schemas: [
      {
        'schema-id': 7,
        fields: [
          { id: 1, name: 'id', type: 'string' },
          { id: 2, name: 'centroid', type: 'geometry' },
          { id: 3, name: 'outline', type: 'geography(EPSG:4326, spherical)' },
        ],
      },
    ],
    snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 7 }],
    'current-snapshot-id': 1,
  });
  const { table } = await tableWith({ metadata: two });
  assert.equal(table.schema().geometry.name, 'centroid', 'first in schema order');
  assert.equal(table.schema({ geometryColumn: 'outline' }).geometry.name, 'outline');
  assert.deepEqual(table.schema().geometryColumns, ['centroid', 'outline']);
  // A name the snapshot does not have falls back rather than failing: the
  // name may come from a STAC document describing another snapshot.
  assert.equal(table.schema({ geometryColumn: 'nope' }).geometry.name, 'centroid');
});

test('schema: a geo type that names no CRS is OGC:CRS84, which is what the spec says it means', async () => {
  const { table } = await tableWith();
  assert.equal(table.schema({ snapshotId: '20' }).geometry.crs, 'OGC:CRS84');
  assert.equal(table.schema().geometry.crs, 'EPSG:4269', 'and a declared one is carried as declared');
  assert.equal(table.schema().fields.find((f) => f.name === 'id').crs, null, 'a non-geo column has no CRS');
});

test('schema: a nested column\'s type is reported by its kind', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 9,
      schemas: [{ 'schema-id': 9, fields: [{ id: 1, name: 'bbox', type: { type: 'struct', fields: [] } }, { id: 2, name: 'g', type: 'geometry' }] }],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 9 }],
      'current-snapshot-id': 1,
    }),
  });
  assert.equal(table.schema().fields[0].type, 'struct');
});

// --- files -----------------------------------------------------------------

test('files: every data file with its rows, bytes and manifest geometry bounds -- and no data file opened', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/warehouse/t/data/a.parquet', 2500, [-160, 18, -66, 61], 57892), dataEntry('https://h/warehouse/t/data/b.parquet', 1000, null, 1234)],
  });
  const got = await table.files();
  assert.equal(got.files.length, 2);
  assert.deepEqual(got.files[0], {
    url: 'https://h/warehouse/t/data/a.parquet',
    rows: 2500,
    bytes: 57892,
    bbox: [-160, 18, -66, 61],
  });
  assert.equal(got.files[1].bbox, null, 'a writer that published no bounds: the file can never be pruned');
  assert.equal(got.rows, 3500);
  assert.equal(got.hasDeletes, false);
  assert.equal(icebird.calls.readDataFile.length, 0, 'the manifests answer this; the data files are not touched');
});

test('files: a latitude bound the writer swapped is normalised', async () => {
  const swapped = dataEntry('https://h/d/a.parquet', 10, null);
  swapped.data_file.lower_bounds = [{ key: GEOM_FIELD_ID, value: bound(-10, 20) }];
  swapped.data_file.upper_bounds = [{ key: GEOM_FIELD_ID, value: bound(10, -20) }];
  const { table } = await tableWith({ dataEntries: [swapped] });
  assert.deepEqual((await table.files()).files[0].bbox, [-10, -20, 10, 20], 'y is min/max; latitude never wraps');
});

test('files: a bound whose x wraps the antimeridian is kept unprunable, not inverted', async () => {
  // Iceberg v3 defines `lower.x > upper.x` as a bound that WRAPS the
  // antimeridian -- a file with features at 179E and 179W. Normalising it
  // with min/max produces the box's COMPLEMENT: everything but the data.
  // A view of Fiji then prunes away the one file that holds Fiji, and the
  // read says `complete: true`.
  const wrapped = dataEntry('https://h/d/a.parquet', 10, null);
  wrapped.data_file.lower_bounds = [{ key: GEOM_FIELD_ID, value: bound(179, -18) }];
  wrapped.data_file.upper_bounds = [{ key: GEOM_FIELD_ID, value: bound(-179, -16) }];
  const { table } = await tableWith({ dataEntries: [wrapped], rowsFor: () => pointBatches(2, 179, 179.5, -17) });
  assert.equal((await table.files()).files[0].bbox, null, 'no box, so the file can never be pruned');
  const out = await table.features({ bbox: [178, -19, 180, -15] });
  assert.equal(out.counts.filesPruned, 0);
  assert.equal(out.features.length, 2, 'and the features in view are drawn');
});

test('files: a pre-v3 WKB column publishes no usable bounds, and none are invented', async () => {
  // A pre-v3 geometry is a `binary` column read as WKB by convention, and
  // Iceberg truncates a binary column's bounds as BYTES: the first 16 of them
  // are the head of a WKB blob, which as two float64s decodes to denormals
  // near zero. Every file's box then lands at 0/0, a bbox prunes all of them,
  // and `extent()` frames the map on the Gulf of Guinea.
  const wkbBytes = new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const entry = dataEntry('https://h/d/a.parquet', 4, null);
  entry.data_file.lower_bounds = [{ key: 7, value: wkbBytes }];
  entry.data_file.upper_bounds = [{ key: 7, value: wkbBytes }];
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 31,
      schemas: [{ 'schema-id': 31, fields: [{ id: 7, name: 'geometry', type: 'binary' }] }],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 31 }],
      'current-snapshot-id': 1,
    }),
    dataEntries: [entry],
  });
  assert.equal(table.schema().geometry.encoding, 'wkb');
  assert.equal((await table.files()).files[0].bbox, null, 'truncated WKB is not a bounding box');
  assert.equal(await table.extent(), null, 'and the map is not framed on 0/0');
});

test('files: a table with delete manifests says so', async () => {
  const { table } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 5, null)], deleteEntries: [{ data_file: { content: 1 } }] });
  assert.equal((await table.files()).hasDeletes, true);
});

test('files: the manifests are read once per snapshot, then cached', async () => {
  const { table, icebird } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 5, null)] });
  await table.files();
  await table.files();
  assert.equal(icebird.calls.manifests.length, 1, 'a snapshot picker that re-reads must not re-fetch');
  await table.files({ snapshotId: '20' });
  assert.equal(icebird.calls.manifests.length, 2, 'but another snapshot is another manifest list');
  assert.equal(icebird.calls.manifests[1].snapshotId, 20n, 'icebird takes the id as a BigInt');
  table.close();
  await table.files();
  assert.equal(icebird.calls.manifests.length, 3, 'close() drops the cache');
});

// --- features --------------------------------------------------------------

/** Batches of `count` points, spread along a line from `x0` to `x1`. */
function pointBatches(count, x0 = -100, x1 = -80, y = 40, per = 1000) {
  const rows = Array.from({ length: count }, (_, i) => ({
    geometry: point(x0 + ((x1 - x0) * i) / Math.max(1, count - 1), y),
    id: `row-${i}`,
    feature_name: `name-${i}`,
  }));
  const batches = [];
  for (let at = 0; at < rows.length; at += per) batches.push(rows.slice(at, at + per));
  return batches;
}

test('features: a plain read returns GeoJSON features and says it is the whole table', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, [-100, 40, -80, 40])],
    rowsFor: () => pointBatches(3),
  });
  const out = await table.features({ fields: ['id'] });
  assert.equal(out.type, 'FeatureCollection');
  assert.equal(out.features.length, 3);
  assert.equal(out.features[0].type, 'Feature');
  assert.deepEqual(out.features[0].properties, { id: 'row-0' });
  assert.equal(out.complete, true);
  assert.equal(out.truncated, false);
  assert.equal(out.reason, null);
  assert.equal(out.limit, DEFAULT_FEATURE_LIMIT);
  assert.equal(out.snapshotId, '40');
  assert.equal(out.geometryColumn, 'geometry');
  assert.equal(out.crs, 'EPSG:4269');
  assert.equal(out.reprojectedFrom, null, 'NAD83 is lon/lat already');
  assert.deepEqual(out.counts, {
    features: 3,
    rowsScanned: 3,
    // The snapshot summary's LIVE count, not the three rows this fake file
    // holds: a table with deletion vectors sums its data files to far more
    // than it holds, so the summary is what a sample is measured against.
    rowsAvailable: 300,
    filesRead: 1,
    filesSelected: 1,
    filesTotal: 1,
    filesPruned: 0,
    outsideBbox: 0,
    droppedFeatures: 0,
    // The default footer has two row groups and no geospatial statistics:
    // nothing to prune BY, but the byte budget still plans by them.
    rowGroupsRead: 2,
    rowGroupsTotal: 2,
    bytesPlanned: 220,  // the two groups' geometry (100 each) plus the id column (10)
  });
});

test('features: the limit is honoured, and the result says it is a sample', async () => {
  // The one bug this widget could ship that nobody would notice: printing a
  // limit as if it were the table's count.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 5000, [-100, 40, -80, 40])],
    rowsFor: () => pointBatches(5000),
  });
  const out = await table.features({ limit: 10 });
  assert.equal(out.features.length, 10);
  assert.equal(out.complete, false);
  assert.equal(out.truncated, true);
  assert.match(out.reason, /the first 10 features of the table, stopped at the limit/);
  assert.equal(out.counts.rowsAvailable, table.rowCount(), 'the live count of the snapshot, not the sum of its data files');
});

test('features: a limit that is exactly the table is not a sample', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, null)],
    rowsFor: () => pointBatches(3),
  });
  const out = await table.features({ limit: 3 });
  assert.equal(out.features.length, 3);
  assert.equal(out.complete, true, 'every row was seen; nothing was cut');
});

test('features: a limit that is not a usable number falls back to the default', async () => {
  const { table } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)], rowsFor: () => pointBatches(2) });
  for (const limit of [0, -5, NaN, Infinity, 'ten', null]) {
    assert.equal((await table.features({ limit })).limit, DEFAULT_FEATURE_LIMIT, String(limit));
  }
});

test('features: files are read in order, and a file is not opened once the limit is reached', async () => {
  // This is what makes a table of thousands of files cost two or three reads.
  const { table, icebird } = await tableWith({
    dataEntries: [
      dataEntry('https://h/d/a.parquet', 10, null),
      dataEntry('https://h/d/b.parquet', 10, null),
      dataEntry('https://h/d/c.parquet', 10, null),
    ],
    rowsFor: () => pointBatches(10),
  });
  const out = await table.features({ limit: 15 });
  assert.equal(out.features.length, 15);
  assert.equal(out.counts.filesRead, 2, 'two files were enough');
  assert.deepEqual(icebird.calls.readDataFile.map((c) => c.dataEntry.data_file.file_path), ['https://h/d/a.parquet', 'https://h/d/b.parquet']);
});

test('features: a bbox prunes whole files by their manifest bounds, with no request for them', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [
      dataEntry('https://h/d/east.parquet', 10, [-70, 40, -60, 45]),
      dataEntry('https://h/d/west.parquet', 10, [-125, 32, -115, 42]),
      dataEntry('https://h/d/unknown.parquet', 10, null),
    ],
    rowsFor: () => pointBatches(2, -120, -118, 35),
  });
  const out = await table.features({ bbox: [-124, 33, -116, 41] });
  assert.equal(out.counts.filesTotal, 3);
  assert.equal(out.counts.filesSelected, 2, 'the eastern file cannot hold a feature in view');
  assert.equal(out.counts.filesPruned, 1);
  assert.deepEqual(
    icebird.calls.readDataFile.map((c) => c.dataEntry.data_file.file_path),
    ['https://h/d/west.parquet', 'https://h/d/unknown.parquet'],
    'a file with no published bounds is always read: it cannot be ruled out',
  );
});

test('features: a row outside the bbox is counted, not drawn', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 4, null)],
    rowsFor: () => [[{ geometry: point(-120, 35) }, { geometry: point(0, 0) }, { geometry: point(-119, 36) }, { geometry: point(50, 50) }]],
  });
  const out = await table.features({ bbox: [-124, 33, -116, 41] });
  assert.equal(out.features.length, 2);
  assert.equal(out.counts.outsideBbox, 2);
  assert.equal(out.counts.rowsScanned, 4);
});

test('features: a bbox read reports the files it could not narrow', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => pointBatches(2, -120, -118, 35),
  });
  const out = await table.features({ bbox: [-124, 33, -116, 41] });
  assert.equal(out.complete, true, 'everything that matches was found');
  assert.match(out.reason, /1 of the files read publish no geometry bounds/);
});

test('features: a null geometry is a scanned row that draws nothing', async () => {
  // A sparse column is normal, and it means a feature count can be lower
  // than the row count with nothing wrong.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 3, null)],
    rowsFor: () => [[{ geometry: null }, { geometry: point(1, 2) }, { geometry: undefined }]],
  });
  const out = await table.features();
  assert.equal(out.features.length, 1);
  assert.equal(out.counts.rowsScanned, 3);
  assert.equal(out.counts.droppedFeatures, 0, 'a null geometry is not a DROPPED one: nothing failed');
});

test('features: with no bbox, the read is bounded to the rows the limit needs', async () => {
  // The thing that keeps a 58-million-row single-file table cheap: hyparquet
  // plans only the row groups that hold rows 0..limit. With a bbox a matching
  // row can be anywhere, so the range stays open and the loop breaks instead.
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 58_352_900, [-180, -90, 180, 90])],
    rowsFor: () => pointBatches(50),
    // One row group covering the whole file, which is what the footer of a
    // file like this says. (A footer that disagreed with the manifest would
    // be testing the fake, not the reader.)
    footer: { row_groups: [{ num_rows: 58_352_900, columns: [{ meta_data: { path_in_schema: ['geometry'], total_compressed_size: 1000 } }] }] },
  });
  await table.features({ limit: 50 });
  assert.equal(icebird.calls.readDataFile[0].fileRowStart, 0);
  assert.equal(icebird.calls.readDataFile[0].fileRowEnd, 50, 'not 58 million');

  await table.features({ limit: 50, bbox: [-100, 30, -90, 40] });
  assert.equal(icebird.calls.readDataFile[1].fileRowEnd, 58_352_900, 'a bbox read must be free to scan on');
});

test('features: the remaining-row bound shrinks as files fill the limit', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 100, null), dataEntry('https://h/d/b.parquet', 100, null)],
    rowsFor: () => pointBatches(6),
  });
  await table.features({ limit: 10 });
  assert.deepEqual(icebird.calls.readDataFile.map((c) => c.fileRowEnd), [10, 4], 'the second file only needs four more');
});

test('features: only the geometry column and the fields asked for are read', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => pointBatches(2),
  });
  const out = await table.features({ fields: ['feature_name', 'geometry', 'gone'], snapshotId: '20' });
  assert.deepEqual(icebird.calls.readDataFile[0].wantedColumns, ['geometry', 'feature_name']);
  assert.deepEqual(out.missingFields, ['gone'], 'a column this snapshot does not have is reported, not fatal');
  assert.deepEqual(out.features[0].properties, { feature_name: 'name-0' });
});

test('features: a column name that is the geometry column is not asked for twice', async () => {
  const { table, icebird } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)], rowsFor: () => pointBatches(1) });
  await table.features({ fields: ['geometry'] });
  assert.deepEqual(icebird.calls.readDataFile[0].wantedColumns, ['geometry']);
});

test('features: properties carry scalars; a struct or a list is left out', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 11,
      schemas: [
        {
          'schema-id': 11,
          fields: [
            { id: 1, name: 'n', type: 'long' },
            { id: 2, name: 'flag', type: 'boolean' },
            { id: 3, name: 'when', type: 'timestamp' },
            { id: 4, name: 'bbox', type: { type: 'struct', fields: [] } },
            { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' },
          ],
        },
      ],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 11 }],
      'current-snapshot-id': 1,
    }),
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    rowsFor: () => [[{ geometry: point(1, 2), n: 7n, flag: true, when: new Date(Date.UTC(2026, 0, 1)), bbox: { xmin: 0 } }]],
  });
  const out = await table.features({ fields: ['n', 'flag', 'when', 'bbox'] });
  assert.deepEqual(out.features[0].properties, { n: 7, flag: true, when: '2026-01-01T00:00:00.000Z' });
});

test('features: a column with an id past the safe range becomes text for the whole column', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => [[{ geometry: point(1, 2), size_rank: 9007199254740993n }, { geometry: point(3, 4), size_rank: 2n }]],
  });
  const out = await table.features({ fields: ['size_rank'] });
  assert.deepEqual(out.features.map((f) => f.properties.size_rank), ['9007199254740993', '2']);
  JSON.stringify(out); // a GeoJSON source is serialised; a BigInt here would throw
});

test('features: onFeatures is called with each file\'s features as they arrive', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null), dataEntry('https://h/d/b.parquet', 2, null)],
    rowsFor: () => pointBatches(2),
  });
  const batches = [];
  const out = await table.features({ onFeatures: (features) => batches.push(features.length) });
  assert.deepEqual(batches, [2, 2]);
  assert.equal(out.features.length, 4);
});

test('features: time travel reads the snapshot asked for, and reports it', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => pointBatches(2),
  });
  const out = await table.features({ snapshotId: '20' });
  assert.equal(out.snapshotId, '20');
  assert.equal(icebird.calls.manifests[0].snapshotId, 20n);
  assert.equal(out.crs, 'OGC:CRS84', 'snapshot 20 predates the CRS being declared');
});

test('features: a table with no geometry column is refused, naming the columns it has', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 3,
      schemas: [{ 'schema-id': 3, fields: [{ id: 1, name: 'id', type: 'string' }, { id: 2, name: 'n', type: 'long' }] }],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 3 }],
      'current-snapshot-id': 1,
    }),
  });
  await assert.rejects(
    () => table.features(),
    (err) => {
      assert.equal(err.code, 'ICEBERG_NO_GEOMETRY');
      assert.equal(err.retryable, false);
      assert.deepEqual(err.context.columns, ['id', 'n']);
      return true;
    },
  );
});

test('features: geometry that arrives as raw bytes is an error, not a drawn feature', async () => {
  // hyparquet decodes a native GEOMETRY column to GeoJSON; WKB bytes mean
  // something upstream changed, and guessing at them would draw nonsense.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    rowsFor: () => [[{ geometry: new Uint8Array([1, 1, 0, 0, 0]) }]],
  });
  await assert.rejects(
    () => table.features(),
    (err) => {
      assert.equal(err.code, 'ICEBERG_READ_FAILED');
      assert.equal(err.context.column, 'geometry');
      return true;
    },
  );
});

test('features: a data file that cannot be read fails with the file named', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    rowsFor: () => {
      throw new Error('Invalid typed array length');
    },
  });
  await assert.rejects(
    () => table.features(),
    (err) => {
      assert.equal(err.code, 'ICEBERG_READ_FAILED');
      assert.equal(err.context.file, 'https://h/d/a.parquet');
      assert.match(err.message, /Invalid typed array length/);
      return true;
    },
  );
});

test('features: an aborted signal rejects with CANCELLED', async () => {
  const { table } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)], rowsFor: () => pointBatches(2) });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => table.features({ signal: controller.signal }),
    (err) => err.code === 'CANCELLED' && err.retryable === false,
  );
});

test('features: a signal aborted while reading stops the read', async () => {
  const controller = new AbortController();
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 10, null), dataEntry('https://h/d/b.parquet', 10, null)],
    rowsFor: () => {
      controller.abort();
      return pointBatches(2);
    },
  });
  await assert.rejects(() => table.features({ signal: controller.signal, limit: 100 }), (err) => err.code === 'CANCELLED');
});

test('features: the signal is handed to icebird too, so a read in flight can be cut off', async () => {
  const controller = new AbortController();
  const { table, icebird } = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)], rowsFor: () => pointBatches(2) });
  await table.features({ signal: controller.signal });
  assert.equal(icebird.calls.readDataFile[0].signal, controller.signal);
});

test('features: delete maps are fetched only for a table that has deletes', async () => {
  const plain = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)], rowsFor: () => pointBatches(1) });
  await plain.table.features();
  assert.equal(plain.icebird.calls.deleteMaps.length, 0, 'a table with no delete files pays nothing');
  assert.deepEqual(plain.icebird.calls.readDataFile[0].positionDeletesMap, new Map());

  const positions = new Map([['https://h/d/a.parquet', [{ positions: new Set([1n]) }]]]);
  const withDeletes = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    deleteEntries: [{ data_file: { content: 1, file_path: 'https://h/d/del.parquet' } }],
    deleteMaps: { positionDeletesMap: positions, equalityDeleteGroups: [] },
    rowsFor: () => pointBatches(1),
  });
  const out = await withDeletes.table.features();
  assert.equal(out.hasDeletes, true);
  assert.equal(withDeletes.icebird.calls.deleteMaps.length, 1);
  assert.equal(withDeletes.icebird.calls.readDataFile[0].positionDeletesMap, positions, 'icebird applies them while reading');
});

test('features: rowLineage is on for a v3 table and off for a v2 one', async () => {
  const three = await tableWith({ dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)], rowsFor: () => pointBatches(1) });
  await three.table.features();
  assert.equal(three.icebird.calls.readDataFile[0].rowLineage, true);

  const two = await tableWith({
    metadata: metadataDoc({ 'format-version': 2 }),
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    rowsFor: () => pointBatches(1),
  });
  await two.table.features();
  assert.equal(two.icebird.calls.readDataFile[0].rowLineage, false);
});

test('features: a projected table is reprojected to lon/lat, and says what from', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 12,
      schemas: [{ 'schema-id': 12, fields: [{ id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry(EPSG:3857)' }] }],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 12 }],
      'current-snapshot-id': 1,
    }),
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    rowsFor: () => [[{ geometry: point(0, 20037508.342789244) }]],
  });
  const out = await table.features();
  assert.equal(out.crs, 'EPSG:3857');
  assert.equal(out.reprojectedFrom, 'EPSG:3857');
  const [lon, lat] = out.features[0].geometry.coordinates;
  assert.equal(lon, 0);
  assert.ok(Math.abs(lat - 85.05112877980659) < 1e-9, `lat ${lat}`);
});

test('features: a projected bbox is moved into the table\'s CRS before file bounds are compared', async () => {
  // The bounds in a manifest are in the table's own CRS; moving the one view
  // box into that CRS is both cheaper and the only correct direction.
  const { table, icebird } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 12,
      schemas: [{ 'schema-id': 12, fields: [{ id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry(EPSG:3857)' }] }],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 12 }],
      'current-snapshot-id': 1,
    }),
    // Metres, not degrees: a degree-shaped comparison would prune both.
    dataEntries: [dataEntry('https://h/d/near.parquet', 1, [-1e6, 4e6, -0.9e6, 4.1e6]), dataEntry('https://h/d/far.parquet', 1, [1.5e7, 1e6, 1.6e7, 1.1e6])],
    rowsFor: () => [[{ geometry: point(-0.95e6, 4.05e6) }]],
  });
  const out = await table.features({ bbox: [-10, 33, -8, 35] });
  assert.equal(out.counts.filesPruned, 1);
  assert.deepEqual(icebird.calls.readDataFile.map((c) => c.dataEntry.data_file.file_path), ['https://h/d/near.parquet']);
  assert.equal(out.features.length, 1);
});

test('features: a CRS that cannot be resolved refuses the read rather than drawing near 0/0', async () => {
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 13,
      schemas: [{ 'schema-id': 13, fields: [{ id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry(EPSG:2263)' }] }],
      snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1, 'sequence-number': 1, 'schema-id': 13 }],
      'current-snapshot-id': 1,
    }),
    dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)],
    rowsFor: () => pointBatches(1),
    tableOptions: { crsDefinitions: {} },
  });
  await assert.rejects(
    () => table.features(),
    // Either the CRS is refused outright, or proj4 could not be fetched to
    // judge it (Node has no network imports): both are a refusal to draw.
    (err) => ['ICEBERG_CRS_UNSUPPORTED', 'NETWORK'].includes(err.code),
  );
});

test('features: a bbox that is not four numbers is ignored rather than pruning everything', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, [-100, 40, -80, 40])],
    rowsFor: () => pointBatches(2),
  });
  for (const bbox of [[1, 2], 'everywhere', null, {}]) {
    const out = await table.features({ bbox });
    assert.equal(out.features.length, 2, JSON.stringify(bbox));
    assert.equal(out.counts.filesPruned, 0);
  }
});

test('features: the read reports the requests and bytes IT spent', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null), dataEntry('https://h/d/b.parquet', 2, null)],
    rowsFor: () => pointBatches(2),
  });
  const first = await table.features();
  // The manifest list plus 120 bytes of each of the two data files. The
  // manifest is read WHOLE and at the length the resolver reports (1024
  // here), because the avro-deflate patch deliberately ignores the length
  // hint icebird passes -- a manifest list can state one that is too short.
  assert.equal(first.read.requests, 3);
  assert.equal(first.read.bytes, 1024 + 120 + 120);
  // On a table nothing has read yet, what the call spent IS everything the
  // table has spent. That invariant is what makes `read` trustworthy as the
  // cost of a first draw.
  assert.deepEqual(first.read, table.stats);

  const second = await table.features();
  assert.equal(second.read.requests, 2, 'the manifests were cached; only the data files were read again');
  assert.equal(second.read.bytes, 240);
  assert.deepEqual(table.stats, { requests: 5, bytes: 1504 }, 'and the table totals both reads');
});

// --- the two entry points --------------------------------------------------

test('openIcebergTableWith: metadata and a resolver straight in, with no metadata read', async () => {
  // The dropped-file path: the document was read from a File, and fetching it
  // again would be both wasteful and, for a local drop, impossible.
  const icebird = fakeIcebird({ dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)] });
  setIcebirdModules(icebird);
  try {
    const table = await openIcebergTableWith({ metadata: metadataDoc(), tableUrl: 'https://h/warehouse/t', resolver: icebird.resolver });
    assert.equal(icebird.calls.metadata.length, 0);
    assert.deepEqual(icebird.resolver.reads, [], 'nothing was fetched at all');
    assert.equal(table.currentSnapshotId, '40');
    assert.equal(table.tableUrl, 'https://h/warehouse/t');
    assert.equal(table.metadataFileName, null);
    assert.match(table.url, /\(dropped\)$/, 'and it says it has no metadata URL of its own');
  } finally {
    clearIcebirdModules();
  }
});

test('openIcebergTableWith: metadataText keeps every digit of a 64-bit snapshot id, where JSON.parse does not', async () => {
  // Measured in a real browser: Iceberg writes a snapshot id as a bare JSON
  // number, and JSON.parse turns 7026158470797148354 into …148000 -- a
  // snapshot the table does not have, so time travel silently asked for the
  // wrong commit. icebird's own parser keeps the literal as a BigInt.
  const id = '7026158470797148354';
  const text = JSON.stringify(metadataDoc({ 'current-snapshot-id': 0, snapshots: [] }))
    .replace('"current-snapshot-id":0', `"current-snapshot-id":${id}`)
    .replace('"snapshots":[]', `"snapshots":[{"snapshot-id":${id},"timestamp-ms":1767225600000,"sequence-number":1,"schema-id":1}]`);
  assert.notEqual(String(JSON.parse(text)['current-snapshot-id']), id, 'JSON.parse really does lose it');

  const icebird = fakeIcebird();
  setIcebirdModules(icebird);
  try {
    const fromText = await openIcebergTableWith({ metadataText: text, tableUrl: 'https://h/warehouse/t', resolver: icebird.resolver });
    assert.equal(fromText.currentSnapshotId, id);
    assert.equal(fromText.snapshots[0].id, id);
    assert.equal(fromText.resolveSnapshotId(id), id, 'so the id a picker shows is one the table has');

    // The same document through `metadata` (i.e. JSON.parse) is the defect.
    const fromParsed = await openIcebergTableWith({ metadata: JSON.parse(text), tableUrl: 'https://h/warehouse/t', resolver: icebird.resolver });
    assert.notEqual(fromParsed.currentSnapshotId, id);
  } finally {
    clearIcebirdModules();
  }
});

test('openIcebergTableWith: metadataText that is not JSON is refused as an invalid document', async () => {
  const icebird = fakeIcebird();
  setIcebirdModules(icebird);
  try {
    await assert.rejects(
      () => openIcebergTableWith({ metadataText: '<!doctype html><title>404</title>', tableUrl: 'https://h/t', resolver: icebird.resolver }),
      (err) => err.code === 'ICEBERG_INVALID_URL' && /could not be parsed/.test(err.message),
    );
  } finally {
    clearIcebirdModules();
  }
});

test('openIcebergTableWith: something that is not table metadata is refused', async () => {
  setIcebirdModules(fakeIcebird());
  try {
    for (const metadata of [null, {}, { type: 'Collection' }, 'a string']) {
      await assert.rejects(
        () => openIcebergTableWith({ metadata, tableUrl: 'https://h/t', resolver: fakeResolver() }),
        (err) => err.code === 'ICEBERG_INVALID_URL',
        JSON.stringify(metadata),
      );
    }
  } finally {
    clearIcebirdModules();
  }
});

test('openIcebergTable: one request -- the metadata.json -- and the table is ready', async () => {
  const icebird = fakeIcebird({ dataEntries: [dataEntry('https://h/d/a.parquet', 1, null)] });
  setIcebirdModules(icebird);
  try {
    const table = await openIcebergTable('https://h/warehouse/t/metadata/v4.metadata.json');
    assert.equal(icebird.calls.metadata.length, 1);
    assert.deepEqual(
      { tableUrl: icebird.calls.metadata[0].tableUrl, metadataFileName: icebird.calls.metadata[0].metadataFileName },
      { tableUrl: 'https://h/warehouse/t', metadataFileName: 'v4.metadata.json' },
    );
    assert.deepEqual(table.stats, { requests: 1, bytes: 9588 });
    assert.equal(table.snapshots.length, 4, 'time travel, with no further request');
    assert.equal(table.url, 'https://h/warehouse/t/metadata/v4.metadata.json');
  } finally {
    clearIcebirdModules();
  }
});

test('openIcebergTable: a URL that is not a metadata.json is refused before icebird is even loaded', async () => {
  // No modules are injected here: reaching icebird would throw something else.
  clearIcebirdModules();
  await assert.rejects(
    () => openIcebergTable('https://h/warehouse/t/'),
    (err) => {
      assert.equal(err.code, 'ICEBERG_INVALID_URL');
      assert.equal(err.retryable, false);
      assert.equal(err.context.url, 'https://h/warehouse/t/');
      assert.match(err.message, /\/metadata\/<file>\.metadata\.json/);
      return true;
    },
  );
});

test('openIcebergTable: a metadata read that fails says which URL, retryably', async () => {
  const icebird = fakeIcebird();
  icebird.icebergMetadata = async () => {
    throw new Error('HTTP 403');
  };
  setIcebirdModules(icebird);
  try {
    await assert.rejects(
      () => openIcebergTable('https://h/t/metadata/v1.metadata.json'),
      (err) => {
        assert.equal(err.code, 'ICEBERG_READ_FAILED');
        assert.equal(err.retryable, true, 'a 403 from a signed URL that expired is worth retrying');
        assert.equal(err.context.url, 'https://h/t/metadata/v1.metadata.json');
        assert.match(err.message, /HTTP 403/);
        return true;
      },
    );
  } finally {
    clearIcebirdModules();
  }
});

// --- the loader ------------------------------------------------------------

test('setIcebirdModules: a module set missing a function is refused, naming it', () => {
  const complete = Object.fromEntries(ICEBIRD_REQUIRED_EXPORTS.map((name) => [name, () => {}]));
  for (const name of ICEBIRD_REQUIRED_EXPORTS) {
    const { [name]: _dropped, ...partial } = complete;
    assert.throws(
      () => setIcebirdModules(partial),
      (err) => {
        assert.equal(err.code, 'ICEBERG_READER_UNAVAILABLE');
        assert.equal(err.retryable, false);
        assert.deepEqual(err.context.missing, [name]);
        assert.match(err.message, new RegExp(name));
        return true;
      },
    );
  }
  assert.throws(() => setIcebirdModules(undefined), (err) => err.code === 'ICEBERG_READER_UNAVAILABLE');
  clearIcebirdModules();
});

test('loadIcebird: the one bundle URL is fetched and its exports flattened into one object', async () => {
  // The bundle import cannot be exercised for real: Node cannot import the
  // bundle's absolute https externals. `importer` is the seam that exists
  // for exactly this.
  clearIcebirdModules();
  const asked = [];
  // Built from the module map itself: when the set of names this package
  // needs changes, the test follows rather than quietly asserting the old one.
  const bundle = Object.fromEntries(Object.values(ICEBIRD_MODULES).flat().map((name) => [name, () => {}]));
  const flat = await loadIcebird({
    importer: (url) => {
      asked.push(url);
      return Promise.resolve(bundle);
    },
  });
  assert.deepEqual(asked, [...ICEBIRD_URLS]);
  assert.equal(ICEBIRD_URLS.length, 1, 'the browser path is one request');
  for (const name of ICEBIRD_REQUIRED_EXPORTS) assert.equal(typeof flat[name], 'function', name);

  const again = await loadIcebird({ importer: () => assert.fail('a successful load is remembered') });
  assert.equal(again, flat);
  clearIcebirdModules();
});

test('loadIcebird: a failed load is a retryable NETWORK error, and is NOT remembered', async () => {
  // One CDN hiccup at the moment of the first open must not disable the
  // feature for the life of the page.
  clearIcebirdModules();
  let attempts = 0;
  const importer = (url) => {
    attempts += 1;
    if (attempts <= ICEBIRD_URLS.length) return Promise.reject(new Error('offline'));
    return Promise.resolve(Object.fromEntries(ICEBIRD_REQUIRED_EXPORTS.map((name) => [name, () => {}])));
  };
  await assert.rejects(
    () => loadIcebird({ importer }),
    (err) => {
      assert.equal(err.code, 'NETWORK');
      assert.equal(err.retryable, true);
      assert.deepEqual(err.context.urls, [...ICEBIRD_URLS]);
      return true;
    },
  );
  const flat = await loadIcebird({ importer });
  assert.equal(typeof flat.readDataFile, 'function', 'the next call tried again');
  clearIcebirdModules();
});

test('loadIcebird: a module that does not carry what this package needs is reported, not retried', async () => {
  clearIcebirdModules();
  await assert.rejects(
    () => loadIcebird({ importer: () => Promise.resolve({}) }),
    (err) => {
      assert.equal(err.code, 'ICEBERG_READER_UNAVAILABLE');
      assert.equal(err.retryable, false, 'the same version will fail the same way');
      assert.deepEqual(err.context.missing, [...ICEBIRD_REQUIRED_EXPORTS]);
      return true;
    },
  );
  clearIcebirdModules();
});

test('loadIcebird: injected modules are returned without any import', async () => {
  const injected = Object.fromEntries(ICEBIRD_REQUIRED_EXPORTS.map((name) => [name, () => {}]));
  setIcebirdModules(injected);
  try {
    assert.equal(await loadIcebird({ importer: () => assert.fail('nothing should be fetched') }), injected);
  } finally {
    clearIcebirdModules();
  }
});

// --- live ------------------------------------------------------------------
// The one network-touching test in this file (the convention
// packages/extract-core/test/integration.test.js sets), against the published
// iceberg-go v3 fixtures. Skipped rather than failed when source.coop is
// unreachable.

// The fixture belongs to someone else and is rewritten from time to time, so
// the metadata file is the one its own version hint names rather than a
// version frozen here: pinning `v4` read a commit that was current in
// December 2026 and an intermediate one after the next rewrite.
const SNAPSHOTS_BASIC_ROOT = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/warehouse/fixtures/snapshots_basic';
let SNAPSHOTS_BASIC = `${SNAPSHOTS_BASIC_ROOT}/metadata/v6.metadata.json`;

let networkOk = true;
try {
  const hint = await fetch(`${SNAPSHOTS_BASIC_ROOT}/metadata/version-hint.text`);
  if (hint.ok) {
    const version = (await hint.text()).trim();
    if (/^\d+$/.test(version)) SNAPSHOTS_BASIC = `${SNAPSHOTS_BASIC_ROOT}/metadata/v${version}.metadata.json`;
  }
  const response = await fetch(SNAPSHOTS_BASIC);
  networkOk = response.ok;
} catch {
  networkOk = false;
}

test('live: the snapshots_basic fixture reads end to end, with real icebird', { skip: networkOk ? false : 'data.source.coop unreachable' }, async () => {
  const icebird = await import('icebird');
  const { readDataFile } = await import('icebird/src/read.js');
  const { splitManifestEntries } = await import('icebird/src/manifest.js');
  const { fetchDeleteMaps, readParquetMetadata } = await import('icebird/src/fetch.js');
  setIcebirdModules({ ...icebird, readDataFile, splitManifestEntries, fetchDeleteMaps, readParquetMetadata, parseIcebergJson });
  try {
    const table = await openIcebergTable(SNAPSHOTS_BASIC);
    assert.equal(table.formatVersion, 3);
    // The fixture is someone else's, and it is rewritten from time to time
    // (it was three appends of 20,000 rows until December 2026, and two of
    // 13,333 after), so what is asserted here is the SHAPE a snapshot list
    // has to have, with the numbers taken from the table itself.
    assert.ok(table.snapshots.length >= 2, `appends: ${table.snapshots.length}`);
    assert.ok(table.snapshots.every((s) => /^\d+$/.test(s.id)), 'every id is a string of digits');
    assert.equal(table.currentSnapshotId, table.snapshots.find((s) => s.current)?.id);
    const liveRows = table.rowCount();
    assert.ok(liveRows > 1000, `live rows: ${liveRows}`);
    assert.equal(table.stats.requests, 1, 'one request opens a table');

    const schema = table.schema();
    assert.equal(schema.geometry.name, 'geometry');
    assert.equal(schema.geometry.crs, 'OGC:CRS84', 'the type names no CRS, which the spec defines as lon/lat');
    assert.deepEqual(schema.fields.map((f) => f.name), ['id', 'feature_name', 'feature_description', 'mainstem_id', 'geometry']);

    // The manifests publish a bbox per data file, with nothing opened.
    const { files } = await table.files();
    assert.ok(files.length >= 1 && files.every((f) => f.rows > 0 && f.bytes > 0), JSON.stringify(files));
    assert.ok(files.every((f) => f.bbox && f.bbox[0] >= -180 && f.bbox[2] <= -60), 'US dams, in lon/lat');

    const out = await table.features({ limit: 50, fields: ['id', 'feature_name'] });
    assert.equal(out.features.length, 50);
    assert.equal(out.complete, false, `50 of ${liveRows} is a sample, and it must say so`);
    assert.equal(out.counts.rowsAvailable, liveRows);
    assert.equal(out.reprojectedFrom, null);
    for (const feature of out.features) {
      assert.equal(feature.geometry.type, 'Point');
      const [lon, lat] = feature.geometry.coordinates;
      assert.ok(lon >= -174.2 && lon <= -66.4, `lon ${lon}`);
      assert.ok(lat >= 17.9 && lat <= 71.3, `lat ${lat}`);
      assert.equal(typeof feature.properties.id, 'string');
    }
    JSON.stringify(out); // nothing in it is a BigInt

    // Time travel: the first append holds a third of the rows.
    const oldest = table.snapshots.at(-1);
    const before = await table.features({ limit: 50, snapshotId: oldest.id });
    assert.ok(oldest.rows < liveRows, `the oldest snapshot holds ${oldest.rows}`);
    assert.ok(before.counts.rowsAvailable < out.counts.rowsAvailable, `${before.counts.rowsAvailable} < ${out.counts.rowsAvailable}`);
    assert.equal(before.snapshotId, oldest.id);
    table.close();
  } finally {
    clearIcebirdModules();
  }
});

// --- a table written before Iceberg had a geometry type --------------------
// Format-version 1 and 2 have no `geometry` type at all, so a geometry
// column is a `binary` column holding WKB by a convention the table cannot
// state. Guessing is the only option, and it has to be a narrow guess.

/** Little-endian WKB for POINT(x y). */
function wkbPoint(x, y) {
  const buffer = new ArrayBuffer(21);
  const view = new DataView(buffer);
  view.setUint8(0, 1); // little endian
  view.setUint32(1, 1, true); // point
  view.setFloat64(5, x, true);
  view.setFloat64(13, y, true);
  return new Uint8Array(buffer);
}

const V2_SCHEMA = [
  {
    'schema-id': 0,
    fields: [
      { id: 1, name: 'id', type: 'string' },
      { id: 2, name: 'geom', type: 'binary' },
      { id: 3, name: 'notes', type: 'binary' },
    ],
  },
];

function v2Metadata() {
  return {
    'format-version': 2,
    location: 'https://h/warehouse/t',
    'current-schema-id': 0,
    'current-snapshot-id': 40,
    schemas: V2_SCHEMA,
    snapshots: [{ 'snapshot-id': 40, 'timestamp-ms': 1000, 'sequence-number': 1, summary: { operation: 'append', 'total-records': '3', 'total-data-files': '1' } }],
    'partition-specs': [{ 'spec-id': 0, fields: [] }],
  };
}

test('a pre-v3 table\'s binary column named like a geometry is read as WKB', async () => {
  const rows = [{ id: 'a', geom: wkbPoint(7, 47) }, { id: 'b', geom: wkbPoint(8, 46) }];
  setIcebirdModules(fakeIcebird({ metadata: v2Metadata(), dataEntries: [dataEntry('https://h/warehouse/t/data/1.parquet', 2, null)], rowsFor: () => [rows] }));
  const table = await openIcebergTable('https://h/warehouse/t/metadata/v2.metadata.json');

  const schema = table.schema();
  assert.equal(schema.geometry.name, 'geom');
  assert.equal(schema.geometry.encoding, 'wkb', 'and it says the encoding is a guess, not a declaration');
  assert.equal(schema.geometry.crs, 'OGC:CRS84');
  assert.deepEqual(schema.geometryColumns, ['geom'], '`notes` is binary too, and is not a geometry column');

  const fc = await table.features({ limit: 10 });
  assert.equal(fc.geometryEncoding, 'wkb');
  assert.deepEqual(fc.features.map((f) => f.geometry), [
    { type: 'Point', coordinates: [7, 47] },
    { type: 'Point', coordinates: [8, 46] },
  ]);
  clearIcebirdModules();
});

test('a v3 geo type is never second-guessed by the WKB convention', async () => {
  // `shape` is in WKB_COLUMN_NAMES, but this table declares a real geometry
  // column, so `shape` stays an ordinary column.
  const metadata = metadataDoc({
    'current-schema-id': 9,
    schemas: [{ 'schema-id': 9, fields: [{ id: 1, name: 'shape', type: 'binary' }, { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' }] }],
  });
  setIcebirdModules(fakeIcebird({ metadata, dataEntries: [], rowsFor: () => [] }));
  const table = await openIcebergTable('https://h/warehouse/t/metadata/v4.metadata.json');
  assert.equal(table.schema().geometry.name, 'geometry');
  assert.equal(table.schema().geometry.encoding, 'native');
  assert.deepEqual(table.schema().geometryColumns, ['geometry']);
  clearIcebirdModules();
});

test('a binary column that does not hold WKB is reported, not drawn as nothing', async () => {
  const junk = () => new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: String(i), geom: junk() }));
  setIcebirdModules(fakeIcebird({ metadata: v2Metadata(), dataEntries: [dataEntry('https://h/warehouse/t/data/1.parquet', 20, null)], rowsFor: () => [rows] }));
  const table = await openIcebergTable('https://h/warehouse/t/metadata/v2.metadata.json');
  await assert.rejects(() => table.features({ limit: 20 }), (err) => err.code === 'ICEBERG_NO_GEOMETRY' && /does not hold WKB/.test(err.message));
  clearIcebirdModules();
});

test('a table with no geometry column at all names its columns in the refusal', async () => {
  const metadata = metadataDoc({
    'current-schema-id': 7,
    schemas: [{ 'schema-id': 7, fields: [{ id: 1, name: 'id', type: 'string' }, { id: 2, name: 'count', type: 'long' }] }],
  });
  setIcebirdModules(fakeIcebird({ metadata, dataEntries: [], rowsFor: () => [] }));
  const table = await openIcebergTable('https://h/warehouse/t/metadata/v4.metadata.json');
  await assert.rejects(
    () => table.features({}),
    (err) => err.code === 'ICEBERG_NO_GEOMETRY' && /id, count/.test(err.message) && err.retryable === false,
  );
  clearIcebirdModules();
});

// --- narrowing the read INSIDE a file -------------------------------------
// A data file's footer carries a bounding box per row group (native Parquet
// GeospatialStatistics), and a row group is a contiguous run of rows -- so
// those boxes become row ranges. On the 58-million-row FIRMS testbed table
// this is the difference between 17.8 MB and 1.3 MB for one Bay Area box.

test('rowRangesForBbox: surviving row groups become merged row ranges', () => {
  const footer = fakeFooter({ rowsPer: 100, boxes: [[0, 0, 1, 1], [10, 10, 11, 11], [2, 2, 3, 3], [2.5, 2.5, 4, 4]] });
  const out = rowRangesForBbox(footer, 'geometry', [1.5, 1.5, 5, 5]);
  assert.deepEqual(out.ranges, [[200, 400]], 'groups 2 and 3 survive and are adjacent, so one range');
  assert.equal(out.groups, 2);
  assert.equal(out.groupsTotal, 4);
});

test('rowRangesForBbox: no row group in the box is an empty list, not everything', () => {
  const footer = fakeFooter({ rowsPer: 50, boxes: [[0, 0, 1, 1], [2, 2, 3, 3]] });
  assert.deepEqual(rowRangesForBbox(footer, 'geometry', [100, 100, 101, 101]).ranges, []);
});

test('rowRangesForBbox: a group with no usable statistics is kept, never ruled out', () => {
  const footer = fakeFooter({ rowsPer: 10, boxes: [[0, 0, 1, 1], [2, 2, 3, 3]] });
  delete footer.row_groups[1].columns[1].meta_data.geospatial_statistics;
  const out = rowRangesForBbox(footer, 'geometry', [50, 50, 60, 60]);
  assert.deepEqual(out.ranges, [[10, 20]], 'the one that cannot be checked is read');
});

test('rowRangesForBbox: a footer with no statistics at all means read the whole file', () => {
  assert.equal(rowRangesForBbox(fakeFooter({ boxes: null }), 'geometry', [0, 0, 1, 1]), null);
  assert.equal(rowRangesForBbox({ row_groups: [] }, 'geometry', [0, 0, 1, 1]), null);
  assert.equal(rowRangesForBbox(undefined, 'geometry', [0, 0, 1, 1]), null);
});

test('rowRangesForBbox: statistics on a column the table renamed are still used when there is only one', () => {
  const footer = fakeFooter({ rowsPer: 5, boxes: [[0, 0, 1, 1]], column: 'geom_old' });
  assert.deepEqual(rowRangesForBbox(footer, 'geometry', [0, 0, 1, 1]).ranges, [[0, 5]]);
});

test('features: a bbox read asks only for the row groups the box can touch', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 300, [-100, 0, 100, 50])],
    rowsFor: () => pointBatches(3),
    footer: fakeFooter({ rowsPer: 100, boxes: [[-100, 0, -90, 10], [-10, 10, 10, 20], [90, 40, 100, 50]] }),
  });
  const out = await table.features({ bbox: [-12, 8, 12, 22] });
  assert.deepEqual(icebird.calls.readDataFile.map((c) => [c.fileRowStart, c.fileRowEnd]), [[100, 200]], 'one range: the middle group');
  assert.equal(out.counts.rowGroupsRead, 1);
  assert.equal(out.counts.rowGroupsTotal, 3);
});

test('features: a file whose every row group misses the box is not read at all', async () => {
  const { table, icebird } = await tableWith({
    // The manifest bbox cannot rule this file out; the row groups can.
    dataEntries: [dataEntry('https://h/d/a.parquet', 200, [-100, 0, 100, 50])],
    rowsFor: () => pointBatches(2),
    footer: fakeFooter({ rowsPer: 100, boxes: [[-100, 0, -90, 10], [90, 40, 100, 50]] }),
  });
  const out = await table.features({ bbox: [0, 20, 1, 21] });
  assert.deepEqual(icebird.calls.readDataFile, [], 'no data read at all');
  assert.equal(out.features.length, 0);
  assert.equal(out.counts.rowGroupsRead, 0);
});

test('features: a footer that cannot be read falls back to reading the file', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 10, [-100, 0, 100, 50])],
    rowsFor: () => pointBatches(3),
    footer: null, // readParquetMetadata throws
  });
  const out = await table.features({ bbox: [-180, -90, 180, 90] });
  assert.equal(icebird.calls.readDataFile.length, 1);
  assert.deepEqual([icebird.calls.readDataFile[0].fileRowStart, icebird.calls.readDataFile[0].fileRowEnd], [0, 10]);
  assert.equal(out.counts.rowGroupsTotal, null, 'nothing was narrowed, and it does not pretend otherwise');
  assert.equal(out.features.length, 3);
});

test('features: a read with no bbox is bounded by the byte budget, not just the row limit', async () => {
  // With no bbox there is nothing to prune BY, but there is still a budget to
  // keep, and `rowRangesForBbox` returns the groups it can afford. Applying
  // that plan went through an undefined variable, so the ReferenceError
  // landed in the bare `catch` that exists for an unreadable footer: the read
  // fell back to "every row up to the limit" and spent the whole file, while
  // `budgetStopped` and `rowGroupsRead` had already been set from the plan it
  // then discarded. The counts said the budget had stopped the read; the read
  // had ignored it.
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 300, [-100, 0, 100, 50])],
    rowsFor: () => pointBatches(2),
    footer: fakeFooter({ rowsPer: 100, boxes: [[-100, 0, -90, 10], [-10, 10, 10, 20], [50, 30, 60, 40]] }),
  });
  // Each group costs 110 bytes of the columns this read fetches; 150 pays for
  // one and not two. The row limit is high enough that only bytes can bind.
  const out = await table.features({ limit: 1000, maxBytes: 150 });
  assert.deepEqual(
    icebird.calls.readDataFile.map((c) => [c.fileRowStart, c.fileRowEnd]),
    [[0, 100]],
    'the first row group only -- the budget, not the 1,000-row limit, bounded it',
  );
  assert.equal(out.counts.rowGroupsRead, 1);
  assert.equal(out.counts.rowGroupsTotal, 3);
  assert.equal(out.budgetStopped, true, 'and it says so');
});

test('features: a snapshot with delete files is narrowed by row position too', async () => {
  // `readDataFile`'s fileRowStart/fileRowEnd are PHYSICAL positions in one
  // file, and a deletion vector addresses rows by the same physical
  // position, so a range selects the same rows either way. (It is
  // `icebergRead`'s table-wide rowStart/rowEnd that are post-delete
  // coordinates and cannot be pushed down.) Proven against the testbed's
  // airports-edits: with this enabled, all six snapshots still count exactly
  // what DuckDB counts, deletion vectors and all.
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 200, [-100, 0, 100, 50])],
    deleteEntries: [{ data_file: { content: 1, file_path: 'https://h/d/del.puffin', file_format: 'PUFFIN' } }],
    rowsFor: () => pointBatches(2),
    footer: fakeFooter({ rowsPer: 100, boxes: [[-100, 0, -90, 10], [-10, 10, 10, 20]] }),
  });
  const out = await table.features({ bbox: [-12, 8, 12, 22] });
  assert.deepEqual(icebird.calls.readDataFile.map((c) => [c.fileRowStart, c.fileRowEnd]), [[100, 200]], 'the second row group only');
  assert.equal(out.counts.rowGroupsRead, 1);
  assert.equal(out.hasDeletes, true);
  assert.ok(icebird.calls.deleteMaps.length > 0, 'and the delete maps were still fetched and handed to the read');
});


// --- the byte budget -------------------------------------------------------
// A row limit is not a byte limit. The testbed's unosat-pakistan-flood-2025
// is 45 rows in 554 MB -- one row per row group, 14.6 MB each -- and asking
// it for 20 features asked for about 300 MB, which killed Node with "Reached
// heap limit" and killed a browser tab outright (measured twice, 2026-12-03).

/** A footer of `sizes.length` row groups, one row each, of the given compressed MB. */
function fatFooter(sizes, { boxes = null } = {}) {
  return {
    row_groups: sizes.map((mb, i) => ({
      num_rows: 1,
      columns: [
        { meta_data: { path_in_schema: ['geometry'], total_compressed_size: mb * 1e6, ...(boxes ? { geospatial_statistics: { bbox: { xmin: boxes[i][0], ymin: boxes[i][1], xmax: boxes[i][2], ymax: boxes[i][3] } } } : {}) } },
        { meta_data: { path_in_schema: ['id'], total_compressed_size: 50 } },
      ],
    })),
  };
}

test('rowRangesForBbox: the budget stops the plan, and always allows the first group', () => {
  const footer = fatFooter([14.6, 14.6, 14.6, 14.6]);
  const out = rowRangesForBbox(footer, 'geometry', null, { maxBytes: 32e6, columns: ['geometry'] });
  assert.equal(out.groups, 2, '2 x 14.6 MB fits in 32 MB, a third does not');
  assert.equal(out.budgetStopped, true);
  assert.deepEqual(out.ranges, [[0, 2]]);

  const huge = rowRangesForBbox(fatFooter([200, 200]), 'geometry', null, { maxBytes: 32e6, columns: ['geometry'] });
  assert.equal(huge.groups, 1, 'one group bigger than the whole budget is still read, so something draws');
  assert.equal(huge.budgetStopped, true);
});

test('rowRangesForBbox: a row allowance ends the walk without blaming the budget', () => {
  // With NO bbox the rows wanted are the first ones, so a group past the
  // allowance is never fetched. Charging for it reported bytes many times
  // what the read moved AND raised `budgetStopped` on a read the row limit
  // had ended -- so the layer said "raise the byte budget" about a limit.
  const footer = fatFooter([14.6, 14.6, 14.6, 14.6]); // one row per group
  const out = rowRangesForBbox(footer, 'geometry', null, { maxBytes: 32e6, columns: ['geometry'], maxRows: 1 });
  assert.equal(out.groups, 1, 'one row wanted, one group planned');
  assert.equal(out.bytes, 14.6e6, 'only the group that is really fetched is charged for');
  assert.equal(out.budgetStopped, false, 'the row allowance ended this, not the budget');
  assert.deepEqual(out.ranges, [[0, 1]]);

  // The budget still binds when IT is what runs out first.
  const broke = rowRangesForBbox(footer, 'geometry', null, { maxBytes: 32e6, columns: ['geometry'], maxRows: 99 });
  assert.equal(broke.groups, 2);
  assert.equal(broke.budgetStopped, true);
});

test('rowRangesForBbox: the budget counts only the columns the read asks for', () => {
  // The geometry is 14.6 MB a group; `id` is 50 bytes. A read of `id` alone
  // is not stopped by a budget the geometry would blow.
  const footer = fatFooter([14.6, 14.6, 14.6, 14.6]);
  const out = rowRangesForBbox(footer, 'geometry', null, { maxBytes: 1e6, columns: ['id'] });
  assert.equal(out.groups, 4);
  assert.equal(out.budgetStopped, false);
});

test('features: a table of 15 MB rows draws what it can afford and says what it did', async () => {
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 4, null, 60e6)],
    rowsFor: () => [pointBatches(4)[0]],
    footer: fatFooter([14.6, 14.6, 14.6, 14.6]),
  });
  const out = await table.features({ limit: 20, maxBytes: 32e6 });
  assert.equal(out.budgetStopped, true);
  assert.equal(out.complete, false, 'what came back is not everything that matches');
  assert.match(out.reason, /the rest was not read/);
  assert.match(out.reason, /MB of this table/);
  assert.ok(out.counts.bytesPlanned <= 32e6 + 14.6e6, `planned ${out.counts.bytesPlanned}`);
  assert.equal(out.maxBytes, 32e6);
});

test('features: the budget defaults on, and Infinity turns it off', async () => {
  const make = () => tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 4, null, 60e6)],
    rowsFor: () => [pointBatches(4)[0]],
    footer: fatFooter([14.6, 14.6, 14.6, 14.6]),
  });
  const capped = await (await make()).table.features({ limit: 20 });
  assert.equal(capped.maxBytes, DEFAULT_BYTE_BUDGET);
  assert.equal(capped.budgetStopped, true);
  const uncapped = await (await make()).table.features({ limit: 20, maxBytes: Infinity });
  assert.equal(uncapped.budgetStopped, false, 'nothing stopped it');
  assert.equal(uncapped.complete, true, 'it read the lot');
  // With the budget off and no geospatial statistics there is nothing left
  // to plan by, so the file is read as a whole and no row groups are counted.
  assert.equal(uncapped.counts.rowGroupsRead, null);
});

test('features: a column that exists but cannot be a property is reported, not silently dropped', async () => {
  // The testbed's osm-airfield-features.source_tags is a MAP. Only scalars
  // become properties, and a column that just vanishes is worse than one
  // that is named.
  const metadata = metadataDoc({
    'current-schema-id': 11,
    schemas: [{
      'schema-id': 11,
      fields: [
        { id: 1, name: 'id', type: 'string' },
        { id: 2, name: 'tags', type: { type: 'map', 'key-id': 3, 'value-id': 4 } },
        { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' },
      ],
    }],
  });
  const { table } = await tableWith({
    metadata,
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => [[
      { id: 'a', tags: { surface: 'grass' }, geometry: { type: 'Point', coordinates: [1, 2] } },
      { id: 'b', tags: { surface: 'paved' }, geometry: { type: 'Point', coordinates: [3, 4] } },
    ]],
  });
  const out = await table.features({ fields: ['id', 'tags', 'absent'] });
  assert.deepEqual(out.unusableFields, ['tags'], 'it is in the schema, and it could not be drawn');
  assert.deepEqual(out.missingFields, ['absent'], 'which is a different thing from not being there');
  assert.deepEqual(Object.keys(out.features[0].properties), ['id']);
});

test('features: a scalar column that is NULL on every row read is not called undrawable', async () => {
  // `unusableFields` used to be "every requested column no value turned up
  // for", so an optional string column that happens to be null across the
  // rows this read touched was reported as "cannot be drawn (not a number,
  // string or boolean)" -- which is simply untrue of a string column.
  const metadata = metadataDoc({
    'current-schema-id': 12,
    schemas: [{
      'schema-id': 12,
      fields: [
        { id: 1, name: 'id', type: 'string' },
        { id: 2, name: 'note', type: 'string' },
        { id: 3, name: 'tags', type: { type: 'map', 'key-id': 4, 'value-id': 5 } },
        { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' },
      ],
    }],
  });
  const { table } = await tableWith({
    metadata,
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => [[
      { id: 'a', note: null, tags: { k: 'v' }, geometry: { type: 'Point', coordinates: [1, 2] } },
      { id: 'b', note: null, tags: { k: 'v' }, geometry: { type: 'Point', coordinates: [3, 4] } },
    ]],
  });
  const out = await table.features({ limit: 10, fields: ['id', 'note', 'tags'] });
  assert.equal(out.features.length, 2);
  assert.deepEqual(out.unusableFields, ['tags'], 'the MAP, and only the MAP');
  assert.equal(out.features[0].properties.note, undefined, 'a null is still absent from the properties');
});

test('features: the budget is for the whole read, not one per file', async () => {
  // A 13-file table whose every row group is 14.6 MB was allowed one group
  // per file -- 80 MB against a 48 MB budget, measured in the browser.
  const files = Array.from({ length: 13 }, (_, i) => dataEntry(`https://h/d/${i}.parquet`, 1, null, 15e6));
  const { table } = await tableWith({
    dataEntries: files,
    rowsFor: () => [pointBatches(1)[0]],
    footer: fatFooter([14.6]),
  });
  const out = await table.features({ limit: 20, maxBytes: 32e6 });
  assert.ok(out.counts.bytesPlanned <= 32e6, `planned ${(out.counts.bytesPlanned / 1e6).toFixed(1)} MB`);
  assert.ok(out.counts.filesRead < files.length, `${out.counts.filesRead} of ${files.length} files opened`);
  assert.equal(out.budgetStopped, true);
});

test('features: a budget-stopped read that matched nothing is a sample, not an answer', async () => {
  // The budget is spent inside the first file and then every decoded row
  // falls outside the view. `features: []` with `complete: true` said
  // "nothing in this view" about a view the rest of the table may well fill.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/0.parquet', 1, null, 60e6), dataEntry('https://h/d/1.parquet', 1, null, 60e6)],
    rowsFor: () => [pointBatches(1)[0]], // one batch holding a point at -100, 40
    footer: fatFooter([20, 20, 20]),
  });
  const out = await table.features({ limit: 20, maxBytes: 32e6, bbox: [0, 0, 1, 1] });
  assert.equal(out.features.length, 0, 'the one row read is outside the box');
  assert.equal(out.budgetStopped, true, 'and the budget stopped the plan');
  assert.equal(out.complete, false, 'so this is a sample of the table, not an answer about the view');
  assert.equal(out.truncated, true);
  assert.match(out.reason, /nothing in this view in the \d+ MB of this table that could be read/);
});

test('features: rowsAvailable is the LIVE count, not the sum of the data files', async () => {
  // With deletion vectors the two differ, and badly: the testbed's mangrove
  // table sums to 4,242,368 across its files and holds 1,551,714. Reporting
  // the file sum makes every sample message overstate the table.
  const metadata = metadataDoc({
    'current-snapshot-id': 40,
    snapshots: [{
      'snapshot-id': 40,
      'timestamp-ms': 1000,
      'sequence-number': 1,
      'schema-id': 1,
      summary: { operation: 'overwrite', 'total-records': '1000', 'total-position-deletes': '400', 'total-data-files': '2' },
    }],
  });
  const { table } = await tableWith({
    metadata,
    dataEntries: [dataEntry('https://h/d/a.parquet', 600, null), dataEntry('https://h/d/b.parquet', 400, null)],
    rowsFor: () => [pointBatches(3)[0]],
  });
  const out = await table.features({ limit: 3 });
  assert.equal(out.counts.rowsAvailable, 600, 'total-records minus the position deletes, not 1000');
  assert.equal(table.rowCount(), 600);
});

test('features: a batch handed to onFeatures is settled before it is handed over', async () => {
  // The renderer draws these straight away, and MapLibre's worker serializer
  // throws "can't serialize object of type bigint" on a raw row -- which is
  // how progressive drawing was caught doing exactly that.
  const { table } = await tableWith({
    metadata: metadataDoc({
      'current-schema-id': 21,
      schemas: [{ 'schema-id': 21, fields: [{ id: 1, name: 'big', type: 'long' }, { id: GEOM_FIELD_ID, name: 'geometry', type: 'geometry' }] }],
    }),
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null), dataEntry('https://h/d/b.parquet', 2, null)],
    rowsFor: (opts) => [[
      { big: opts.dataEntry.data_file.file_path.endsWith('a.parquet') ? 7n : 9007199254740993n, geometry: { type: 'Point', coordinates: [1, 2] } },
    ]],
  });
  const batches = [];
  const out = await table.features({ fields: ['big'], onFeatures: (batch) => batches.push(batch) });
  assert.equal(batches.length, 2);
  for (const batch of batches) {
    for (const feature of batch) assert.notEqual(typeof feature.properties.big, 'bigint');
  }
  JSON.stringify(batches); // would throw on a BigInt
  // The second file's value is past the safe range, so the column is strings
  // -- in BOTH batches, including the one handed over before it was seen.
  assert.deepEqual(out.features.map((f) => f.properties.big), ['7', '9007199254740993']);
  assert.deepEqual(batches[0].map((f) => f.properties.big), ['7']);
});

// --- what the budget says it did -------------------------------------------

test('features: a budget-stopped read that drew NOTHING still says it is incomplete', async () => {
  // The one that looked like an empty view and was not: the budget was spent
  // on row groups whose rows all fell outside the box, and `truncated` only
  // counted a budget stop when at least one feature came back. The read then
  // reported `complete: true` with no features and no reason, so the panel
  // said "nothing in this view" about a table most of whose files it had
  // never opened.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, [-100, 0, 100, 50], 80e6), dataEntry('https://h/d/b.parquet', 2, [-100, 0, 100, 50], 80e6)],
    // Every row is far from the view box below, so nothing is drawn.
    rowsFor: () => [[{ geometry: point(90, 45), id: 'far' }]],
    footer: fatFooter([40, 40]), // no statistics: the groups cannot be pruned, only afforded
  });
  const out = await table.features({ bbox: [-1, -1, 1, 1], maxBytes: 32e6 });
  assert.equal(out.features.length, 0);
  assert.equal(out.budgetStopped, true);
  assert.equal(out.complete, false, 'being empty is not the same as being finished');
  assert.equal(out.truncated, true);
  assert.match(out.reason, /nothing in this view/);
  assert.match(out.reason, /the rest was not read/);
  assert.ok(out.counts.filesRead < out.counts.filesSelected, 'and a file was never opened');
});

test('features: a read the ROW limit bounds is not reported as a budget stop', async () => {
  // The plan charged the budget for row groups `clipRanges` then discarded,
  // so a 10-row read of 40 one-row groups reported 32 MB planned and
  // `budgetStopped: true` -- a bytes reason for a read that spent 1 MB.
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 40, null, 40e6)],
    rowsFor: () => pointBatches(10),
    footer: fatFooter(Array.from({ length: 40 }, () => 1)),
  });
  const out = await table.features({ limit: 10 });
  assert.equal(out.features.length, 10);
  assert.equal(out.budgetStopped, false, 'the row limit bound it, not the bytes');
  assert.equal(out.truncated, true, 'and it IS a sample: 10 of 40 rows');
  assert.match(out.reason, /stopped at the limit/);
  assert.ok(out.counts.bytesPlanned <= 11e6, `planned ${(out.counts.bytesPlanned / 1e6).toFixed(1)} MB for 10 of 40 rows`);
  assert.deepEqual(icebird.calls.readDataFile.map((c) => [c.fileRowStart, c.fileRowEnd]), [[0, 10]]);
});

test('features: a file whose footer cannot be read is charged its declared size', async () => {
  // Reading a file WHOLE is what the budget exists to prevent, and a footer
  // that fails transiently is no reason to do it unbudgeted: 554 MB of the
  // unosat table would arrive with nothing charged.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null, 30e6), dataEntry('https://h/d/b.parquet', 2, null, 30e6)],
    rowsFor: () => [[{ geometry: point(1, 2), id: 'a' }]],
    footer: null, // readParquetMetadata throws
  });
  const out = await table.features({ limit: 50, maxBytes: 32e6 });
  assert.equal(out.counts.filesRead, 1, 'the second file would have blown the budget and was not opened');
  assert.equal(out.counts.bytesPlanned, 30e6, "the manifest's declared size is what there is to charge");
  assert.equal(out.budgetStopped, true);
  assert.equal(out.complete, false);
});

test('rowRangesForBbox: a row group whose x bound wraps the antimeridian is kept', async () => {
  // Parquet GeospatialStatistics carry the same convention as a manifest
  // bound: xmin > xmax means the group wraps the dateline. Compared as an
  // ordinary box it reads as its own complement.
  const footer = fakeFooter({ rowsPer: 10, boxes: [[179, -18, -179, -16], [0, 0, 1, 1]] });
  const out = rowRangesForBbox(footer, 'geometry', [178, -19, 180, -15]);
  assert.deepEqual(out.ranges, [[0, 10]], 'the wrapped group is read; the other one really is elsewhere');
});

test('features: a view that crosses the antimeridian prunes by latitude, never by its complement', async () => {
  // `[170, -10, -170, 10]` is a real map view. Compared as `[xmin … xmax]` it
  // is the whole world EXCEPT the view, so the file holding 175E is pruned.
  const { table } = await tableWith({
    dataEntries: [dataEntry('https://h/d/fiji.parquet', 2, [174, -18, 179, -16]), dataEntry('https://h/d/arctic.parquet', 2, [10, 70, 20, 80])],
    rowsFor: () => [[{ geometry: point(175, -17), id: 'a' }]],
  });
  const out = await table.features({ bbox: [170, -20, -170, -10] });
  assert.equal(out.counts.filesPruned, 1, 'the Arctic file is out on latitude alone');
  assert.equal(out.features.length, 1, 'and the file in view was read');
});

test('a v1 table whose current-snapshot-id is -1 reads as an empty table, not a crash', async () => {
  // The spec writes -1 for "this table has no snapshot". It reached
  // `BigInt('-1')` and asked the manifests for a snapshot that cannot exist.
  const { table } = await tableWith({
    metadata: {
      'format-version': 1,
      location: 'https://h/warehouse/t',
      schema: { fields: [{ id: 1, name: 'g', type: 'geometry' }] },
      snapshots: [],
      'current-snapshot-id': -1,
    },
  });
  assert.equal(table.currentSnapshotId, null);
  assert.deepEqual(table.snapshots, []);
  assert.equal(table.rowCount(), null);
  const got = await table.files();
  assert.deepEqual(got.files, []);
  const out = await table.features();
  assert.deepEqual(out.features, []);
  assert.equal(out.snapshotId, null);
});

test('close(): the manifests, the footers and the resolver\'s own bytes all go', async () => {
  const { table, icebird } = await tableWith({
    dataEntries: [dataEntry('https://h/d/a.parquet', 2, null)],
    rowsFor: () => [[{ geometry: point(1, 2), id: 'a' }]],
  });
  await table.features();
  const footers = icebird.calls.footers.length;
  await table.features();
  assert.equal(icebird.calls.footers.length, footers, 'a second read re-uses the footer it already has');
  assert.equal(table.closed, false);
  table.close();
  assert.equal(table.closed, true);
  await table.features();
  assert.ok(icebird.calls.footers.length > footers, 'and after close() it pays for it again');
});
