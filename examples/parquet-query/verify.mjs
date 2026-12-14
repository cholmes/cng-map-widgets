#!/usr/bin/env node
// Drives examples/parquet-query with Playwright against LIVE data, for two
// published files that share only their format: an FTW GeoParquet 1.1 slice
// whose footer DOES carry column statistics, and a stac-geoparquet item
// mirror of 115 rows in 16 row groups whose footer does not.
//
// This is the test of issue #20's actual claim -- that portolan-browser's
// query feature and @cngeo's predicate model are now ONE model. A unit test
// can prove that `confidence >= 98` compiles to
// `{ col: 'confidence', op: '>=', value: 98 }`; only a run against a real
// file proves that the rows that come back are the rows that satisfy it, and
// that the compiled predicate is what reached the planner.
//
// Usage: python3 serve.py 8123 &  node examples/parquet-query/verify.mjs 8123 [ftw|naip-overviews]
//
// Checks look at the page and the map, not at what the library believes:
// the rendered table, MapLibre's own source data, pixels, and the
// `where[]` the query actually ran. The last check regenerates
// screenshot.png.

import { chromium } from 'playwright';

const port = process.argv[2] ?? '8123';
const only = process.argv[3];
const base = `http://localhost:${port}/examples/parquet-query/index.html`;
const shot = new URL('./screenshot.png', import.meta.url).pathname;

const CASES = {
  ftw: {
    label: 'FTW Liechtenstein',
    // The opening condition the page ships, and a narrower one to re-run with.
    opening: { column: 'confidence', op: 'at least', value: '98' },
    narrow: '98.4',
    // A column of each kind this file has, by name.
    kinds: { 'metrics:area': 'number', id: 'text', 'determination:datetime': 'date', geometry: 'geometry' },
    rowGroups: 1,
    statistics: true,
  },
  'naip-overviews': {
    label: 'NAIP state-year overviews',
    opening: { column: 'naip:year', op: 'at least', value: '2023' },
    narrow: '2025',
    kinds: { 'naip:year': 'number', 'naip:state': 'text', datetime: 'date', geometry: 'geometry' },
    rowGroups: 16,
    statistics: false,
  },
};

function diff(a, b, tol = 12) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > tol || Math.abs(a[i + 1] - b[i + 1]) > tol || Math.abs(a[i + 2] - b[i + 2]) > tol) changed++;
  }
  return changed / (a.length / 4);
}

