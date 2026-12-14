// The tier ladder: which tiers a collection gets, at which zooms, and why.
//
// Every case below is one of the five catalog classes in the seamless-raster
// plan's §2 table, because that table is what the rules were chosen to serve.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { seamlessTiers, tiersAtZoom, showingAt, zoomFromGsd } from '../src/seamless.js';
import { shardUrl, shardPrefix, rasterTilejsonUrl } from '../src/tiles-service.js';

const read = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const ftw = read('ftw-raster-2024.collection.json');
const naip = read('naip.collection.json');
const s2 = read('sentinel-2-c1-l2a.collection.json');
const FTW_URL = 'https://data.source.coop/ftw/global-data-2e/raster/2024/collection.json';
const FTW_MIRROR = 'https://data.source.coop/ftw/global-data-2e/raster/2024/items.parquet';
const SERVICE = 'https://tiles.example.org';

const tierNames = (plan) => plan.tiers.map((t) => t.tier);
const tier = (plan, name) => plan.tiers.find((t) => t.tier === name);
const reasonFor = (plan, name) => plan.skipped.find((s) => s.tier === name)?.reason;

function stubFetch(docs) {
  return async (url) => {
    const doc = docs[String(url)];
    if (doc === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => doc };
  };
}

/** A tiles service that holds a wall-to-wall mosaic of FTW's mirror. */
async function ftwService(overrides = {}) {
  const prefix = await shardPrefix(FTW_MIRROR);
  const id = 'ftw/raster-2024/mosaic/data';
  return stubFetch({
    [shardUrl(SERVICE, prefix)]: { by_raster_href: { [FTW_MIRROR]: [{ id, kind: 'cog-mosaic', asset_key: 'data', presets: ['natural'] }] } },
    [rasterTilejsonUrl(SERVICE, id, 'natural')]: {
      tilejson: '3.0.0',
      tiles: [`${SERVICE}/raster/x/natural/{z}/{x}/{y}.png`],
      // What the contract says for a mosaic with an overview fallback: z0 is
      // genuinely served (from a different dataset) and maxzoom is the
      // GSD-derived ceiling rather than a flat 22.
      minzoom: 0,
      maxzoom: 16,
      bounds: [-180, -56, 180, 81],
      tileSize: 256,
      attribution: 'Fields of the World',
      'portolan:source': FTW_MIRROR,
      ...overrides,
    },
  });
}

test('zoomFromGsd is the tiles service\'s own formula', () => {
  // `probe.zoom_from_gsd`: circumference · cos(latitude) / (256 · 2**zoom).
  // FTW's items are 2.5 m, which is z16 at the equator.
  assert.equal(zoomFromGsd(2.5), 16);
  assert.equal(zoomFromGsd(0.6), 18);
  // A metre gsd resolves one zoom earlier the further from the equator (the
  // contract's own example: 30 cm at 38.6 N).
  assert.equal(zoomFromGsd(0.3, { latitude: 38.6 }), 19);
  assert.equal(zoomFromGsd(0), null);
  assert.equal(zoomFromGsd('nonsense'), null);
});

test('FTW + a server mosaic over wall-to-wall items IS the whole ladder', async () => {
  // The single most important consequence of the design: for this class the
  // client's job is to get out of the way. One MapLibre raster source,
  // z0 -> the GSD ceiling, and the service renders the overview below the
  // item-index floor itself.
  const wall = { ...ftw, 'mosaic:assets': ['data'], 'mosaic:overlap': false, 'mosaic:slice': 2024, 'mosaic:series': 'ftw', 'mosaic:slice_type': 'integer' };
  const plan = await seamlessTiers(wall, { baseUrl: FTW_URL, tilesService: SERVICE, fetch: await ftwService() });
  assert.equal(plan.seamless, true);
  assert.deepEqual(tierNames(plan), ['mosaic']);
  const mosaic = tier(plan, 'mosaic');
  assert.equal(mosaic.spec.kind, 'raster-tiles');
  assert.equal(mosaic.spec.source.tiles.length, 1);
  assert.equal(mosaic.spec.source.tileSize, 256);
  assert.deepEqual([mosaic.minzoom, mosaic.maxzoom], [0, 16]);
  // And the ladder says, in words, what it is NOT doing and why.
  assert.match(reasonFor(plan, 'overview'), /renders the overview itself/);
  assert.match(reasonFor(plan, 'items'), /native resolution/);
});

