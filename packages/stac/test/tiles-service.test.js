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
  resolveCogTileset,
  rasterTilesSource,
  preferServerTiles,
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

// --- a single COG the service holds, and the layer swap over it ---------------
//
// The second kind of raster record: not a mosaic over a collection's items,
// but one published file -- a collection's `overview` asset, say -- keyed
// under its OWN href. It is the only kind of record this demo's collections
// actually have (measured against the live index, 2026-12-15: NAIP's
// `overview_national`, and nothing else from the three).

const COG_HREF = 'https://data.example.org/nthh/naip/overviews/national-latest.tif';
const COG_RECORD = { id: 'nthh-data-publications/naip', kind: 'cog', asset_key: 'overview_national', presets: ['natural'] };
const COG_TILEJSON = {
  tilejson: '3.0.0',
  tiles: [`${BASE}/raster/nthh-data-publications/naip/natural/{z}/{x}/{y}.png`],
  minzoom: 0,
  maxzoom: 9,
  bounds: [-180, -85.05112878, 180, 85.05112878],
  tileSize: 256,
  attribution: '',
  'portolan:source': COG_HREF,
};

const cogService = async (overrides = {}) => {
  const prefix = await shardPrefix(COG_HREF);
  return stubFetch({
    [shardUrl(BASE, prefix)]: { by_raster_href: { [COG_HREF]: [COG_RECORD] } },
    [rasterTilejsonUrl(BASE, COG_RECORD.id, 'natural')]: COG_TILEJSON,
    ...overrides,
  });
};

const cogLayer = (url = COG_HREF) => ({
  spec: 'cng-layer/1.0',
  id: 'naip:overview_national',
  title: 'National overview',
  kind: 'cog',
  source: { url },
  bbox: [-125, 24, -66, 50],
  attribution: [{ text: 'USDA NAIP' }],
});

test('resolveCogTileset finds a single-COG record, its preset and its TileJSON', async () => {
  const resolved = await resolveCogTileset(BASE, COG_HREF, { fetch: await cogService() });
  assert.equal(resolved.record.id, COG_RECORD.id);
  assert.equal(resolved.preset, 'natural');
  assert.equal(resolved.fields.maxzoom, 9);
  assert.equal(resolved.fields.tileSize, 256);
  assert.equal(resolved.tilejson, `${BASE}/raster/nthh-data-publications/naip/natural/tilejson.json`);
});

test('resolveCogTileset refuses a document that renders another file, and ignores a mosaic record', async () => {
  const wrong = await resolveCogTileset(BASE, COG_HREF, {
    fetch: await cogService({ [rasterTilejsonUrl(BASE, COG_RECORD.id, 'natural')]: { ...COG_TILEJSON, 'portolan:source': 'https://data.example.org/else.tif' } }),
  });
  assert.equal(wrong, null);
  const prefix = await shardPrefix(COG_HREF);
  const mosaicOnly = stubFetch({ [shardUrl(BASE, prefix)]: { by_raster_href: { [COG_HREF]: [{ id: 'x', kind: 'cog-mosaic', presets: ['natural'] }] } } });
  assert.equal(await resolveCogTileset(BASE, COG_HREF, { fetch: mosaicOnly }), null);
});

test('rasterTilesSource carries the fields a MapLibre raster source needs, and drops an empty credit', () => {
  const source = rasterTilesSource({ tiles: ['https://t/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 0, maxzoom: 9, bounds: [-1, -2, 3, 4], attribution: '' });
  assert.deepEqual(source, { tiles: ['https://t/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 0, maxzoom: 9, bounds: [-1, -2, 3, 4] });
  assert.equal(rasterTilesSource({ tiles: ['https://t/{z}/{x}/{y}.png'], tileSize: 256, attribution: 'NAIP' }).attribution, 'NAIP');
});

test('preferServerTiles turns a held COG into a raster-tiles layer and keeps everything else', async () => {
  const scenes = { spec: 'cng-layer/1.0', id: 'naip', kind: 'scenes', source: { collectionUrl: 'https://data.example.org/naip/collection.json', items: { kind: 'parquet', url: 'https://data.example.org/naip/items.parquet' } }, attribution: [] };
  const other = cogLayer('https://data.example.org/naip/not-indexed.tif');
  const { layers, moved, kept } = await preferServerTiles([scenes, cogLayer(), { ...other, id: 'naip:other' }], { tilesService: BASE, fetch: await cogService() });
  assert.deepEqual(layers.map((l) => l.kind), ['scenes', 'raster-tiles', 'cog']);
  // Everything but how it is drawn is kept: id, title, extent, credit.
  assert.equal(layers[1].id, 'naip:overview_national');
  assert.equal(layers[1].title, 'National overview');
  assert.deepEqual(layers[1].bbox, [-125, 24, -66, 50]);
  assert.equal(layers[1].attribution[0].text, 'USDA NAIP');
  assert.deepEqual(layers[1].source.tiles, COG_TILEJSON.tiles);
  assert.equal(layers[1].source.maxzoom, 9);
  assert.deepEqual(moved.map((m) => [m.id, m.tilesetId, m.preset]), [['naip:overview_national', COG_RECORD.id, 'natural']]);
  assert.deepEqual(kept.map((k) => k.id), ['naip:other']);
});

test('preferServerTiles never takes a layer away: no service, an empty index and a dead service all pass through', async () => {
  const layers = [cogLayer()];
  const none = await preferServerTiles(layers, {});
  assert.deepEqual(none.layers, layers);
  assert.deepEqual(none.moved, []);
  assert.deepEqual(none.kept.map((k) => k.url), [COG_HREF]);

  const empty = await preferServerTiles(layers, { tilesService: BASE, fetch: stubFetch({}) });
  assert.equal(empty.layers[0].kind, 'cog');
  assert.deepEqual(empty.moved, []);

  const dead = await preferServerTiles(layers, {
    tilesService: BASE,
    fetch: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(dead.layers[0].kind, 'cog');
  assert.deepEqual(dead.moved, []);
});
