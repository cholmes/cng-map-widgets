import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateLayerSpec } from '@cngeo/spec';
import { ICEBERG_MEDIA_TYPE, icebergAssetOf, icebergLayerSource, isIcebergAsset, openIcebergFromCollection } from '../src/iceberg-asset.js';
import { layersFromCollection } from '../src/layers-from-collection.js';

// The Portolan STAC Iceberg extension puts the table's metadata.json in an
// asset and the facts about it in `iceberg:` fields, which it allows on the
// asset OR the collection. Nothing here fetches anything: this module is run
// over thousands of collections by `layersFromCollection`, so it has to stay
// as cheap as a string test.

const BASE = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/snapshots_basic/collection.json';
const META = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/warehouse/fixtures/snapshots_basic/metadata/v4.metadata.json';

/** A collection shaped like the live fixtures, with the pieces a test wants replaced. */
function collection(patch = {}, assetPatch = {}) {
  return {
    type: 'Collection',
    stac_version: '1.1.0',
    id: 'snapshots_basic',
    title: 'Three append snapshots, no schema evolution',
    description: '20,000 dam points.',
    license: 'other',
    extent: { spatial: { bbox: [[-174.197, 17.978, -66.48, 71.266]] } },
    'iceberg:catalog_type': 'static',
    'iceberg:table_id': 'fixtures.snapshots_basic',
    'iceberg:metadata_location': META,
    'iceberg:format_version': 3,
    'iceberg:current_snapshot_id': '2423705212070091269',
    'table:primary_geometry': 'geometry',
    'table:row_count': 20000,
    'table:columns': [
      { name: 'id', type: 'string' },
      { name: 'feature_name', type: 'string' },
      { name: 'geometry', type: 'geometry' },
    ],
    links: [],
    ...patch,
    assets: patch.assets ?? {
      iceberg: { href: META, type: ICEBERG_MEDIA_TYPE, title: 'Iceberg v3 table metadata', roles: ['data', 'metadata'], ...assetPatch },
    },
  };
}

// --- isIcebergAsset --------------------------------------------------------

for (const [name, asset, expected] of [
  ['the extension media type', { href: META, type: ICEBERG_MEDIA_TYPE }, true],
  ['a parameterised media type', { href: META, type: `${ICEBERG_MEDIA_TYPE}; version=3` }, true],
  ['an uppercase media type', { href: META, type: 'APPLICATION/VND.APACHE.ICEBERG+JSON' }, true],
  // Every Iceberg writer names the file `*.metadata.json`, so an untyped
  // asset is still recognisable -- and many catalogues publish exactly that.
  ['an untyped .metadata.json', { href: META }, true],
  ['a gzipped metadata file', { href: 'https://h/t/metadata/v4.metadata.json.gz', type: 'application/gzip' }, true],
  ['a metadata href with a query string', { href: 'https://h/t/metadata/v4.metadata.json?v=2' }, true],
  ['a metadata href with a fragment', { href: 'https://h/t/metadata/v4.metadata.json#top' }, true],
  ['an s3 metadata href', { href: 's3://bucket/t/metadata/v4.metadata.json' }, true],
  ['plain JSON that is not an Iceberg table', { href: 'https://h/t/collection.json', type: 'application/json' }, false],
  ['a parquet asset', { href: 'https://h/t/part-0.parquet', type: 'application/vnd.apache.parquet' }, false],
  ['something named metadata but not .metadata.json', { href: 'https://h/t/metadata.json' }, false],
  ['no asset at all', undefined, false],
  ['an array', [], false],
  ['an asset with no href', { type: 'application/json' }, false],
]) {
  test(`isIcebergAsset: ${name} -> ${expected}`, () => {
    assert.equal(isIcebergAsset(asset), expected);
  });
}

// --- icebergAssetOf --------------------------------------------------------

test('icebergAssetOf: everything the extension declares, from a live-shaped collection', () => {
  const asset = icebergAssetOf(collection(), { baseUrl: BASE });
  assert.equal(asset.key, 'iceberg');
  assert.equal(asset.url, META);
  assert.equal(asset.snapshotId, '2423705212070091269');
  assert.equal(asset.geometryColumn, 'geometry');
  assert.equal(asset.rowCount, 20000);
  assert.equal(asset.formatVersion, 3);
  assert.equal(asset.tableId, 'fixtures.snapshots_basic');
  assert.equal(asset.catalogType, 'static');
  // The geometry column is not offered as a property: it is the geometry.
  assert.deepEqual(asset.fields, ['id', 'feature_name']);
});

