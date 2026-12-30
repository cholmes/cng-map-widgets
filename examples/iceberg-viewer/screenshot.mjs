#!/usr/bin/env node
// Takes examples/iceberg-viewer/screenshot.png: the three-snapshot fixture
// table drawn over the United States, with the snapshot picker showing its
// commits and the panel saying that what is drawn is a sample.
// Usage: python3 serve.py 8123 &  node examples/iceberg-viewer/screenshot.mjs 8123 [out.png]

import { chromium } from 'playwright';

const port = process.argv[2] ?? '8123';
const out = process.argv[3] ?? new URL('./screenshot.png', import.meta.url).pathname;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(`http://localhost:${port}/examples/iceberg-viewer/index.html`, { waitUntil: 'load' });
await page.waitForFunction(() => Boolean(window.DEMO), undefined, { timeout: 60_000 });
await page.evaluate(() => window.DEMO.open(window.DEMO.quick['3 snapshots']));
await page.waitForFunction(() => window.DEMO.layers().some((l) => l.status === 'ready'), undefined, { timeout: 180_000 });
await page.evaluate(() => window.DEMO.settle());
await page.waitForTimeout(1500);
await page.locator('#info h1').hover();
await page.screenshot({ path: out });
console.log(`wrote ${out}: ${await page.textContent('#status')}; panel: ${await page.textContent('.cng-ib-status')}`);
await browser.close();