test('the same collection with no tiles service falls to the overview ladder', async () => {
  // FTW today: the mosaic is not published yet (W2.3 of the plan), so this is
  // the path the example exercises.
  const plan = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  assert.equal(plan.seamless, false);
  assert.deepEqual(tierNames(plan), ['overview', 'footprints', 'items']);
  assert.equal(reasonFor(plan, 'mosaic'), 'no tiles service was given');

  // (b) the overview COG, from the `overview`-role asset, client-side.
  const overview = tier(plan, 'overview');
  assert.equal(overview.spec.kind, 'cog');
  assert.equal(overview.spec.source.url, 'https://data.source.coop/ftw/global-data-2e/raster/2024/overview.tif');
  assert.equal(overview.minzoom, 0);

  // (c) footprints from the item mirror -- the collection publishes no
  // footprint PMTiles, which is the second rung of the fallback.
  const footprints = tier(plan, 'footprints');
  assert.equal(footprints.source, 'mirror');
  assert.equal(footprints.items.url, FTW_MIRROR);
  assert.equal(footprints.budget.maxRowGroups, 64);

  // (d) the items' own COGs, under the existing cap, from the item asset the
  // collection declares.
  const items = tier(plan, 'items');
  assert.equal(items.maxItems, 16);
  assert.equal(items.asset, 'data');
});

test('the zoom ladder comes from the items\' own resolution', async () => {
  const plan = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  // 2.5 m per pixel (its `raster:spatial_resolution`), mid-latitude of the
  // collection's own extent.
  assert.equal(plan.zooms.native, 16);
  // Six levels below native is where a single-file overview of a whole
  // collection runs out: FTW's is 262,144 px wide, i.e. its own native z10.
  assert.equal(plan.zooms.item, 10);
  assert.equal(tier(plan, 'overview').maxzoom, 10);
  assert.equal(tier(plan, 'items').minzoom, 10);
  // One zoom of overlap, so the switch never shows a blank frame.
  assert.deepEqual(tiersAtZoom(plan, 10).map((t) => t.tier), ['overview', 'footprints', 'items']);
  assert.deepEqual(tiersAtZoom(plan, 11).map((t) => t.tier), ['footprints', 'items']);
  assert.deepEqual(tiersAtZoom(plan, 3).map((t) => t.tier), ['overview']);
});

test('a host that has read the overview\'s header gets the exact threshold', async () => {
  const plan = await seamlessTiers(ftw, { baseUrl: FTW_URL, overviewZoom: 10 });
  assert.equal(plan.zooms.item, 11);
  assert.equal(tier(plan, 'items').minzoom, 11);
  // And an outright override wins over both.
  assert.equal((await seamlessTiers(ftw, { baseUrl: FTW_URL, itemZoom: 14 })).zooms.item, 14);
});

test('with no overview, footprints are the low-zoom tier and start at z0', async () => {
  // "The fallback is a first-class experience, not an error state."
  const noOverview = { ...ftw, assets: { mirror: ftw.assets.mirror, thumbnail: ftw.assets.thumbnail } };
  const plan = await seamlessTiers(noOverview, { baseUrl: FTW_URL });
  assert.deepEqual(tierNames(plan), ['footprints', 'items']);
  assert.equal(tier(plan, 'footprints').minzoom, 0);
  assert.equal(reasonFor(plan, 'overview'), 'the collection publishes no overview COG');
  // With an overview under them, footprints are an index to the source data
  // and belong near the zoom it appears at.
  const withOverview = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  assert.equal(tier(withOverview, 'footprints').minzoom, 7);
});