test('icebergAssetOf: a relative href resolves against the collection\'s own URL', () => {
  // Portolan collections publish relative hrefs, so without baseUrl a layer
  // would carry an address nothing can fetch.
  const asset = icebergAssetOf(collection({}, { href: './warehouse/t/metadata/v1.metadata.json' }), { baseUrl: BASE });
  assert.equal(asset.url, 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/snapshots_basic/warehouse/t/metadata/v1.metadata.json');
});

test('icebergAssetOf: the href wins over iceberg:metadata_location', () => {
  // The extension defines the href AS the metadata.json; the location field
  // records where the table thinks it lives, which may be an s3 address.
  const asset = icebergAssetOf(
    collection({ 'iceberg:metadata_location': 'https://elsewhere.example/t/metadata/v9.metadata.json' }, { href: META }),
    { baseUrl: BASE },
  );
  assert.equal(asset.url, META);
});

test('icebergAssetOf: an s3 href falls back to an http metadata_location', () => {
  const asset = icebergAssetOf(collection({}, { href: 's3://bucket/t/metadata/v4.metadata.json' }), { baseUrl: BASE });
  assert.equal(asset.url, META, 'the location field is what a browser can actually fetch');
  assert.equal(asset.raw, 's3://bucket/t/metadata/v4.metadata.json', 'and the published href is kept for a message');
});

test('icebergAssetOf: an s3 href with no fetchable location is no table at all', () => {
  // Returning null (rather than an address that 404s on every read) is what
  // lets layersFromCollection report `unsupported` with a reason.
  const asset = icebergAssetOf(
    collection({ 'iceberg:metadata_location': 's3://bucket/t/metadata/v4.metadata.json' }, { href: 's3://bucket/t/metadata/v4.metadata.json' }),
    { baseUrl: BASE },
  );
  assert.equal(asset, null);
});

test('icebergAssetOf: a relative metadata_location is not guessed at', () => {
  // An asset carries no base of its own, and guessing one would address the
  // wrong host as readily as the right one.
  const asset = icebergAssetOf(
    collection({ 'iceberg:metadata_location': './metadata/v4.metadata.json' }, { href: 's3://bucket/t/metadata/v4.metadata.json' }),
    { baseUrl: BASE },
  );
  assert.equal(asset, null);
});

for (const [name, value, expected] of [
  ['a string of digits', '2423705212070091269', '2423705212070091269'],
  ['a safe integer', 4165310863967321, '4165310863967321'],
  ['a BigInt', 2423705212070091269n, '2423705212070091269'],
  ['a padded string', '  123  ', '123'],
  ['`latest`', 'latest', null],
  ['a float', 1.5, null],
  ['null', null, null],
  ['a negative string', '-5', null],
  ['a negative number', -1, null],
  // The one that matters: a 64-bit id a JSON.parse already rounded. It IS an
  // integer, and it is not the table's snapshot -- stringifying it pins the
  // layer to a snapshot nothing has, which `resolveSnapshotId` then silently
  // swaps for the current one while the spec claims a pin.
  ['an integer past the safe range', 7026158470797148354, null],
  ['a BigInt past the safe range', 7026158470797148354n, '7026158470797148354'],
]) {
  test(`icebergAssetOf: a snapshot id given as ${name}`, () => {
    // 64-bit ids do not survive a JSON round trip as doubles, so the id is
    // always carried as a string of digits -- or not at all.
    const asset = icebergAssetOf(collection({ 'iceberg:current_snapshot_id': value }), { baseUrl: BASE });
    assert.equal(asset.snapshotId, expected);
  });
}

test('icebergAssetOf: an iceberg: field on the asset beats the collection\'s', () => {
  // The extension allows the fields at both levels; the asset is the more
  // specific statement.
  const asset = icebergAssetOf(
    collection({ 'iceberg:current_snapshot_id': '111', 'iceberg:table_id': 'from.collection' }, { 'iceberg:current_snapshot_id': '222', 'iceberg:table_id': 'from.asset' }),
    { baseUrl: BASE },
  );
  assert.equal(asset.snapshotId, '222');
  assert.equal(asset.tableId, 'from.asset');
});

test('icebergAssetOf: a collection with no Iceberg asset, and a non-collection, are both null', () => {
  assert.equal(icebergAssetOf(collection({ assets: { data: { href: 'https://h/t.parquet', type: 'application/vnd.apache.parquet' } } }), { baseUrl: BASE }), null);
  assert.equal(icebergAssetOf(collection({ assets: {} }), { baseUrl: BASE }), null);
  assert.equal(icebergAssetOf(null, { baseUrl: BASE }), null);
  assert.equal(icebergAssetOf('not a collection', { baseUrl: BASE }), null);
});

test('icebergAssetOf: counts and versions that are not numbers come back null', () => {
  const asset = icebergAssetOf(collection({ 'table:row_count': 'lots', 'iceberg:format_version': 'three' }), { baseUrl: BASE });
  assert.equal(asset.rowCount, null);
  assert.equal(asset.formatVersion, null);
});

test('icebergAssetOf: a collection with no table:columns offers no fields', () => {
  const asset = icebergAssetOf(collection({ 'table:columns': undefined }), { baseUrl: BASE });
  assert.deepEqual(asset.fields, []);
});

// --- icebergLayerSource ----------------------------------------------------

test('icebergLayerSource: the source a LayerSpec carries', () => {
  const got = icebergLayerSource(collection(), { baseUrl: BASE });
  assert.equal(got.key, 'iceberg');
  assert.deepEqual(got.source, {
    url: META,
    snapshotId: '2423705212070091269',
    geometryColumn: 'geometry',
    fields: ['id', 'feature_name'],
    rowCount: 20000,
    tableId: 'fixtures.snapshots_basic',
  });
});

test('icebergLayerSource: a table with nothing declared but its URL', () => {
  // All of it is optional: a bare `{ url }` draws the current snapshot.
  const bare = {
    type: 'Collection',
    id: 't',
    assets: { iceberg: { href: META, type: ICEBERG_MEDIA_TYPE } },
  };
  assert.deepEqual(icebergLayerSource(bare, { baseUrl: BASE }).source, { url: META });
});

test('icebergLayerSource: no readable table is null, not an empty source', () => {
  assert.equal(icebergLayerSource(collection({ assets: {} }), { baseUrl: BASE }), null);
});

// --- openIcebergFromCollection --------------------------------------------

test('openIcebergFromCollection: a collection with no readable table is refused before any fetch', async () => {
  await assert.rejects(
    () => openIcebergFromCollection(collection({ assets: {} }), { baseUrl: BASE }),
    (err) => {
      assert.equal(err.code, 'ICEBERG_INVALID_URL');
      assert.equal(err.retryable, false);
      assert.equal(err.context.collection, 'snapshots_basic');
      return true;
    },
  );
});

// --- layersFromCollection, the iceberg rule --------------------------------
// The rule is new, so its cases live here beside the asset reading it uses
// rather than in that function's own (fixture-driven) test file.

/** Every spec the function returns must already be a valid, normalised LayerSpec. */
function layers(doc, baseUrl = BASE) {
  const out = layersFromCollection(doc, { baseUrl });
  for (const spec of out) assert.deepEqual(validateLayerSpec(spec), spec);
  return out;
}

test('a collection whose only asset is an Iceberg table gives one iceberg layer, carrying the collection\'s identity', () => {
  const out = layers(collection());
  assert.equal(out.length, 1);
  const [spec] = out;
  assert.equal(spec.kind, 'iceberg');
  assert.equal(spec.id, 'snapshots_basic', 'the first layer IS the collection');
  assert.equal(spec.title, 'Three append snapshots, no schema evolution');
  assert.equal(spec.source.url, META);
  assert.equal(spec.source.snapshotId, '2423705212070091269');
  assert.deepEqual(spec.bbox, [-174.197, 17.978, -66.48, 71.266]);
});

test('a collection with tiles AND a table draws from the tiles first, and offers the table beside them', () => {
  // Tiles are one request at every zoom; the table is the live rows, a
  // sample, and the snapshot history. Both are useful, in that order.
  const out = layers(
    collection({
      assets: {
        tiles: { href: './t.pmtiles', type: 'application/vnd.pmtiles', roles: ['data'] },
        iceberg: { href: META, type: ICEBERG_MEDIA_TYPE, roles: ['data'] },
      },
    }),
  );
  assert.deepEqual(out.map((s) => s.kind), ['pmtiles-vector', 'iceberg']);
  assert.equal(out[0].id, 'snapshots_basic');
  assert.equal(out[1].id, 'snapshots_basic:iceberg', 'a further layer is a named part of the collection');
  assert.equal(out[1].source.url, META);
});

test('a collection whose Iceberg table is only at s3:// is unsupported, and the reason names the address', () => {
  const s3 = 's3://bucket/fixtures/snapshots_basic/metadata/v4.metadata.json';
  const out = layers(
    collection({
      'iceberg:metadata_location': s3,
      assets: { iceberg: { href: s3, type: ICEBERG_MEDIA_TYPE, roles: ['data'] } },
    }),
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'unsupported');
  assert.match(out[0].source.reason, /not reachable over http\(s\)/);
  assert.match(out[0].source.reason, /s3:\/\/bucket/, 'a user has to be told WHICH address cannot be fetched');
});

test('an untyped *.metadata.json asset is enough to make an iceberg layer', () => {
  const out = layers(collection({ assets: { iceberg: { href: META } } }));
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'iceberg');
});

test('a collection with a parquet data asset and no table is still judged on the parquet alone', () => {
  // The iceberg rule must not change what a non-Iceberg collection resolves
  // to: this one has declared columns and a geometry, so it stays the
  // "spatial GeoParquet with no tiles" case.
  const out = layers(collection({ assets: { data: { href: './part-0.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] } } }));
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'unsupported');
  assert.match(out[0].source.reason, /Spatial GeoParquet/);
});