const browser = await chromium.launch();
const results = [];
let failed = false;
function check(file, name, ok, detail) {
  results.push({ file, name, ok });
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${file}] ${name} — ${detail}`);
}

/** Wait for the page to finish a query (or to say it could not). */
const settled = (page) =>
  page.waitForFunction(() => /^(Matched|Query failed|Couldn)/.test(document.getElementById('status')?.textContent ?? ''), undefined, { timeout: 180_000 });

/** Wait until the map has nothing left to draw, so a pixel comparison is of the layer and not of a tile that had not landed. */
const idle = (page) => page.evaluate(() => new Promise((resolve) => {
  const map = window.__cngParquetQuery.map;
  if (map.loaded()) return resolve();
  map.once('idle', resolve);
}));

/** The table as text: its header names and its rows' cells. */
const tableOf = (page) =>
  page.evaluate(() => ({
    head: [...document.querySelectorAll('#head-row th')].map((th) => th.textContent),
    rows: [...document.querySelectorAll('#body-rows tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)),
    count: document.getElementById('count').textContent,
  }));

/** Everything one file's checks need, in a page of its own. */
async function runCase(key, expect) {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${base}?verify=1&file=${key}`, { waitUntil: 'load' });
  await settled(page);

  const status = await page.textContent('#status');
  if (!status.startsWith('Matched')) {
    check(key, 'the page opens and runs its example query', false, status);
    await page.close();
    return page;
  }

  // 1. The columns were typed from the file's own schema, including the
  //    geometry column -- which no parquet SCHEMA can identify (GeoParquet
  //    1.x geometry is plain WKB in a BYTE_ARRAY); it comes from the `geo`
  //    metadata this page reads.
  const columns = await page.evaluate(() => window.__cngParquetQuery.columns());
  const byName = Object.fromEntries(columns.map((c) => [c.name, c.kind]));
  const typed = Object.entries(expect.kinds).every(([name, kind]) => byName[name] === kind);
  check(key, 'the file’s columns are typed from its own footer', typed,
    `${columns.length} filterable: ${Object.entries(expect.kinds).map(([n]) => `${n}=${byName[n]}`).join(', ')}`);

  // 2. The opening condition ran, and what reached the planner is a
  //    `Predicate` -- not SQL, and not a second evaluator's idea of one.
  const first = await page.evaluate(() => window.__cngLastResult);
  const predicate = first.where[0];
  check(key, 'the condition compiled to one predicate.js predicate', first.where.length === 1 && predicate.col === expect.opening.column && typeof predicate.value !== 'string',
    JSON.stringify(first.where));

  // 3. Every row in the TABLE satisfies it. The table is what a reader
  //    believes; a filter that compiled correctly and then returned the wrong
  //    rows would pass check 2 and fail here.
  const table = await tableOf(page);
  const at = table.head.indexOf(expect.opening.column);
  const threshold = Number(expect.opening.value);
  const allHold = at >= 0 && table.rows.length > 0 && table.rows.every((row) => Number(row[at]) >= threshold);
  check(key, 'every row shown satisfies the condition', allHold,
    `${table.rows.length} rows, ${expect.opening.column} >= ${threshold}, count says "${table.count}"`);

  // 4. The plan is the engine's, and it says honestly whether the predicate
  //    could prune. These two files differ exactly here.
  const basis = first.plan.prune.at(-1).basis;
  check(key, `the where[] reached the planner (${expect.statistics ? 'with' : 'without'} statistics)`,
    first.plan.rowGroups.total === expect.rowGroups && basis.includes('where[]') && basis.includes('no statistics') !== expect.statistics,
    `${first.plan.rowGroups.selected}/${first.plan.rowGroups.total} row groups — ${basis}`);

  // 5. The matches are on the map, as MapLibre's own source holds them.
  const drawn = await page.evaluate(async () => {
    const entry = window.__cngParquetQuery.manager.list().find((e) => e.id === 'query-matches');
    const features = await window.__cngParquetQuery.features();
    // A box around the FIRST match, padded: whatever this file holds, at
    // least one row is inside it and (for more than one match) not all are.
    // Written here rather than hard-coded so the check still means something
    // after the publisher rewrites the file.
    let box = null;
    const walk = (node) => {
      if (!Array.isArray(node)) return;
      if (typeof node[0] === 'number') {
        const [x, y] = node;
        box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
      } else for (const child of node) walk(child);
    };
    walk(features?.[0]?.geometry?.coordinates ?? []);
    const pad = box ? Math.max(0.0005, (box[2] - box[0] + box[3] - box[1]) * 0.05) : 0;
    return {
      status: entry?.status ?? 'missing',
      features: features?.length ?? 0,
      shape: box,
      box: box ? [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad].map((n) => n.toFixed(6)).join(' ') : null,
    };
  });
  check(key, 'the matching rows are drawn, one feature per row', drawn.status === 'ready' && drawn.features === table.rows.length,
    `layer ${drawn.status}, ${drawn.features} features for ${table.rows.length} rows`);

  // 6. And they are pixels. A geojson layer can be `ready` over an empty
  //    source; only the canvas settles it.
  const sampled = await page.evaluate(async (shape) => {
    const D = window.__cngParquetQuery;
    await D.settle();
    const shown = D.grab(shape);
    D.manager.setVisible('query-matches', false);
    await D.settle();
    const hidden = D.grab(shape);
    D.manager.setVisible('query-matches', true);
    await D.settle();
    return { shown, hidden };
  }, drawn.shape);
  const changed = diff(sampled.shown, sampled.hidden, 6);
  check(key, 'the matches are pixels on the map', changed > 0.3,
    `${(changed * 100).toFixed(0)}% of the pixels inside the first match change when the layer is hidden`);

  // 7. Editing the value in the PANEL re-runs with the new predicate and
  //    fewer rows. This is the control driving the core, through the DOM.
  await page.fill('.cng-qb-row:first-child .cng-qb-value', expect.narrow);
  await page.click('[data-cng-action="run"]');
  await settled(page);
  const narrowed = await page.evaluate(() => window.__cngLastResult);
  const narrowTable = await tableOf(page);
  check(key, 'a narrower value re-runs and returns a subset', narrowed.where[0].value === Number(expect.narrow) && narrowed.matched < first.matched && narrowed.matched > 0,
    `${first.matched} rows at ${expect.opening.value} -> ${narrowed.matched} at ${expect.narrow}; table shows ${narrowTable.rows.length}`);

  // 8. A value the kind cannot read stops the run and names the row, rather
  //    than compiling to NaN and quietly matching nothing.
  await page.fill('.cng-qb-row:first-child .cng-qb-value', 'not a number');
  await page.click('[data-cng-action="run"]');
  await page.waitForTimeout(300);
  const notice = await page.textContent('.cng-qb-notice');
  const stillNarrowed = await page.evaluate(() => window.__cngLastResult.matched);
  check(key, 'an unreadable value is refused, and no query runs', /^Row 1: /.test(notice) && stillNarrowed === narrowed.matched,
    `"${notice}"`);
  await page.fill('.cng-qb-row:first-child .cng-qb-value', expect.opening.value);

  // 9. `is within box` compiles to comparisons on the file's bbox covering
  //    -- the exact mapping, since a geometry lies inside an axis-aligned
  //    box exactly when its bbox does -- and narrows the answer.
  await page.click('[data-cng-action="add"]');
  await page.selectOption('.cng-qb-row:nth-child(2) .cng-qb-column', 'geometry');
  await page.selectOption('.cng-qb-row:nth-child(2) .cng-qb-operator', 'within');
  await page.fill('.cng-qb-row:nth-child(2) .cng-qb-value', drawn.box);
  await page.click('[data-cng-action="run"]');
  await settled(page);
  const boxed = await page.evaluate(() => window.__cngLastResult);
  const covering = await page.evaluate(() => window.__cngParquetQuery.covering());
  const bboxPredicate = boxed.where.find((p) => p.op === 'and');
  check(key, '"is within box" compiles to four comparisons on the bbox covering', Boolean(bboxPredicate) && bboxPredicate.args.length === 4 && boxed.matched > 0 && boxed.matched < first.matched,
    `covering ${JSON.stringify(covering)}; box ${drawn.box}; ${bboxPredicate?.args.map((a) => a.col).join(', ')}; ${boxed.matched} of ${first.matched} rows`);

  // 10. And the one operator this predicate model has no answer for is
  //     REFUSED out loud, not approximated into a wrong answer.
  await page.selectOption('.cng-qb-row:nth-child(2) .cng-qb-operator', 'geoContains');
  await page.click('[data-cng-action="run"]');
  await settled(page);
  const refusedNotice = await page.textContent('.cng-qb-notice');
  const refused = await page.evaluate(() => window.__cngLastResult.unsupported);
  check(key, '"contains box" is refused in words, not approximated', refused.length === 1 && refused[0].reason === 'no-predicate' && /no predicate/.test(refusedNotice),
    `"${refusedNotice}"`);

  // 11. Clear empties the panel and the answer.
  await page.click('.cng-qb-row:nth-child(2) .cng-qb-remove');
  await page.click('[data-cng-action="clear"]');
  await settled(page);
  const cleared = await page.evaluate(() => ({ rows: document.querySelectorAll('.cng-qb-row').length, where: window.__cngLastResult.where.length, matched: window.__cngLastResult.matched }));
  check(key, 'Clear empties the conditions and runs an unfiltered read', cleared.rows === 0 && cleared.where === 0 && cleared.matched > 0,
    `${cleared.rows} condition rows, where[] ${cleared.where} long, ${cleared.matched} rows read`);

  check(key, 'no console errors', errors.length === 0, errors.length ? errors.join(' | ') : 'none');
  return page;
}

const keys = only ? [only] : Object.keys(CASES);
for (const key of keys) {
  if (!CASES[key]) {
    console.error(`Unknown file: ${key}. One of ${Object.keys(CASES).join(', ')}.`);
    process.exit(2);
  }
  const page = await runCase(key, CASES[key]);
  await page.close();
}

// The screenshot the examples index shows: the default file, its opening
// query, the table and the map.
if (!only || only === 'ftw') {
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  await page.goto(`${base}?verify=1&file=ftw`, { waitUntil: 'load' });
  await settled(page);
  await idle(page);
  await page.waitForTimeout(800); // let the last labels land
  await page.screenshot({ path: shot });
  await page.close();
  console.log(`\nwrote ${shot}`);
}

await browser.close();

console.log('\n=== parquet-query ===');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  [${r.file}] ${r.name}`);
if (failed) {
  console.error('\nparquet-query: FAILED');
  process.exit(1);
}
console.log(`\nparquet-query: all ${results.length} checks passed.`);
