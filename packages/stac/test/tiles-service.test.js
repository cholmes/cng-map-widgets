// The tiles service's raster branch, as this package reads it.
//
// The contract is tiles.portolan-sdi.org's docs/contracts.md §8/§18 (issues
// #36 G4, #41). The stubs below are the documents that contract specifies,
// and the checks are the ones portolan-browser's `tileServer.js` makes too --
// deliberately, because two clients of one contract that disagree about what
// is usable is the bug this file exists to prevent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shardPrefix,
  shardUrl,
  lookupUrl,
  rasterTilejsonUrl,
  resolveRasterRecords,
  rasterTilejsonFields,
  rasterPreset,
  resolveMosaicTileset,
} from '../src/tiles-service.js';

const BASE = 'https://tiles.example.org';
const MIRROR = 'https://data.example.org/ftw/raster/2024/items.parquet';

const RECORD = { id: 'ftw/raster-2024/mosaic/data', kind: 'cog-mosaic', asset_key: 'data', presets: ['natural', 'field'] };

const TILEJSON = {
  tilejson: '3.0.0',
  name: 'ftw/raster-2024/mosaic/data',
  tiles: [`${BASE}/raster/ftw/raster-2024/mosaic/data/natural/{z}/{x}/{y}.png`],
  minzoom: 0,
  maxzoom: 16,
  bounds: [-180, -56, 180, 81],
  center: [0, 12, 3],
  tileSize: 256,
  attribution: 'Fields of the World',
  scheme: 'xyz',
  'portolan:source': MIRROR,
};

/** A fetch that serves a fixed map of URL -> document, and records what was asked for. */
function stubFetch(docs) {
  const asked = [];
  const impl = async (url) => {
    asked.push(String(url));
    const doc = docs[String(url)];
    if (doc === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => doc };
  };
  impl.asked = asked;
  return impl;
}

test('a shard prefix is the first two hex characters of the SHA-256 of the href', async () => {
  const prefix = await shardPrefix(MIRROR);
  // Not a hard-coded digest: the point is the SHAPE and that it is stable,
  // since the service's own sharding is what has to agree.
  assert.match(prefix, /^[0-9a-f]{2}$/);
  assert.equal(await shardPrefix(MIRROR), prefix);
  assert.notEqual(await shardPrefix(`${MIRROR}?x`), undefined);
  assert.equal(shardUrl(`${BASE}/`, prefix), `${BASE}/lookup/${prefix}.json`);
  assert.equal(lookupUrl(`${BASE}//`), `${BASE}/lookup.json`);
  // The id's own slashes are path segments, not characters to encode: the
  // service's raster ids are `{catalog}/{collection}/mosaic/{asset}/{slice}`.
  assert.equal(rasterTilejsonUrl(BASE, 'cat/coll/mosaic/data/2024', 'natural'), `${BASE}/raster/cat/coll/mosaic/data/2024/natural/tilejson.json`);
});

test('one shard fetch resolves the record: the whole index is not read', async () => {
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({ [shardUrl(BASE, prefix)]: { schema: 1, by_href: {}, by_raster_href: { [MIRROR]: [RECORD] } } });
  const records = await resolveRasterRecords(BASE, MIRROR, { fetch: fetchImpl });
  assert.deepEqual(records, [{ id: RECORD.id, kind: 'cog-mosaic', presets: ['natural', 'field'], assetKey: 'data' }]);
  assert.deepEqual(fetchImpl.asked, [shardUrl(BASE, prefix)]);
});

test('a loaded shard is authoritative for its prefix, even when it lists nothing', async () => {
  // An href a loaded shard does not list is an href the service does not
  // hold; reading the whole national-scale index to check would answer the
  // same and cost megabytes.
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({ [shardUrl(BASE, prefix)]: { schema: 1, by_href: {}, by_raster_href: {} } });
  assert.deepEqual(await resolveRasterRecords(BASE, MIRROR, { fetch: fetchImpl }), []);
  assert.deepEqual(fetchImpl.asked, [shardUrl(BASE, prefix)]);
});

test('a shard with no raster branch at all is a service older than it, and also empty', async () => {
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({ [shardUrl(BASE, prefix)]: { schema: 1, by_href: { x: ['y'] } } });
  assert.deepEqual(await resolveRasterRecords(BASE, MIRROR, { fetch: fetchImpl }), []);
  assert.deepEqual(fetchImpl.asked, [shardUrl(BASE, prefix)]);
});

test('no shard: the whole lookup document is the fallback', async () => {
  const fetchImpl = stubFetch({ [lookupUrl(BASE)]: { schema: 1, by_raster_href: { [MIRROR]: [RECORD] } } });
  const records = await resolveRasterRecords(BASE, MIRROR, { fetch: fetchImpl });
  assert.equal(records.length, 1);
  assert.equal(fetchImpl.asked.includes(lookupUrl(BASE)), true);
});

test('a record with no preset resolves to nothing: there is no tile route without one', async () => {
  const fetchImpl = stubFetch({ [lookupUrl(BASE)]: { by_raster_href: { [MIRROR]: [{ ...RECORD, presets: [] }, { id: '', kind: 'cog-mosaic', presets: ['a'] }, { id: 'x', kind: 'zarr-v3', presets: ['a'] }] } } });
  assert.deepEqual(await resolveRasterRecords(BASE, MIRROR, { fetch: fetchImpl }), []);
});

