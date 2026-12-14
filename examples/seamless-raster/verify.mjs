#!/usr/bin/env node
// Drives examples/seamless-raster with Playwright against the LIVE Fields of
// the World 2nd-edition raster catalog -- a real series of per-year
// collections, each with a `collection-mirror` item index and an
// `overview`-role COG -- and against a static mock of the tile service's own
// raster branch, served beside the page.
//
// What a unit test cannot settle, and this does:
//
//  * that the ladder's zoom thresholds actually swap one tier for another ON
//    A MAP, with pixels where the tier says there should be pixels;
//  * that the footprint tier reads the item mirror's bbox covering and not
//    its 18.64 MB geometry column -- measured here as bytes over the wire;
//  * that a server mosaic collapses the ladder to ONE raster source, with no
//    deck.gl bundle fetched and no mirror read at all;
//  * that the per-scene "showing source data" state names scenes that exist.
//
// Usage: python3 serve.py 8123 &  node examples/seamless-raster/verify.mjs 8123
//
// The last check regenerates screenshot.png.

import { chromium } from 'playwright';

const port = process.argv[2] ?? '8123';
const base = `http://localhost:${port}/examples/seamless-raster/index.html`;
const shot = new URL('./screenshot.png', import.meta.url).pathname;

// Central Switzerland: inside FTW's extent, and small enough that the item
// tier draws a handful of scenes rather than hundreds.
const HERE = { lng: 8.5, lat: 47.4 };