test('a thumbnail is never mistaken for an overview', async () => {
  const noOverview = { ...ftw, assets: { mirror: ftw.assets.mirror, thumbnail: ftw.assets.thumbnail } };
  const plan = await seamlessTiers(noOverview, { baseUrl: FTW_URL });
  assert.equal(tier(plan, 'overview'), undefined);
});

test('a per-slice overview asset is preferred for the slice being shown', async () => {
  const sliced = {
    ...ftw,
    'mosaic:slice_property': 'year',
    'mosaic:slice_type': 'integer',
    summaries: { ...ftw.summaries, year: [2023, 2024] },
    'mosaic:default': { slice: 'latest' },
    assets: {
      ...ftw.assets,
      'overview-2023': { ...ftw.assets.overview, href: './overview-2023.tif', 'mosaic:slice': 2023 },
      'overview-2024': { ...ftw.assets.overview, href: './overview-2024.tif', 'mosaic:slice': 2024 },
    },
  };
  const plan = await seamlessTiers(sliced, { baseUrl: FTW_URL });
  assert.equal(plan.selection.slice, 2024);
  assert.match(tier(plan, 'overview').spec.source.url, /overview-2024\.tif$/);
  assert.match(tier(plan, 'overview').why, /^the collection’s per-slice overview asset/);
  // And an explicit slice choice moves it.
  const older = await seamlessTiers(sliced, { baseUrl: FTW_URL, slice: 2023 });
  assert.match(tier(older, 'overview').spec.source.url, /overview-2023\.tif$/);
});

test('NAIP as published today: an overview, a mirror, and NO item tier -- for the stated reason', () => {
  // The plan's §2 table calls NAIP's mirror role wrong (`data`, found only
  // under the key `quads`) and the collection declares no `item_assets` at
  // all, which is exactly what its W4 metadata PR adds. So the ladder gets
  // the first three rungs and says, by name, why it cannot get the fourth:
  // there is no way to know which item asset holds the pixels. That is the
  // whole argument for `mosaic:assets` existing, and it should be visible
  // here rather than guessed around.
  return seamlessTiers(naip, { baseUrl: 'https://nthh.github.io/data-publications/naip/collection.json' }).then((plan) => {
    assert.deepEqual(tierNames(plan), ['overview', 'footprints']);
    assert.equal(tier(plan, 'footprints').source, 'mirror');
    assert.match(reasonFor(plan, 'items'), /no item asset key is declared/);
    // With the extension's one field, it does.
    return seamlessTiers({ ...naip, 'mosaic:assets': ['image'] }, { baseUrl: 'https://nthh.github.io/data-publications/naip/collection.json' }).then((fixed) => {
      assert.deepEqual(tierNames(fixed), ['overview', 'footprints', 'items']);
      assert.equal(tier(fixed, 'items').asset, 'image');
    });
  });
});