test('an unreachable service is one fewer tier, not an error', async () => {
  const throwing = async () => {
    throw new TypeError('Failed to fetch');
  };
  assert.deepEqual(await resolveRasterRecords(BASE, MIRROR, { fetch: throwing }), []);
  assert.deepEqual(await resolveRasterRecords(BASE, MIRROR, { fetch: stubFetch({}) }), []);
  assert.deepEqual(await resolveRasterRecords('', MIRROR, { fetch: stubFetch({}) }), []);
});

test('the TileJSON fields are what a MapLibre raster source needs, and nothing more', () => {
  const fields = rasterTilejsonFields(TILEJSON);
  assert.deepEqual(fields, {
    tiles: TILEJSON.tiles,
    tileSize: 256,
    minzoom: 0,
    maxzoom: 16,
    bounds: [-180, -56, 180, 81],
    attribution: 'Fields of the World',
    source: MIRROR,
  });
  // 256 is stated rather than left out: MapLibre's own default is 512, and a
  // missing tileSize would draw every tile at half scale.
  assert.equal(rasterTilejsonFields({ tiles: ['https://x/{z}/{x}/{y}.png'] }).tileSize, 256);
});

test('a vector TileJSON is refused on the raster route, and vice versa', () => {
  // Drawing one as the other asks for `.png` tiles of an `.mvt` route.
  assert.equal(rasterTilejsonFields({ ...TILEJSON, vector_layers: [{ id: 'a' }] }), null);
  assert.equal(rasterTilejsonFields({ ...TILEJSON, tiles: [] }), null);
  assert.equal(rasterTilejsonFields({ ...TILEJSON, tiles: undefined }), null);
  assert.equal(rasterTilejsonFields(null), null);
  assert.equal(rasterTilejsonFields('a document'), null);
});

test('resolveMosaicTileset: the record, the preset and the document, end to end', async () => {
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({
    [shardUrl(BASE, prefix)]: { by_raster_href: { [MIRROR]: [RECORD] } },
    [rasterTilejsonUrl(BASE, RECORD.id, 'natural')]: TILEJSON,
  });
  const resolved = await resolveMosaicTileset(BASE, MIRROR, { assetKey: 'data', fetch: fetchImpl });
  assert.equal(resolved.record.id, RECORD.id);
  assert.equal(resolved.preset, 'natural'); // the first, which the service lists in the order it means them tried
  assert.equal(resolved.fields.maxzoom, 16);
  assert.equal(resolved.tilejson, rasterTilejsonUrl(BASE, RECORD.id, 'natural'));
});

test('portolan:source must equal the href the record was resolved under', async () => {
  // The service documents its ids as sticky rather than derivable, so a stale
  // shard can name a tileset that has since been rebuilt from a different
  // asset. Drawing it would put another publisher's pixels on this map under
  // this collection's attribution.
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({
    [shardUrl(BASE, prefix)]: { by_raster_href: { [MIRROR]: [RECORD] } },
    [rasterTilejsonUrl(BASE, RECORD.id, 'natural')]: { ...TILEJSON, 'portolan:source': 'https://data.example.org/somebody/else.parquet' },
  });
  assert.equal(await resolveMosaicTileset(BASE, MIRROR, { fetch: fetchImpl }), null);
});

test('a mosaic of another item asset is not this asset\'s mosaic', async () => {
  // One item mirror carries one mosaic per COG item asset key.
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({
    [shardUrl(BASE, prefix)]: { by_raster_href: { [MIRROR]: [{ ...RECORD, asset_key: 'nir' }] } },
    [rasterTilejsonUrl(BASE, RECORD.id, 'natural')]: TILEJSON,
  });
  assert.equal(await resolveMosaicTileset(BASE, MIRROR, { assetKey: 'data', fetch: fetchImpl }), null);
  // A record with no asset_key at all is accepted for any asset: the service
  // omits the field rather than writing null, and for a one-asset collection
  // there is nothing to disambiguate.
  const anon = stubFetch({
    [shardUrl(BASE, prefix)]: { by_raster_href: { [MIRROR]: [{ id: RECORD.id, kind: 'cog-mosaic', presets: ['natural'] }] } },
    [rasterTilejsonUrl(BASE, RECORD.id, 'natural')]: TILEJSON,
  });
  assert.notEqual(await resolveMosaicTileset(BASE, MIRROR, { assetKey: 'data', fetch: anon }), null);
});

test('a single-dataset COG record is not a mosaic', async () => {
  const prefix = await shardPrefix(MIRROR);
  const fetchImpl = stubFetch({ [shardUrl(BASE, prefix)]: { by_raster_href: { [MIRROR]: [{ id: 'x', kind: 'cog', presets: ['natural'] }] } } });
  assert.equal(await resolveMosaicTileset(BASE, MIRROR, { fetch: fetchImpl }), null);
});

test('rasterPreset honours a choice the record offers, and only that', () => {
  assert.equal(rasterPreset({ presets: ['a', 'b'] }, 'b'), 'b');
  assert.equal(rasterPreset({ presets: ['a', 'b'] }, 'c'), 'a');
  assert.equal(rasterPreset({ presets: ['a'] }), 'a');
  assert.equal(rasterPreset({ presets: [] }), null);
  assert.equal(rasterPreset(null), null);
});