const results = [];
let failed = false;
function check(name, ok, detail) {
  results.push({ name, ok });
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

const browser = await chromium.launch();

/** A page with the network accounted for: every response's URL and transferred size. */
async function open(search) {
  const errors = [];
  const traffic = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('response', (r) => traffic.push({ url: r.url(), status: r.status() }));
  page.on('requestfinished', async (r) => {
    try {
      const sizes = await r.sizes();
      const row = traffic.find((t) => t.url === r.url() && t.bytes === undefined);
      if (row) row.bytes = sizes.responseBodySize + sizes.responseHeadersSize;
    } catch {
      /* a request that went away with the page */
    }
  });
  await page.goto(`${base}?verify=1&${search}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__cngSeamlessReady === true, undefined, { timeout: 120_000 });
  return { page, errors, traffic };
}

/** Move the view and wait for the ladder to settle there. */
async function at(page, zoom) {
  await page.evaluate(
    ({ zoom, here }) => {
      window.__cngSeamless.map.jumpTo({ center: [here.lng, here.lat], zoom });
      window.__cngSeamless.map.fire('moveend');
    },
    { zoom, here: HERE },
  );
  // The layer announces every change; wait for the tier set at this zoom to
  // be the one on the map, then for the map to stop drawing. A tier that
  // reads the mirror has also to have a read PLAN -- `status` alone would let
  // this through in the window between the view moving and the read starting.
  await page.waitForFunction(
    (z) => {
      const { layer, plan } = window.__cngSeamless;
      const reads = plan.tiers.some((t) => (t.tier === 'footprints' && t.source === 'mirror') || t.tier === 'items' ? t.minzoom <= z && z <= t.maxzoom : false);
      return layer.state.zoom === z && layer.state.status !== 'reading' && (!reads || layer.state.plan !== null || layer.state.status === 'error' || layer.state.status === 'over-budget');
    },
    zoom,
    { timeout: 180_000 },
  );
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const map = window.__cngSeamless.map;
        if (map.loaded()) return resolve();
        map.once('idle', resolve);
        setTimeout(resolve, 20_000);
      }),
  );
  return page.evaluate(() => ({ state: window.__cngSeamless.state(), layers: window.__cngSeamless.layers() }));
}

const bytesFor = (traffic, match) =>
  traffic.filter((t) => t.url.includes(match)).reduce((sum, t) => sum + (t.bytes ?? 0), 0);

// =========================================================================
// 1. The live ladder: no tile service, so tiers (b), (c) and (d).
// =========================================================================
{
  const { page, errors, traffic } = await open('year=2024&zoom=4');

  const tiers = await page.evaluate(() => window.__cngSeamless.tiers());
  check(
    'the live FTW 2024 collection gets the overview/footprints/items ladder',
    JSON.stringify(tiers.map((t) => t.tier)) === JSON.stringify(['overview', 'footprints', 'items']),
    tiers.map((t) => `${t.tier}(${t.source}) z${t.minzoom}-${t.maxzoom}`).join(' '),
  );

  // --- tier (b): the overview COG, low zoom -----------------------------
  const low = await at(page, 4);
  const overviewOnMap = low.layers.some((l) => l.id.endsWith(':overview') && l.status === 'ready');
  check('at z4 the overview COG is the only tier drawn', overviewOnMap && low.state.items.length === 0 && low.layers.length === 1, `${low.layers.map((l) => `${l.id}=${l.status}`).join(', ')}; ${low.state.showing.line}`);
  check('and it does not claim to be source data', low.state.showing.source === false && low.state.showing.tier === 'overview', JSON.stringify(low.state.showing));

  // Positron's land is near-white (roughly 250, 250, 248). A tier that drew
  // has to have moved these pixels off it -- and the buffer must not be
  // blank, which is the way this check would otherwise pass for free if
  // `preserveDrawingBuffer` were ever off.
  const share = (pixels, test) => {
    let hits = 0;
    for (let i = 0; i < pixels.length; i += 4) hits += test(pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]) ? 1 : 0;
    return hits / (pixels.length / 4);
  };
  const blank = (pixels) => share(pixels, (r, g, b, a) => r === 0 && g === 0 && b === 0 && a === 0);
  const offBasemap = (pixels) => share(pixels, (r, g, b, a) => a > 0 && (r < 215 || g < 215 || b < 215));
  // `map.loaded()` goes true before deck.gl's own image tiles have landed, so
  // the pixels are polled rather than read once.
  let overviewPixels = [];
  for (let tries = 0; tries < 20; tries++) {
    overviewPixels = await page.evaluate(() => window.__cngSeamless.grab([8.2, 47.2, 8.8, 47.6]));
    if (offBasemap(overviewPixels) > 0.3) break;
    await page.waitForTimeout(1000);
  }
  check(
    'the overview COG put real pixels on the map',
    blank(overviewPixels) < 0.02 && offBasemap(overviewPixels) > 0.3,
    `${Math.round(offBasemap(overviewPixels) * 100)}% of the sampled box is not basemap, ${Math.round(blank(overviewPixels) * 100)}% unread`,
  );

  // --- tier (c): the footprints, read from the mirror's covering ---------
  const mirrorBefore = bytesFor(traffic, 'items.parquet');
  const mid = await at(page, 8);
  const mirrorRead = bytesFor(traffic, 'items.parquet') - mirrorBefore;
  const footprintLayer = mid.layers.find((l) => l.id.includes(':footprints'));
  check('crossing z7 adds the footprint tier', Boolean(footprintLayer) && mid.state.footprints > 0, `${mid.state.footprints} footprints, layer ${footprintLayer?.id} = ${footprintLayer?.status}`);
  // The whole argument for `footprints: 'bbox'`. This mirror is 19.98 MB, of
  // which the geometry column is 18.64 MB in ONE row group -- so row-group
  // pruning cannot help and the projection is the only lever there is.
  check('it read the bbox covering, not the 18.64 MB geometry column', mirrorRead > 0 && mirrorRead < 4_000_000, `${(mirrorRead / 1e6).toFixed(2)} MB of a 19.98 MB file`);

  // --- tier (d): the items' own COGs -------------------------------------
  const high = await at(page, 12);
  const itemLayers = high.layers.filter((l) => l.id.includes(':item:'));
  check('at z12 the items’ own GeoTIFFs are on the map, under the cap', itemLayers.length > 0 && itemLayers.length <= 16, `${itemLayers.length} item layers: ${itemLayers.map((l) => l.status).join(', ')}`);
  check(
    'and the page now says it is showing source data, with a link per scene',
    high.state.showing.source === true && high.state.items.length === itemLayers.length && high.state.items.every((i) => /^https:\/\//.test(i.href)),
    `${high.state.showing.line} / ${high.state.items.map((i) => i.title).join(', ')}`,
  );
  const links = await page.$$eval('#scenes a', (as) => as.map((a) => a.href));
  check('the links are in the page, not just in the state', links.length === high.state.items.length && links.length > 0, links.join(' '));

  // The scene hrefs are real STAC items: one HEAD proves the link is not a
  // guess at a URL pattern.
  const firstLink = links[0];
  const reachable = firstLink ? (await page.request.get(firstLink)).status() : 0;
  check('a per-scene link resolves to a published STAC item', reachable === 200, `${reachable} ${firstLink}`);

  // --- and back out again -------------------------------------------------
  const back = await at(page, 4);
  check('zooming back out takes the item tier off the map again', back.layers.filter((l) => l.id.includes(':item:')).length === 0 && back.layers.length === 1, back.layers.map((l) => l.id).join(', '));

  check('no page errors through the whole ladder', errors.length === 0, errors.slice(0, 3).join(' | ') || 'none');
  await page.close();
}

// =========================================================================
// 2. A server mosaic: the ladder collapses to one raster source.
// =========================================================================
// `wall=1` adds the two stac-mosaic fields FTW will publish (W4):
// `mosaic:overlap: false` and `mosaic:assets`. Without them the ladder is
// right to keep its scene tiers under the mosaic -- which the third check
// below is about.
{
  const { page, errors, traffic } = await open('year=2024&zoom=3&service=mock&wall=1');

  const tiers = await page.evaluate(() => window.__cngSeamless.tiers());
  const plan = await page.evaluate(() => ({ seamless: window.__cngSeamless.plan.seamless, skipped: window.__cngSeamless.plan.skipped }));
  const shard = traffic.find((t) => t.url.includes('/lookup/'));
  check(
    'the mock service’s mosaic is found through the real sharded lookup',
    tiers.length === 1 && tiers[0].tier === 'mosaic' && shard?.status === 200,
    `${tiers.map((t) => `${t.tier} z${t.minzoom}-${t.maxzoom}`).join(' ')}; shard ${shard?.url.split('/').pop()} -> TileJSON ${traffic.find((t) => t.url.includes('tilejson.json'))?.status}`,
  );
  // The shard name is the first two hex characters of the SHA-256 of the
  // item-mirror URL, computed in the browser: a mock that got that wrong
  // would have been answered by `lookup.json` instead, and the whole-index
  // fallback is exactly what a sharded index exists to avoid.
  check('and through the shard, not the whole index', shard?.url.endsWith('/lookup/dc.json') && traffic.every((t) => !t.url.endsWith('/mock-service/lookup.json')), shard?.url ?? 'no shard fetched');
  check('a wall-to-wall mosaic IS the whole ladder', plan.seamless === true && plan.skipped.length >= 2, `seamless=${plan.seamless}; ${plan.skipped.map((s) => `${s.tier}: ${s.reason}`).join(' | ')}`);
  check('the mosaic carries the service’s own zoom range, z0 to the GSD ceiling', tiers[0]?.minzoom === 0 && tiers[0]?.maxzoom === 16, JSON.stringify(tiers[0]));

  const low = await at(page, 3);
  check('it is one plain MapLibre raster source, and no mirror was read', low.layers.length === 1 && low.layers[0].kind === 'raster-tiles' && bytesFor(traffic, 'items.parquet') === 0, `${low.layers.map((l) => `${l.id}(${l.kind})=${l.status}`).join(', ')}`);
  // `deck-loader.js` is a module of the package and is always imported; the
  // BUNDLE under vendor/ is the 0.43 MiB gz one, and a mosaic page must not
  // pay for it.
  check('no deck.gl bundle was fetched for a tiled mosaic', traffic.every((t) => !/vendor\/deck/.test(t.url)), traffic.filter((t) => /vendor\/deck/.test(t.url)).map((t) => t.url).join(' ') || 'none');

  // The mock's tiles are one flat half-opaque magenta PNG (214, 51, 132 at
  // alpha 130), which over Positron's near-white land lands near
  // (231, 148, 190). Checking the pixels and not the TileJSON is the point:
  // a source MapLibre accepted and then never requested would pass every
  // check above this one.
  const tilePixels = await page.evaluate(() => window.__cngSeamless.grab([0, 40, 20, 55]));
  const magenta = (() => {
    let hits = 0;
    for (let i = 0; i < tilePixels.length; i += 4) {
      const [r, g, b] = [tilePixels[i], tilePixels[i + 1], tilePixels[i + 2]];
      if (r > 190 && g > 100 && g < 190 && b > 150 && b < 225 && r - g > 50) hits++;
    }
    return hits / (tilePixels.length / 4);
  })();
  check('the mosaic’s tiles are actually drawn', magenta > 0.5, `${Math.round(magenta * 100)}% of the sampled box is the mock tile`);
  check('and the tiles were requested from the service', traffic.filter((t) => t.url.endsWith('tile.png') && t.status === 200).length > 4, `${traffic.filter((t) => t.url.endsWith('tile.png')).length} tile requests`);

  const credit = await page.textContent('.maplibregl-ctrl-attrib-inner');
  check('the service’s own attribution reached the map', credit.includes('Fields of the World'), credit.slice(0, 110));

  check('no page errors with a mosaic', errors.length === 0, errors.slice(0, 3).join(' | ') || 'none');
  await page.close();
}

// The same mosaic over a collection that has NOT said its items tile the
// world: a mosaic there is a base, and picking a scene is still the point, so
// the scene tiers stay.
{
  const { page } = await open('year=2024&zoom=3&service=mock');
  const tiers = await page.evaluate(() => window.__cngSeamless.tiers());
  check(
    'without `mosaic:overlap: false`, the mosaic is a base and the scene tiers stay',
    JSON.stringify(tiers.map((t) => t.tier)) === JSON.stringify(['mosaic', 'footprints', 'items']),
    tiers.map((t) => t.tier).join(' + '),
  );
  await page.close();
}

// =========================================================================
// 3. The slice switcher: one real collection per year.
// =========================================================================
{
  const { page, errors } = await open('year=2024&zoom=4');
  const slices = await page.evaluate(() => window.__cngSeamless.layer.slices());
  check('the slice model reads the series and says a switch needs another collection', slices.needsNewCollection === true && slices.values.length === 9 && slices.selected === 2024, JSON.stringify(slices));

  await page.selectOption('#slice', '2019');
  await page.waitForFunction(() => window.__cngSeamlessReady === true && window.__cngSeamless.plan.id.includes('2019'), undefined, { timeout: 120_000 });
  const after = await at(page, 4);
  check(
    'switching the year swaps the collection and its overview, leaving nothing behind',
    after.layers.length === 1 && after.layers[0].id.includes('2019'),
    after.layers.map((l) => `${l.id}=${l.status}`).join(', '),
  );
  check('no page errors across a slice switch', errors.length === 0, errors.slice(0, 3).join(' | ') || 'none');
  await page.close();
}

// =========================================================================
// 4. The screenshot the examples index shows: the zoom where all three tiers
//    are in play at once -- the overview under, the footprints over it, and
//    the first item COGs arriving.
// =========================================================================
{
  const { page } = await open('year=2024&zoom=4');
  await at(page, 10);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: shot });
  await page.close();
  console.log(`\nwrote ${shot}`);
}

await browser.close();

console.log('\n=== seamless-raster ===');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
if (failed) {
  console.error('\nseamless-raster: FAILED');
  process.exit(1);
}
console.log(`\nseamless-raster: all ${results.length} checks passed.`);
