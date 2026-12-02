// A STAC item with SEVERAL `data` assets (spec-draft/parquet-sidecar.md §14).
//
// `enumerateStacItems()` kept exactly one part per item: the first asset
// whose roles include `data`. The live Sentinel-2 C1 item for 2026 has five
// -- `data` (the year's archive, last written 3 October) and `live`,
// `live-09`, `live-10`, `live-11` (rolling monthly tails, rewritten daily).
// They are DISJOINT: the daily refresh builds each live part with
// `--exclude-ids-from` the archive, so the live parts hold rows that are not
// in `items.parquet`. Keeping only the first meant a search could not return
// any scene acquired since the last fold -- nearly two months of imagery --
// and said nothing about it, because `part-time` pruned against the ITEM's
// declared interval, which includes the missing days, while the one file it
// read stopped on 21 September.
//
// The fixture is that item, byte-for-byte as published
// (fixtures/sentinel-2-c1-l2a.year-2026.item.json, re-fetched and compared
// 2026-11-27).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enumeratePartitions, partitionPruneCascade } from '../src/partitions.js';

const COLLECTION = 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/collection.json';
const ITEM_2026 = 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2026/2026.json';
const ITEM_2025 = 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2025/2025.json';
const PART = (name) => `https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2026/${name}.parquet`;

const item2026 = () => JSON.parse(readFileSync(new URL('./fixtures/sentinel-2-c1-l2a.year-2026.item.json', import.meta.url), 'utf8'));

/** The 2025 item's shape: one `data` asset, as every year before 2026 has. */
const item2025 = () => ({
  type: 'Feature',
  id: '2025',
  bbox: [-180, -82.85, 180, 82.82],
  properties: { datetime: null, start_datetime: '2025-01-01T12:20:26.832Z', end_datetime: '2025-12-31T21:49:46.511Z' },
  assets: { data: { href: './items.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] } },
});

function host(items) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url) === COLLECTION) {
      return { ok: true, json: async () => ({ links: Object.keys(items).map((year) => ({ rel: 'item', href: `./year=${year}/${year}.json` })) }) };
    }
    for (const [year, doc] of Object.entries(items)) {
      if (String(url).endsWith(`year=${year}/${year}.json`)) return { ok: true, json: async () => doc };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return { fetchImpl, calls };
}

