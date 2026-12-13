#!/usr/bin/env node
// Regenerates examples/address-search/screenshot.png.
//
// Usage: python3 serve.py 8321 & ; node examples/address-search/screenshot.mjs [port]
//
// Shoots the state worth showing: a house number that exists only inside a
// published parcel range, resolved and selected, with the interpolation's
// own arithmetic visible under the result.

import { chromium } from 'playwright';

const port = process.argv[2] ?? '8321';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });

await page.goto(`http://localhost:${port}/examples/address-search/index.html`, { waitUntil: 'load' });
await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Index ready'), {
  timeout: 60_000,
});
await page.fill('#q', '2108 Blair Ave');
await page.waitForFunction(() => document.querySelectorAll('#results li').length > 0, { timeout: 45_000 });
await page.click('#results li');
await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Area'), {
  timeout: 30_000,
});
// Let the basemap tiles for the new viewport actually arrive.
await page.waitForTimeout(3000);
await page.screenshot({ path: new URL('./screenshot.png', import.meta.url).pathname });
await browser.close();
console.log('wrote examples/address-search/screenshot.png');
