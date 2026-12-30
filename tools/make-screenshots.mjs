#!/usr/bin/env node
// Regenerates the fifteen card images the landing page shows, one per demo.
//
//   python3 serve.py 8010 &
//   node tools/make-screenshots.mjs 8010                 # all fifteen
//   node tools/make-screenshots.mjs 8010 layers-demo s2-footprints
//
// Each recipe drives its demo to the state worth showing and waits for the
// basemap to actually arrive before shooting -- a map screenshot taken on
// `load` is a grey rectangle. Run it after anything that changes how a demo
// looks; the basemap swap to tiles.portolan-sdi.org is what it was written
// for.
//
// The variant images beside these (geocoder-demo's dark mode, download-demo's
// draw handles, raster-demo's FTW pass) document single features and are not
// card images. They are shot by hand and are not in this tool.

import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.argv[2] ?? '8010';
const ONLY = process.argv.slice(3);
const VIEWPORT = { width: 1280, height: 860 };

/** Wait for a page predicate, with the long timeout live data needs. */
const until = (page, fn, ms = 120_000, arg) => page.waitForFunction(fn, arg, { timeout: ms });

/** The demos that publish a `#status` of `ready:`/`error:`. */
const statusReady = (page, ms) =>
  until(page, () => /^(ready|error):/.test(document.getElementById('status')?.textContent ?? ''), ms);

/**
 * Type into the geocoder combobox and take the first result by keyboard.
 * `confirm` is the demo's own "a place is selected" status text -- each demo
 * writes its own line, so there is no one string to wait for.
 */
async function pickPlace(page, query, confirm) {
  await page.waitForSelector('input[role="combobox"]', { timeout: 20_000 });
  // The index loads on focus, not on page load, so focus before waiting.
  await page.click('input[role="combobox"]');
  await until(page, () => document.getElementById('status')?.textContent?.includes('Index ready'), 60_000);
  await page.type('input[role="combobox"]', query, { delay: 25 });
  await page.waitForSelector('li[role="option"]', { timeout: 20_000 });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await until(page, (c) => document.getElementById('status')?.textContent?.includes(c), 30_000, confirm);
}

/** Search a place on a demo that reports the chosen area on `#areaInfo`. */
async function searchArea(page, query) {
  await page.waitForSelector('input[role="combobox"]', { timeout: 30_000 });
  await page.click('input[role="combobox"]');
  await page.type('input[role="combobox"]', query, { delay: 25 });
  await page.waitForSelector('li[role="option"]', { timeout: 45_000 });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await until(page, () => !document.getElementById('areaInfo')?.textContent?.startsWith('Search for a place'), 60_000);
}

