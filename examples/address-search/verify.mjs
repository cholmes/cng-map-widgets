#!/usr/bin/env node
// Verifies examples/address-search/index.html against the LIVE St. Louis
// gazetteer at data.source.coop. No fixtures, no local index.
//
// Follows the pattern every verify script in this repo uses, and for the
// reason CONTRIBUTING.md gives: wait on a visible status string, assert on
// the map's actual source data rather than a screenshot, and fail on any
// console error.
//
// Usage: node examples/address-search/verify.mjs [port]   (serve.py must be running)

import { chromium } from 'playwright';

const port = process.argv[2] ?? '8321';
const url = `http://localhost:${port}/examples/address-search/index.html`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });

const consoleErrors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') {
    consoleErrors.push(msg.text());
    console.log('[console.error]', msg.text());
  }
});
page.on('pageerror', (err) => {
  consoleErrors.push(`pageerror: ${err.message}`);
  console.log('[pageerror]', err.message);
});

const checks = [];
function check(label, ok, detail = '') {
  checks.push({ label, ok });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` -- ${detail}` : ''}`);
}

console.log('Navigating to', url);
await page.goto(url, { waitUntil: 'load' });

const t0 = Date.now();
await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Index ready'), {
  timeout: 60_000,
});
const ready = await page.textContent('#status');
console.log(`Index ready in ${Date.now() - t0} ms: ${ready.trim()}`);
check('the 35.7 MB index is opened by range read, not downloaded', ready.includes('range-load'), ready.trim());
check('786,159 rows reported', ready.includes('786,159'));

/**
 * Type a query and wait for the result list to settle.
 *
 * The status line is stamped with a sentinel first and waited off it:
 * without that, the previous query's "N results in M ms" satisfies the
 * wait immediately and every assertion reads the last query's answers.
 */
const SENTINEL = '__awaiting__';
async function search(q) {
  await page.evaluate((s) => { document.getElementById('status').textContent = s; }, SENTINEL);
  await page.fill('#q', '');
  await page.fill('#q', q);
  await page.waitForFunction(
    (sentinel) => (document.getElementById('status')?.textContent ?? '') !== sentinel,
    SENTINEL,
    { timeout: 45_000 },
  );
  return page.evaluate(() => {
    const list = document.getElementById('results');
    return [...list.querySelectorAll('li')].map((li) => ({
      name: li.querySelector('.name')?.textContent ?? '',
      stage: li.querySelector('.stage')?.textContent ?? null,
      why: li.querySelector('.why')?.textContent ?? null,
      meta: li.querySelector('.meta')?.textContent ?? '',
    }));
  });
}

// ---- the one that matters: a number that is not a row -----------------
const ranged = await search('2108 Blair Ave');
check('a mid-range house number resolves at all', ranged.length > 0, JSON.stringify(ranged[0] ?? null));
check(
  'it resolves to the number asked for, not the range row',
  ranged[0]?.name.includes('2108 Blair Ave, St. Louis, MO 63106'),
  ranged[0]?.name,
);
check('the row is labelled as interpolated', ranged[0]?.stage === 'interpolated', ranged[0]?.stage);
check(
  'the interpolation shows its arithmetic, and disclaims a survey',
  Boolean(ranged[0]?.why?.includes('2106–2110') && ranged[0]?.why?.includes('Not a surveyed location')),
  ranged[0]?.why,
);

// ---- the other retry rungs --------------------------------------------
const aliased = await search('4608 Saint Louis Ave');
check('alias rung: a spelled-out honorific finds the abbreviated row',
  aliased[0]?.name.includes('4608 St Louis Ave') && aliased[0]?.stage === 'alias',
  `${aliased[0]?.stage}: ${aliased[0]?.name}`);

const directional = await search('Skinker Blvd');
check('directional rung: an omitted N/S/E/W is retried',
  directional[0]?.name.includes('N Skinker Blvd') && directional[0]?.stage === 'directional',
  `${directional[0]?.stage}: ${directional[0]?.name}`);

const suffixed = await search('Olive Blvd');
check('suffix rung: the same street under another suffix',
  suffixed[0]?.name.includes('Olive St') && suffixed[0]?.stage === 'suffix',
  `${suffixed[0]?.stage}: ${suffixed[0]?.name}`);
check('and NOT the municipality a bare-stem relaxation would have found',
  !suffixed.some((r) => r.name.includes('Olivette')),
  suffixed.map((r) => r.name).join(' | '));

// ---- a plain place query is untouched by any of it ---------------------
const plain = await search('Forest Park');
check('a plain place query needs no retry at all', plain.length > 0 && plain[0]?.stage === null,
  `${plain[0]?.stage}: ${plain[0]?.name}`);
const plainStatus = await page.textContent('#status');
check('and the page says so', plainStatus.includes('no retry needed'), plainStatus.trim());

// ---- select(): a bbox-only Area, drawn --------------------------------
await search('2108 Blair Ave');
await page.click('#results li');
await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Area'), {
  timeout: 30_000,
});
const selectStatus = await page.textContent('#status');
check('select() on a catalog with no boundary assets yields a bbox-only Area',
  selectStatus.includes('bbox-only Area'), selectStatus.trim());

const drawn = await page.evaluate(() => {
  const data = window.__cngDemo.map.getSource('cng-area-display')?._data;
  if (!data) return null;
  const f = data.features[0];
  return { features: data.features.length, type: f?.geometry?.type, ring: f?.geometry?.coordinates?.[0]?.length };
});
console.log('  area source:', JSON.stringify(drawn));
check('the Area is actually on the map as a polygon',
  drawn?.features === 1 && drawn.type === 'Polygon' && drawn.ring >= 4, JSON.stringify(drawn));

const provenance = await page.evaluate(() => {
  const g = window.__cngDemo.geocoder;
  return g.info ? { source: g.info.source, strategy: g.info.strategy } : null;
});
check('it is the St. Louis gazetteer that answered', provenance?.source === 'government/stlouis-gazetteer',
  JSON.stringify(provenance));

check('no console errors', consoleErrors.length === 0, consoleErrors.join(' | '));

await browser.close();

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
if (failed.length > 0) {
  console.error('FAILED:\n' + failed.map((c) => ` - ${c.label}`).join('\n'));
  process.exitCode = 1;
}