test('Sentinel-2: no overview, no mirror asset, partitioned items', async () => {
  // The class the plan marks "no server mosaic, by design" (31.5M rows). It
  // still gets a ladder -- footprints over the partitions, then scenes.
  const plan = await seamlessTiers(s2, { baseUrl: 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/collection.json' });
  assert.equal(plan.seamless, false);
  assert.deepEqual(tierNames(plan), ['footprints', 'items']);
  assert.equal(tier(plan, 'footprints').items.kind, 'partitioned');
  assert.equal(tier(plan, 'footprints').items.url, null);
  assert.equal(tier(plan, 'footprints').minzoom, 0);
  // And a mosaic was not even looked for: there is no item-mirror URL to key one by.
  assert.match(reasonFor(plan, 'mosaic'), /no item-mirror URL/);
});

test('footprint PMTiles, where a collection publishes them, are the first rung', async () => {
  const withTiles = {
    ...ftw,
    assets: { ...ftw.assets, footprints: { href: './footprints.pmtiles', type: 'application/vnd.pmtiles', roles: ['data'] } },
    'pmtiles:layers': ['footprints'],
  };
  const plan = await seamlessTiers(withTiles, { baseUrl: FTW_URL });
  const footprints = tier(plan, 'footprints');
  assert.equal(footprints.source, 'pmtiles');
  assert.equal(footprints.spec.kind, 'pmtiles-vector');
  assert.equal(footprints.budget, undefined); // cheap at any scale: no budget to cap
});

test('an overlap:true collection keeps its scene tiers under a server mosaic', async () => {
  // "a mosaic there is a base, and picking a scene is still the point".
  const overlapping = { ...ftw, 'mosaic:assets': ['data'], 'mosaic:overlap': true };
  const plan = await seamlessTiers(overlapping, { baseUrl: FTW_URL, tilesService: SERVICE, fetch: await ftwService() });
  assert.equal(plan.seamless, false);
  assert.deepEqual(tierNames(plan), ['mosaic', 'footprints', 'items']);
  // No client-side overview under a mosaic: the server renders one.
  assert.equal(tier(plan, 'overview'), undefined);
});

test('a mosaic whose TileJSON disagrees with the index is not drawn', async () => {
  const plan = await seamlessTiers({ ...ftw, 'mosaic:overlap': false }, {
    baseUrl: FTW_URL,
    tilesService: SERVICE,
    fetch: await ftwService({ 'portolan:source': 'https://data.example.org/else.parquet' }),
  });
  assert.equal(plan.seamless, false);
  assert.deepEqual(tierNames(plan), ['overview', 'footprints', 'items']);
  assert.match(reasonFor(plan, 'mosaic'), /holds no mosaic/);
});

test('a host\'s own resolver is used instead of this package\'s', async () => {
  // portolan-browser already has one (its `tileServer.js`), and two clients of
  // one contract that disagree is the bug.
  let asked = null;
  const resolve = async (itemsUrl, args) => {
    asked = { itemsUrl, assetKey: args.assetKey };
    return { record: { id: 'host' }, preset: 'p', fields: { tiles: ['https://host/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 2, maxzoom: 14 } };
  };
  const plan = await seamlessTiers({ ...ftw, 'mosaic:assets': ['data'], 'mosaic:overlap': false }, { baseUrl: FTW_URL, tilesService: { resolve } });
  assert.deepEqual(asked, { itemsUrl: FTW_MIRROR, assetKey: 'data' });
  assert.deepEqual([tier(plan, 'mosaic').minzoom, tier(plan, 'mosaic').maxzoom], [2, 14]);
  // A resolver that answers with half a record draws nothing.
  const half = await seamlessTiers(ftw, { baseUrl: FTW_URL, tilesService: { resolve: async () => ({ record: {}, fields: {} }) } });
  assert.equal(tier(half, 'mosaic'), undefined);
});

test('a tiles service that is down is one fewer tier, never a refusal', async () => {
  const plan = await seamlessTiers(ftw, {
    baseUrl: FTW_URL,
    tilesService: SERVICE,
    fetch: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.deepEqual(tierNames(plan), ['overview', 'footprints', 'items']);
});

test('a collection with nothing to draw says so rather than throwing', async () => {
  const plan = await seamlessTiers({ type: 'Collection', id: 'empty', assets: {} }, { baseUrl: FTW_URL });
  assert.deepEqual(tierNames(plan), []);
  assert.equal(plan.skipped.length >= 2, true);
  assert.equal(showingAt(plan, 5).line, 'This collection has nothing to draw.');
});

test('the "showing" line names the tier, and only calls it source data when it is', async () => {
  const plan = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  assert.deepEqual(showingAt(plan, 4), { tier: 'overview', source: false, line: 'Showing the collection overview.' });
  assert.equal(showingAt(plan, 4, { footprints: 3 }).line, 'Showing the overview; 3 images cover this view.');
  // The item tier is in play, but nothing is drawn from it yet: a zoom
  // threshold alone would promise source data one frame early.
  assert.deepEqual(showingAt(plan, 12), { tier: 'items', source: false, line: 'Loading the source images for this view…' });
  assert.deepEqual(showingAt(plan, 12, { items: 2 }), { tier: 'items', source: true, line: 'Showing source data: 2 images at full resolution.' });
  assert.match(showingAt(plan, 0.5).line, /Showing the collection overview/);

  const served = await seamlessTiers({ ...ftw, 'mosaic:overlap': false }, { baseUrl: FTW_URL, tilesService: SERVICE, fetch: await ftwService() });
  // A server mosaic IS source data at the top of its range -- rendered
  // elsewhere, but the items' own pixels.
  assert.equal(showingAt(served, 4).source, false);
  assert.equal(showingAt(served, 16).source, true);
});

test('a ladder whose lowest tier is above the view says how far to zoom', async () => {
  const noOverview = { ...ftw, assets: { mirror: ftw.assets.mirror } };
  const plan = await seamlessTiers(noOverview, { baseUrl: FTW_URL, footprintZoom: 6 });
  assert.equal(showingAt(plan, 3).line, 'Zoom in to 6 to see this collection.');
});

test('it refuses the caller\'s own mistakes, as layersFromCollection does', async () => {
  await assert.rejects(() => seamlessTiers(ftw, {}), /baseUrl/);
  await assert.rejects(() => seamlessTiers('not a collection', { baseUrl: FTW_URL }), /STAC collection/);
});

test('zooms.footprint is the number the footprint tier actually uses', async () => {
  // These were two expressions, and they disagreed: the plan reported
  // `itemZoom - 3` for a no-overview ladder whose footprints really started
  // at z0, so a host that sized a control from `zooms.footprint` drew the
  // wrong threshold.
  const withOverview = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  assert.equal(withOverview.zooms.footprint, tier(withOverview, 'footprints').minzoom);
  assert.equal(withOverview.zooms.footprint, 7);

  const noOverview = { ...ftw, assets: { mirror: ftw.assets.mirror } };
  const plan = await seamlessTiers(noOverview, { baseUrl: FTW_URL });
  assert.equal(plan.zooms.footprint, 0);
  assert.equal(plan.zooms.footprint, tier(plan, 'footprints').minzoom);

  // And an explicit one is honoured by both.
  const asked = await seamlessTiers(noOverview, { baseUrl: FTW_URL, footprintZoom: 5 });
  assert.equal(asked.zooms.footprint, 5);
  assert.equal(asked.zooms.footprint, tier(asked, 'footprints').minzoom);
});

test('an overview that belongs to another slice is never drawn under this one', async () => {
  // The dangerous fallback: with per-slice overviews for 2023 and 2024 and
  // the reader on 2025, a "first asset with role overview" rung hands back
  // 2023's pixels labelled as 2025's. Wrong data beats no data only in the
  // telling.
  const sliced = {
    ...ftw,
    'mosaic:slice_property': 'year',
    'mosaic:slice_type': 'integer',
    assets: {
      mirror: ftw.assets.mirror,
      'overview-2023': { ...ftw.assets.overview, href: './overview-2023.tif', 'mosaic:slice': 2023 },
      'overview-2024': { ...ftw.assets.overview, href: './overview-2024.tif', 'mosaic:slice': 2024 },
    },
  };
  const plan = await seamlessTiers(sliced, { baseUrl: FTW_URL, slice: 2025, slices: [2023, 2024, 2025] });
  assert.equal(tier(plan, 'overview'), undefined);
  assert.match(reasonFor(plan, 'overview'), /belong to another slice/);
  // Which also means the footprint tier is now the low-zoom one.
  assert.equal(tier(plan, 'footprints').minzoom, 0);

  // An unsliced overview beside them is still fair game for any slice: it is
  // the collection's own, not a year's.
  const both = { ...sliced, assets: { ...sliced.assets, overview: ftw.assets.overview } };
  const fallback = await seamlessTiers(both, { baseUrl: FTW_URL, slice: 2025, slices: [2023, 2024, 2025] });
  assert.match(tier(fallback, 'overview').spec.source.url, /\/overview\.tif$/);
  assert.equal(tier(fallback, 'overview').why, 'the collection’s overview-role asset, drawn in the browser');
});