const source = {
  kind: 'stac-geoparquet',
  glob: 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=*/*.parquet',
  keys: [{ name: 'year', type: 'int32' }],
  enumeration: { kind: 'stac-items', collectionUrl: COLLECTION },
};

test('every data-role asset of an item becomes a part, in declaration order', async () => {
  const { fetchImpl, calls } = host({ 2026: item2026() });
  const { parts, requests } = await enumeratePartitions(source, { fetch: fetchImpl });

  assert.deepEqual(
    parts.map((p) => p.url),
    [PART('items'), PART('live'), PART('live-09'), PART('live-10'), PART('live-11')],
  );
  assert.equal(requests, 2, 'one collection + one item: five parts cost no more requests than one did');
  assert.equal(calls.length, 2);
  // Every part is in the same hive directory, so every part has the key.
  for (const part of parts) assert.deepEqual(part.keys, { year: 2026 });
  for (const part of parts) assert.deepEqual(part.bbox, [-180, -82.853, 180, 82.8215], "the item's bbox: no asset declares its own");
});

test("a part's interval is its OWN asset's when the asset declares one, and the item's when it does not", async () => {
  const { fetchImpl } = host({ 2026: item2026() });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  const by = (name) => parts.find((p) => p.url === PART(name));

  // Read off the real item: four of the five assets carry start/end
  // datetimes of their own, and `live` (emptied, zero rows) carries none.
  assert.deepEqual(by('items').interval, ['2026-01-01T00:04:48.157Z', '2026-09-21T22:31:59.036Z']);
  assert.deepEqual(by('live-09').interval, ['2026-09-21T06:52:31.942Z', '2026-09-30T23:59:58.256Z']);
  assert.deepEqual(by('live-10').interval, ['2026-10-01T00:00:03.237Z', '2026-10-31T23:58:59.114Z']);
  assert.deepEqual(by('live-11').interval, ['2026-11-01T00:07:54.307Z', '2026-11-27T02:25:06.828Z']);
  assert.deepEqual(by('live').interval, ['2026-01-01T00:04:48.157Z', '2026-11-27T02:25:06.828Z'], "the item's own span, since the asset declares none");
});

test('the bug itself: a November 2026 window now selects the file that holds November, not the archive that stops in September', async () => {
  const { fetchImpl } = host({ 2026: item2026() });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  const november = { start: '2026-11-01T00:00:00Z', end: '2026-11-27T00:00:00Z' };
  const { selected } = partitionPruneCascade(parts, null, november, undefined);

  assert.deepEqual(
    selected.map((p) => p.url),
    [PART('live'), PART('live-11')],
    'live-11 is the only file with November scenes; `live` declares no span of its own and so cannot be pruned out',
  );
  assert.ok(!selected.some((p) => p.url === PART('items')), 'the archive, which stops on 21 September, is pruned out -- it used to be the ONLY file read');
});

test('an item with one data asset is unchanged: one part, the item\'s interval', async () => {
  const { fetchImpl } = host({ 2025: item2025() });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.equal(parts.length, 1);
  assert.equal(parts[0].url, 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2025/items.parquet');
  assert.deepEqual(parts[0].interval, ['2025-01-01T12:20:26.832Z', '2025-12-31T21:49:46.511Z']);
  assert.deepEqual(parts[0].keys, { year: 2025 });
});

test('a mixed collection: one part per data asset, in item order, across items', async () => {
  const { fetchImpl } = host({ 2025: item2025(), 2026: item2026() });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.equal(parts.length, 6, '1 for 2025 + 5 for 2026');
  assert.ok(parts[0].url.includes('year=2025'), 'item order is preserved, so a part list is stable across calls');
  assert.deepEqual(parts.slice(1).map((p) => p.url.split('/').pop()), ['items.parquet', 'live.parquet', 'live-09.parquet', 'live-10.parquet', 'live-11.parquet']);
});

test('an item with no data-role asset at all still yields its first asset, as it always did', async () => {
  const odd = { bbox: [0, 0, 1, 1], properties: {}, assets: { table: { href: './a.parquet' }, other: { href: './b.parquet' } } };
  const { fetchImpl } = host({ 2026: odd });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.equal(parts.length, 1);
  assert.ok(parts[0].url.endsWith('/a.parquet'));
});

test('an item with no assets is skipped, not turned into a part with no url', async () => {
  const { fetchImpl } = host({ 2026: { bbox: [0, 0, 1, 1], properties: {} } });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.deepEqual(parts, []);
});

test('an index asset is bound to the right one of five data assets', async () => {
  const doc = item2026();
  doc.assets['live-11-index'] = {
    href: './live-11.pqidx.json',
    type: 'application/json',
    roles: ['index', 'metadata'],
    'cng:indexes': 'live-11',
    'cng:index_spec': 'cng-pqidx/1.0',
  };
  const { fetchImpl } = host({ 2026: doc });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  const by = (name) => parts.find((p) => p.url === PART(name));
  assert.equal(by('live-11').indexUrl, 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2026/live-11.pqidx.json');
  for (const name of ['items', 'live', 'live-09', 'live-10']) assert.equal(by(name).indexUrl, undefined, `${name} has no index and is not given one`);
  assert.equal(parts.length, 5, 'and the index asset is not itself mistaken for a part');
});

// The other real shape, and the reason "every data asset" has to be narrower
// than it sounds: the FIRMS detections item publishes THREE parquet assets
// with a `data` role -- `data` (the detections) and `aggregate-r5` /
// `aggregate-r8` (H3 aggregations) -- plus a pmtiles archive and two styles.
// The aggregates are different TABLES, with different schemas. Reading them
// as parts of one dataset is nonsense, not a bigger answer, and it would
// have turned a 27-file dataset into a 78-file one (caught by
// docs/verify-snippets.mjs, recipe 3b, against the live catalog).
const firmsItem = () => JSON.parse(readFileSync(new URL('./fixtures/firms-detections.year-2000.item.json', import.meta.url), 'utf8'));

test('an asset with a role BEYOND data is a different product, not another slice: FIRMS keeps one part per year', async () => {
  const item = firmsItem();
  const keys = Object.entries(item.assets).map(([k, a]) => `${k}:${(a.roles ?? []).join('+')}`);
  assert.deepEqual(keys, ['data:data', 'pmtiles:visual+tiles', 'style-avg-frp:style', 'style-default:style+default', 'aggregate-r5:data+aggregate', 'aggregate-r8:data+aggregate'],
    'the fixture really is the shape this test is about');

  const { fetchImpl } = host({ 2000: item });
  const firms = {
    kind: 'hive',
    glob: 'https://data.source.coop/portolan-mirrors/firms-catalog/detections/year=*/*.parquet',
    keys: [{ name: 'year', type: 'int32' }],
    enumeration: { kind: 'stac-items', collectionUrl: COLLECTION },
  };
  const { parts } = await enumeratePartitions(firms, { fetch: fetchImpl });
  assert.equal(parts.length, 1);
  assert.ok(parts[0].url.endsWith('/detections.parquet'));
  assert.deepEqual(parts[0].interval, ['2000-11-01T00:13:00Z', '2000-12-31T23:47:00Z'], "the item's own span: the asset declares none");
  // Reviewer finding 2a: the other `data`-role, plainly-parquet assets this
  // selection passed over are not silently dropped -- they are surfaced as
  // a note on the one part this item did produce, for `estimate()` to turn
  // into a flat `data-asset-skipped` warning.
  assert.ok(parts[0].notes, 'a note was attached');
  const note = parts[0].notes.find((n) => n.code === 'data-asset-skipped');
  assert.ok(note, 'the skipped aggregates are reported');
  assert.deepEqual(note.assets.sort(), ['aggregate-r5', 'aggregate-r8']);
  assert.equal(note.url, 'https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2000/2000.json', 'the ITEM url, for a UI to point at');
});