const RECIPES = [
  {
    name: 'geocoder-simple',
    out: 'examples/geocoder-simple/screenshot.png',
    async shot(page) {
      await pickPlace(page, 'contra costa', 'ADM');
    },
  },
  {
    name: 'geocoder-demo',
    out: 'examples/geocoder-demo/screenshot-live.png',
    async shot(page) {
      await pickPlace(page, 'united kingdom', 'Selected');
    },
  },
  {
    name: 'address-search',
    out: 'examples/address-search/screenshot.png',
    async shot(page) {
      // A house number that exists only inside a published parcel range, so
      // the interpolation's own arithmetic shows under the result.
      await until(page, () => document.getElementById('status')?.textContent?.includes('Index ready'), 60_000);
      await page.fill('#q', '2108 Blair Ave');
      await until(page, () => document.querySelectorAll('#results li').length > 0, 45_000);
      await page.click('#results li');
      await until(page, () => document.getElementById('status')?.textContent?.includes('Area'), 30_000);
    },
  },
  {
    name: 'upload-demo',
    out: 'examples/upload-demo/screenshot.png',
    async shot(page) {
      // The hidden file input is the only drop path automation can drive.
      await page.setInputFiles('#file-input', path.join(ROOT, 'examples/upload-demo/fixtures/needs-repair.geojson'));
      await until(page, () => /repaired|kept/i.test(document.body.textContent ?? ''), 30_000);
    },
  },
  {
    name: 'download-demo',
    out: 'examples/download-demo/screenshot.png',
    async shot(page) {
      // Nothing loads on its own here: the demo opens on "search, draw a box,
      // choose a dataset". Liechtenstein is the area its own verify uses.
      await searchArea(page, 'liechtenstein');
      await page.click('#estimateBtn').catch(() => {});
      await until(page, () => /rows|row group|MB|bytes/i.test(document.getElementById('estimateInfo')?.textContent ?? ''), 90_000).catch(() => {});
    },
  },
  {
    name: 'raster-demo',
    out: 'examples/raster-demo/screenshot.png',
    async shot(page) {
      await page.click('#openBtn');
      await until(page, () => /header read in|Error/.test(document.getElementById('sourceInfo')?.textContent ?? ''), 90_000);
      await searchArea(page, 'alameda');
      await page.click('#estimateBtn');
      await until(page, () => /rows|pixels|MB|bytes|refus/i.test(document.getElementById('estimateInfo')?.textContent ?? ''), 90_000).catch(() => {});
    },
  },
  {
    name: 'parquet-query',
    out: 'examples/parquet-query/screenshot.png',
    async shot(page) {
      await until(page, () => /^(Matched|Query failed|Couldn)/.test(document.getElementById('status')?.textContent ?? ''), 180_000);
    },
  },
  {
    name: 'layers-demo',
    out: 'examples/layers-demo/screenshot.png',
    async shot(page) {
      await statusReady(page);
      await until(page, () => window.DEMO.manager.list().every((e) => e.status !== 'loading'), 120_000);
      // The basemap chooser open, which is what this demo is now for.
      await page.evaluate(() => window.DEMO.settle?.());
      await page.locator('.cng-bm-button, .cng-basemap button').first().click().catch(() => {});
    },
  },
  {
    name: 'imagery-search',
    out: 'examples/imagery-search/screenshot.png',
    url: '/examples/imagery-search/index.html?collection=oam',
    settle: 12_000, // the scene's own tiles, on top of the basemap
    async shot(page) {
      await statusReady(page);
      await page.evaluate(() => window.DEMO.control.search());
      await page.locator('.cng-is-card [data-role="add"]').first().click();
      await until(page, () => window.DEMO.manager.list().some((e) => e.status === 'ready' || e.status === 'error'));
      await page.locator('.cng-is-card').nth(1).hover().catch(() => {});
    },
  },
  {
    name: 'catalog-search',
    out: 'examples/catalog-search/screenshot.png',
    settle: 4000,
    async shot(page) {
      await statusReady(page);
      await page.evaluate(async () => {
        const D = window.DEMO;
        D.map.jumpTo({ center: [13.405, 52.52], zoom: 12.2 });
        await D.settle();
        document.querySelector('.cng-cs-check input').click();
        await D.control.search('bäume');
      });
      // One of Berlin's tree inventories: a layer that shows at this zoom.
      await page.locator('.cng-cs-card', { hasText: 'Straßenbäume' }).first().locator('[data-role="add"]').click();
      await until(page, () => window.DEMO.manager.list().some((e) => e.status === 'ready' || e.status === 'error'));
      await page.evaluate(() => window.DEMO.settle());
      await page.locator('#info h1').hover(); // nothing hovered: no extent drawn over the picture
    },
  },
  {
    name: 'seamless-raster',
    out: 'examples/seamless-raster/screenshot.png',
    async shot(page) {
      await until(page, () => window.__cngSeamlessReady === true, 180_000);
    },
  },
  {
    name: 'timeline-firms',
    out: 'examples/timeline-firms/screenshot.png',
    async shot(page) {
      await statusReady(page, 180_000);
      await page.evaluate(() => window.DEMO.settle());
      // The layer panel closed, so the map is the picture.
      await page.evaluate(() => document.querySelector('.maplibregl-ctrl-top-right button')?.click());
      await page.locator('#info h1').hover();
    },
  },
  {
    name: 'iceberg-viewer',
    out: 'examples/iceberg-viewer/screenshot.png',
    async shot(page) {
      await until(page, () => Boolean(window.DEMO), 60_000);
      await page.evaluate(() => window.DEMO.open(window.DEMO.quick['6 snapshots']));
      await until(page, () => window.DEMO.layers().some((l) => l.status === 'ready'), 180_000);
      await page.evaluate(() => window.DEMO.settle());
      await page.locator('#info h1').hover();
    },
  },
  {
    name: 'firms-explorer',
    out: 'examples/firms-explorer/screenshot.png',
    async shot(page) {
      // The descriptor resolves on load, but the area does not: this demo
      // opens asking for one.
      await until(page, () => /Dataset resolved|Error/.test(document.getElementById('status')?.textContent ?? ''), 120_000);
      await searchArea(page, 'contra costa');
      await page.click('#estimateBtn');
      await until(page, () => /rows|files|MB|bytes/i.test(document.getElementById('estimateInfo')?.textContent ?? ''), 120_000).catch(() => {});
    },
  },
  {
    name: 's2-footprints',
    out: 'examples/s2-footprints/screenshot.png',
    async shot(page) {
      await until(page, () => /Dataset resolved|Error/.test(document.getElementById('status')?.textContent ?? ''), 120_000);
      await searchArea(page, 'kenya');
      await page.click('#estimateBtn');
      await until(page, () => /rows|files|MB|bytes/i.test(document.getElementById('estimateInfo')?.textContent ?? ''), 180_000).catch(() => {});
    },
  },
];

const wanted = ONLY.length ? RECIPES.filter((r) => ONLY.includes(r.name)) : RECIPES;
if (ONLY.length && wanted.length !== ONLY.length) {
  const known = RECIPES.map((r) => r.name).join(', ');
  console.error(`Unknown demo. Known: ${known}`);
  process.exit(2);
}

const browser = await chromium.launch();
const failures = [];

for (const recipe of wanted) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  const url = `http://localhost:${PORT}${recipe.url ?? `/examples/${recipe.name}/index.html`}`;
  try {
    await page.goto(url, { waitUntil: 'load' });
    await recipe.shot(page);
    // Let the basemap tiles for the final viewport actually arrive. Without
    // this the picture is the demo over a half-painted map.
    await page.waitForTimeout(recipe.settle ?? 3500);
    await page.screenshot({ path: path.join(ROOT, recipe.out) });
    console.log(`  ok   ${recipe.out}`);
  } catch (err) {
    // The demo's own status line says far more about why a wait timed out
    // than the timeout does.
    const status = await page.textContent('#status').catch(() => null);
    const message = `${err.message.split('\n')[0]}${status ? ` | #status: ${status.slice(0, 120)}` : ''}`;
    failures.push({ name: recipe.name, message });
    console.log(`  FAIL ${recipe.name}: ${message}`);
  } finally {
    await page.close();
  }
}

await browser.close();
console.log(`\n${wanted.length - failures.length}/${wanted.length} card images written.`);
if (failures.length) {
  console.log('FAILED:');
  for (const f of failures) console.log(` - ${f.name}: ${f.message}`);
  process.exit(1);
}