test('a data asset that is not parquet is never a part when a parquet one is there', async () => {
  const item = {
    bbox: [0, 0, 1, 1],
    properties: {},
    assets: {
      cog: { href: './scene.tif', type: 'image/tiff; application=geotiff', roles: ['data'] },
      table: { href: './rows.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] },
    },
  };
  const { fetchImpl } = host({ 2026: item });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.equal(parts.length, 1);
  assert.ok(parts[0].url.endsWith('/rows.parquet'));
});

test('two data-role assets that resolve to the SAME url become one part, not two (reviewer finding 1)', async () => {
  // `./items.parquet` and `items.parquet` both resolve, against the same
  // item URL, to the identical absolute path -- two asset KEYS for the one
  // file. Without a dedupe, both become parts and every row of that file is
  // read twice.
  const item = {
    bbox: [0, 0, 1, 1],
    properties: {},
    assets: {
      a: { href: './items.parquet', roles: ['data'] },
      b: { href: 'items.parquet', roles: ['data'] },
    },
  };
  const { fetchImpl } = host({ 2026: item });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.equal(parts.length, 1, 'the duplicate resolved URL is dropped, keeping the first');
  assert.ok(parts[0].url.endsWith('/items.parquet'));
});

test('when nothing qualifies as a slice, the first data asset is kept -- exactly the old behaviour', async () => {
  const item = {
    bbox: [0, 0, 1, 1],
    properties: {},
    // Both carry a second role, so neither is plainly a slice of one table.
    assets: {
      a: { href: './a.parquet', roles: ['data', 'overview'] },
      b: { href: './b.parquet', roles: ['data', 'overview'] },
    },
  };
  const { fetchImpl } = host({ 2026: item });
  const { parts } = await enumeratePartitions(source, { fetch: fetchImpl });
  assert.equal(parts.length, 1);
  assert.ok(parts[0].url.endsWith('/a.parquet'));
});
