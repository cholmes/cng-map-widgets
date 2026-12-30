#!/usr/bin/env node
// Drives examples/layers-demo with Playwright against LIVE data: a styled
// PMTiles collection (Jamaica's parishes), an OpenAerialMap COG and an inline
// GeoJSON polygon, all over Jamaica, in one LayerManager with a LayerControl.
//
// This is the test of everything in @cngeo/maplibre's layer code that needs a
// real map: that layers draw, that the panel drives the manager and the
// manager drives the map, that order holds for a raster among vector layers,
// that failures are reported, that credit is shown, that the panel is themed
// and keyboard-operable, and that nothing is left behind. Requires network
// access and serve.py on the given port.
//
// Usage: python3 serve.py 8123 &  node examples/layers-demo/verify.mjs 8123
//
// Each check tries to look at the MAP, not at what the library believes about
// the map: pixels, MapLibre's own layer order (`getLayersOrder()`, which
// includes deck.gl's custom layers), paint and layout properties as the map
// holds them. Two earlier versions of checks here passed while the thing they
// named was broken; the comments on checks 2 and 6 say how.

import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const port = process.argv[2] ?? '8123';
const url = `http://localhost:${port}/examples/layers-demo/index.html?verify=1`;
// A second 8-bit RGB scene, to add by URL.
const EXTRA_TIF = 'https://oin-hotosm-temp.s3.us-east-1.amazonaws.com/691e7375628460062aec8bca/0/691e7375628460062aec8bcb.tif';
// A real COG that deck.gl-raster cannot draw with its default pipeline:
// single-band Float32. It must end up an ERROR, not a silent "ready".
const UNDRAWABLE_TIF = 'https://storage.googleapis.com/carto-open-catalogs/worldpop-jamaica/main/children-5-9/children-5-9.tif';

function diff(a, b, tol = 12) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > tol || Math.abs(a[i + 1] - b[i + 1]) > tol || Math.abs(a[i + 2] - b[i + 2]) > tol) changed++;
  }
  return changed / (a.length / 4);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const browser = await chromium.launch();
const results = [];
let failed = false;
function check(name, ok, detail) {
  const n = results.length + 1;
  results.push({ n, name, ok });
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}. ${name} — ${detail}`);
}

async function open(options = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, ...options });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => /^(ready|error):/.test(document.getElementById('status')?.textContent ?? ''), undefined, { timeout: 120_000 });
  return { page, errors, status: await page.textContent('#status') };
}

const { page, errors, status } = await open();
if (!status.startsWith('ready:')) {
  console.error('The demo did not become ready:', status, errors);
  await browser.close();
  process.exit(1);
}

const state = () => page.evaluate(() => window.DEMO.snapshot());
const row = (id) => page.locator(`.layer-control-item[data-layer-id="${id}"]`);
const rowIds = () => page.evaluate(() => [...document.querySelectorAll('.layer-control-item[data-layer-id]')].map((el) => el.dataset.layerId));
const settle = () => page.evaluate(() => window.DEMO.settle());
const grab = (which) => page.evaluate((w) => window.DEMO.grab(window.DEMO.bbox[w]), which);
const ids = await page.evaluate(() => window.DEMO.ids);
/** The panel's rows for our layers must be exactly list(), top-first: one row per LayerSpec. */
const rowsMatchList = async () => {
  const rows = (await rowIds()).filter((r) => r !== 'Background');
  const list = (await state()).list.map((e) => e.id).reverse();
  return { ok: same(rows, list), rows, list };
};
const setSlider = (id, value) => row(id).locator('.layer-control-opacity').evaluate((el, v) => {
  el.value = String(v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, value);

// --- Three layers, ready -------------------------------------------------------
{
  const s = await state();
  check('three layers load and report ready', status === 'ready: 3 layers' && same(s.list.map((e) => e.kind), ['cog', 'pmtiles-vector', 'geojson']) && s.list.every((e) => e.status === 'ready'),
    `${status}; ${s.list.map((e) => `${e.kind}=${e.status}`).join(', ')}`);
}

// --- The PMTiles collection drew with its PUBLISHED style -----------------------
// "Its layers exist" is not "it drew": the first version of this check passed
// while every tile request was failing. It now counts features on screen.
{
  const out = await page.evaluate(async () => {
    const D = window.DEMO;
    const entry = D.manager.get(D.ids.parishes);
    const style = await fetch(entry.spec.source.style.url).then((r) => r.json());
    const want = style.layers.filter((l) => l.type !== 'background').map((l) => `cng-layer-${D.slug(D.ids.parishes)}--${l.id}`);
    const have = D.map.getStyle().layers.map((l) => l.id);
    await D.settle();
    return { want, missing: want.filter((id) => !have.includes(id)), note: entry.note ?? null, features: D.renderedFeatures(D.ids.parishes) };
  });
  check('the vector collection is drawn with its published style', out.want.length > 0 && out.missing.length === 0 && out.note === null && out.features > 0,
    `${out.want.length} style layers expected, ${out.missing.length} missing; ${out.features} features rendered from its tiles; note: ${out.note}`);
}

// --- One row per LayerSpec, top-first, plus the basemap -------------------------
{
  const rows = await rowIds();
  const names = await page.evaluate(() => [...document.querySelectorAll('.layer-control-item[data-layer-id] .layer-control-checkbox')].map((el) => el.getAttribute('aria-label')));
  check('the panel lists one named row per layer, top first', same(rows, [ids.aoi, ids.parishes, ids.imagery, 'Background']) && names.every(Boolean),
    `rows ${JSON.stringify(rows)}; ${names.filter(Boolean).length} of ${names.length} checkboxes named`);
}

// --- A row's checkbox hides its layer: state and pixels, raster and vector -------
{
  await settle();
  const out = {};
  for (const which of ['imagery', 'aoi']) {
    // Sample where this layer is the only thing changing: the raster's own
    // footprint for the image; the box's margin outside the image for the box.
    const area = which;
    const before = await page.evaluate((w) => window.DEMO.grabFor(w), area);
    await row(ids[which]).locator('.layer-control-checkbox').click();
    await settle();
    const hidden = await page.evaluate((w) => window.DEMO.grabFor(w), area);
    const visible = (await state()).list.find((e) => e.id === ids[which]).visible;
    const onMap = which === 'aoi' ? await page.evaluate((id) => window.DEMO.visibilityOnMap(id), ids.aoi) : null;
    await row(ids[which]).locator('.layer-control-checkbox').click();
    await settle();
    const again = await page.evaluate((w) => window.DEMO.grabFor(w), area);
    out[which] = { visible, changed: diff(before, hidden), back: diff(before, again), onMap };
  }
  const ok = out.imagery.visible === false && out.imagery.changed > 0.3 && out.imagery.back < 0.02
    && out.aoi.visible === false && out.aoi.changed > 0.3 && out.aoi.back < 0.02 && out.aoi.onMap.every((v) => v === 'none');
  check('a checkbox hides and shows its layer, raster and vector', ok,
    `raster: ${(out.imagery.changed * 100).toFixed(0)}% of pixels change, ${(out.imagery.back * 100).toFixed(1)}% differ once shown again; ` +
    `vector: ${(out.aoi.changed * 100).toFixed(0)}% change, ${(out.aoi.back * 100).toFixed(1)}% after; its map layers while hidden: ${JSON.stringify(out.aoi.onMap)}`);
}

// --- Opacity from the panel reaches both kinds of layer, in pixels ---------------
{
  await settle();
  const base = await page.evaluate(() => window.DEMO.fillOpacity(window.DEMO.ids.parishes));
  const full = await page.evaluate(() => window.DEMO.grabFor('imagery'));
  await setSlider(ids.imagery, 0.4);
  await setSlider(ids.parishes, 0.5);
  await settle();
  const faded = await page.evaluate(() => window.DEMO.grabFor('imagery'));
  const s = await state();
  const imagerySlug = await page.evaluate(() => window.DEMO.slug(window.DEMO.ids.imagery));
  const deck = s.deck.find((l) => l.id === `cng-layer-${imagerySlug}`);
  const scaled = await page.evaluate(() => window.DEMO.fillOpacity(window.DEMO.ids.parishes));
  await setSlider(ids.imagery, 1);
  await setSlider(ids.parishes, 1);
  await settle();
  const restored = await page.evaluate(() => window.DEMO.fillOpacity(window.DEMO.ids.parishes));
  const rasterChanged = diff(full, faded);
  check('opacity reaches the raster (in pixels) and the vector layer', Math.abs(deck.opacity - 0.4) < 0.011 && rasterChanged > 0.3 && !same(scaled, base) && same(restored, base),
    `raster: deck opacity ${deck.opacity}, ${(rasterChanged * 100).toFixed(0)}% of its pixels change; vector fill-opacity ${JSON.stringify(base)} -> ${JSON.stringify(scaled)} -> ${JSON.stringify(restored)}`);
}

// --- Reordering a mixed stack (Review Focus 4) ------------------------------------
// `snapshot().orderMatches` compares list() with MapLibre's own layer order,
// deck.gl's custom layers included. The first version read the raster's
// position from the manager, and could not have seen it in the wrong place.
{
  const steps = [];
  for (const [label, toIndex] of [['raster on top', 2], ['raster between the two vector layers', 1], ['raster at the bottom', 0]]) {
    await page.evaluate(([id, i]) => window.DEMO.manager.move(id, i), [ids.imagery, toIndex]);
    await settle();
    const s = await state();
    const panel = await rowsMatchList();
    steps.push({ label, ok: s.orderMatches && panel.ok, why: s.orderWhy, panelOk: panel.ok });
  }
  check("after every move MapLibre's real layer order equals list(), and the panel follows", steps.every((x) => x.ok),
    steps.map((x) => `${x.label}: map=${x.ok || x.panelOk === false ? (x.why || 'ok') : x.why}, panel=${x.panelOk}`).join('; '));
}

// --- Credit is displayed, and follows visibility -----------------------------------
{
  const out = await page.evaluate(async () => {
    const D = window.DEMO;
    await D.settle();
    const parishesCredit = D.manager.get(D.ids.parishes).attribution[0]?.text ?? null;
    const shown = D.credits();
    D.manager.setVisible(D.ids.imagery, false);
    await D.settle();
    const withoutImagery = D.credits();
    D.manager.setVisible(D.ids.imagery, true);
    await D.settle();
    return { parishesCredit, shown, withoutImagery, back: D.credits() };
  });
  const ok = Boolean(out.parishesCredit) && out.shown.includes(out.parishesCredit) && out.shown.includes('OpenAerialMap')
    && !out.withoutImagery.includes('OpenAerialMap') && out.back.includes('OpenAerialMap');
  check("each layer's credit is displayed while it is shown", ok,
    `vector credit "${out.parishesCredit}" shown=${out.shown.includes(out.parishesCredit ?? '\u0000')}; raster credit shown=${out.shown.includes('OpenAerialMap')}, gone when hidden=${!out.withoutImagery.includes('OpenAerialMap')}, back when shown=${out.back.includes('OpenAerialMap')}`);
}

// --- Add by URL; remove from the panel's menu; remove from code --------------------
{
  await page.fill('#addUrl', EXTRA_TIF);
  await page.press('#addUrl', 'Enter');
  await page.waitForFunction(() => window.DEMO.manager.list().length === 4 && window.DEMO.manager.list().every((e) => e.status === 'ready'), undefined, { timeout: 60_000 });
  const added = (await state()).list.at(-1);
  // The panel hears of the layer through its adapter and adds the row a moment later.
  const hasRow = await row(added.id).waitFor({ timeout: 5000 }).then(() => true, () => false);

  await row(added.id).locator('.layer-control-row').click({ button: 'right' });
  await page.locator('.layer-control-context-menu .context-menu-item', { hasText: /remove/i }).click();
  const confirm = page.locator('.layer-control-remove-confirm-btn-confirm');
  if (await confirm.count()) await confirm.first().click();
  await page.waitForFunction(() => window.DEMO.manager.list().length === 3, undefined, { timeout: 10_000 }).catch(() => {});
  await settle();
  const afterMenu = await rowsMatchList();

  // The same again, but removed by CODE. With the upstream panel as shipped,
  // this made every raw `cng-layer-*` style layer appear as its own row.
  await page.evaluate((u) => window.DEMO.addUrl(u), EXTRA_TIF);
  await row(added.id).waitFor({ timeout: 10_000 }).catch(() => {});
  await page.evaluate((id) => window.DEMO.manager.remove(id), added.id);
  await settle();
  await page.waitForTimeout(400); // the panel re-lists on a short timer
  const afterCode = await rowsMatchList();
  const rawRows = afterCode.rows.filter((r) => r.startsWith('cng-layer-'));

  check('a pasted .tif URL adds a layer and a row; removing it by menu or by code leaves one row per layer',
    added.kind === 'cog' && hasRow && afterMenu.ok && afterMenu.list.length === 3 && afterCode.ok && afterCode.list.length === 3 && rawRows.length === 0,
    `added ${added.kind}, row present=${hasRow}; after menu remove rows==list ${afterMenu.ok} (${afterMenu.rows.length} rows); after manager.remove() rows==list ${afterCode.ok}, ${rawRows.length} raw style-layer rows`);
}

// --- A file that cannot be drawn becomes an error, and says why --------------------
{
  await page.fill('#addUrl', UNDRAWABLE_TIF);
  await page.press('#addUrl', 'Enter');
  const reached = await page.waitForFunction(() => window.DEMO.manager.list().some((e) => e.status === 'error'), undefined, { timeout: 60_000 }).then(() => true, () => false);
  const s = await state();
  const bad = s.list.find((e) => e.status === 'error') ?? s.list.at(-1);
  const noteShown = reached ? await row(bad.id).locator('.cng-layer-note').textContent({ timeout: 5000 }).catch(() => null) : null;
  await page.evaluate((id) => window.DEMO.manager.remove(id), bad.id);
  await settle();
  check('a COG that cannot be drawn is reported as an error on its row, not left "ready"', reached && Boolean(bad.error) && Boolean(noteShown),
    `status=${bad.status}; error: ${bad.error}; shown on the row: ${noteShown ? 'yes' : 'no'}`);
}

// --- Keyboard only ------------------------------------------------------------------
{
  // Reach the row with Tab alone, starting from the panel's Add button.
  await page.locator('.cng-layer-add-btn').focus();
  let tabbed = false;
  for (let i = 0; i < 40 && !tabbed; i++) {
    await page.keyboard.press('Tab');
    tabbed = await page.evaluate((id) => document.activeElement?.classList.contains('layer-control-checkbox') && document.activeElement.closest('.layer-control-item')?.dataset.layerId === id, ids.aoi);
  }
  const focusRing = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return !s.outlineStyle.startsWith('none') && s.outlineWidth !== '0px'; });

  await page.keyboard.press('Space');
  const toggled = (await state()).list.find((e) => e.id === ids.aoi).visible === false;
  await page.keyboard.press('Space');

  const orderBefore = (await state()).list.map((e) => e.id);
  await page.keyboard.press('Alt+ArrowDown');
  await settle();
  const orderAfter = (await state()).list.map((e) => e.id);
  const moved = orderBefore.indexOf(ids.aoi) - orderAfter.indexOf(ids.aoi) === 1;
  const focusKept = await page.evaluate((id) => document.activeElement?.closest('.layer-control-item')?.dataset.layerId === id, ids.aoi);

  // Open the menu from the keyboard; an item must take focus.
  await page.keyboard.press('Shift+F10');
  await page.waitForTimeout(250);
  const menu = await page.evaluate(() => {
    const m = document.querySelector('.layer-control-context-menu');
    const a = document.activeElement;
    return { open: Boolean(m && m.style.display !== 'none'), role: m?.getAttribute('role'), focusedRole: a?.getAttribute('role') };
  });
  // Arrow to "Move to Top" and activate it with Enter.
  let reached = false;
  for (let i = 0; i < 12 && !reached; i++) {
    reached = await page.evaluate(() => /move to top/i.test(document.activeElement?.textContent ?? ''));
    if (!reached) await page.keyboard.press('ArrowDown');
  }
  await page.keyboard.press('Enter');
  await settle();
  const onTop = (await state()).list.at(-1).id === ids.aoi;

  // Escape closes the menu and returns focus to the row.
  await row(ids.aoi).locator('.layer-control-checkbox').focus();
  await page.keyboard.press('Shift+F10');
  await page.waitForTimeout(250);
  await page.keyboard.press('Escape');
  const closed = await page.evaluate((id) => ({
    hidden: document.querySelector('.layer-control-context-menu')?.style.display === 'none',
    focusBack: document.activeElement?.closest('.layer-control-item')?.dataset.layerId === id,
  }), ids.aoi);

  check('keyboard only: reach a row with Tab, toggle, reorder, and operate the menu',
    tabbed && focusRing && toggled && moved && focusKept && menu.open && menu.role === 'menu' && menu.focusedRole === 'menuitem' && reached && onTop && closed.hidden && closed.focusBack,
    `Tab reaches the row=${tabbed}, with a visible focus ring=${focusRing}; Space toggles=${toggled}; Alt+ArrowDown moves=${moved}, focus kept=${focusKept}; ` +
    `Shift+F10 opens the menu=${menu.open} (role=${menu.role}, focused item role=${menu.focusedRole}); arrow to "Move to Top"=${reached}, Enter applies it=${onTop}; Escape closes=${closed.hidden}, focus returns=${closed.focusBack}`);
}

// --- Focus is not stolen after a keyboard move (review, C3) ---------------------------
// A keyboard move asks for focus to stay on the row through the rebuild that
// follows. That request used to be armed for 800 ms with nothing but the clock
// to disarm it, and the observer watched the WHOLE map container -- so any DOM
// change anywhere on the map within that window (another control's status
// line, a note on a row) pulled focus back to the checkbox, mid-word, out of
// whatever the person had clicked into.
{
  await row(ids.aoi).locator('.layer-control-checkbox').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await settle();
  const focusedRow = await page.evaluate((id) => document.activeElement?.closest('.layer-control-item')?.dataset.layerId === id, ids.aoi);
  // Click into another control's text box and type, then make the panel's own
  // DOM change under it, all inside the 800 ms.
  await page.click('#addUrl');
  await page.keyboard.type('https://exa');
  await page.evaluate((id) => {
    const D = window.DEMO;
    D.manager.setVisible(id, false);
    D.manager.setVisible(id, true);
  }, ids.aoi);
  await page.waitForTimeout(300);
  const out = await page.evaluate(() => ({ id: document.activeElement?.id ?? document.activeElement?.className ?? null, value: document.getElementById('addUrl').value }));
  await page.fill('#addUrl', '');
  // Put the stack back as it was, from the row itself.
  await row(ids.aoi).locator('.layer-control-checkbox').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await settle();
  check('a keyboard move keeps focus on its row, and lets go of it the moment the person clicks elsewhere',
    focusedRow && out.id === 'addUrl' && out.value === 'https://exa',
    `focus stayed on the row after the move: ${focusedRow}; after clicking into the URL box and typing, focus is on "${out.id}" and the box holds "${out.value}"`);
}

// --- Dark mode ----------------------------------------------------------------------
{
  const light = await page.evaluate(() => getComputedStyle(document.querySelector('.layer-control-panel')).backgroundColor);
  const dark = await open({ colorScheme: 'dark' });
  const darkBg = dark.status.startsWith('ready:') ? await dark.page.evaluate(() => getComputedStyle(document.querySelector('.layer-control-panel')).backgroundColor) : dark.status;
  await dark.page.close();
  check('the panel follows the --cng-* tokens into dark mode', light === 'rgb(255, 255, 255)' && darkBg === 'rgb(30, 31, 34)', `light ${light}; dark ${darkBg}`);
}

// --- Replacing the basemap style puts the stack back (Review Focus 5) ----------------
// With NON-default state (a hidden layer, a faded one), checked on the map
// itself, for both the default call and `{ diff: false }`.
{
  await page.evaluate(() => {
    const D = window.DEMO;
    D.manager.setVisible(D.ids.aoi, false);
    D.manager.setOpacity(D.ids.parishes, 0.5);
  });
  await settle();
  const before = await state();
  const fadedBefore = await page.evaluate(() => window.DEMO.fillOpacity(window.DEMO.ids.parishes));
  const runs = [];
  for (const [label, options] of [['default', undefined], ['{ diff: false }', { diff: false }]]) {
    await page.evaluate(async (opts) => {
      const D = window.DEMO;
      const loaded = new Promise((resolve) => D.map.once('style.load', resolve));
      D.map.setStyle(D.styleUrl, opts);
      await loaded;
      await D.manager.settled();
      await D.settle();
    }, options);
    const after = await state();
    const out = await page.evaluate(() => ({
      aoi: window.DEMO.visibilityOnMap(window.DEMO.ids.aoi),
      faded: window.DEMO.fillOpacity(window.DEMO.ids.parishes),
      features: window.DEMO.renderedFeatures(window.DEMO.ids.parishes),
    }));
    const listSame = same(after.list.map((e) => [e.id, e.status, e.visible, e.opacity]), before.list.map((e) => [e.id, e.status, e.visible, e.opacity]));
    runs.push({
      label,
      ok: listSame && after.orderMatches && same(after.ours, before.ours) && out.aoi.length > 0 && out.aoi.every((v) => v === 'none') && same(out.faded, fadedBefore) && out.features > 0,
      detail: `list same=${listSame}, real order ${after.orderMatches ? 'ok' : after.orderWhy}, ${after.ours.length}/${before.ours.length} map layers back, hidden layer still hidden=${out.aoi.every((v) => v === 'none')}, faded layer still faded=${same(out.faded, fadedBefore)}, ${out.features} features drawn`,
    });
  }
  await page.evaluate(() => {
    const D = window.DEMO;
    D.manager.setVisible(D.ids.aoi, true);
    D.manager.setOpacity(D.ids.parishes, 1);
  });
  await settle();
  check('after map.setStyle() the stack is back in the same order and state, on the map', runs.every((r) => r.ok), runs.map((r) => `${r.label}: ${r.detail}`).join(' | '));
}

// --- The basemap chooser --------------------------------------------------------------
//
// Nothing else checks `BasemapControl` at all: this package forbids a unit
// test that builds a DOM for a control (see the comment at the top of
// iceberg-control.test.js), so these are the only verification the chooser
// has. Each asserts on the thing itself -- the row elements, MapLibre's own
// `getLayersOrder()`, the manager's entry -- never on a proxy for it. In
// particular the satellite check reads the DRAW ORDER and the layer's status,
// not pixels: a basemap drawing over a hidden layer looks exactly like a
// basemap drawing correctly, which is how a screenshot missed task 5's
// z-order regression.
const BASEMAP_TITLES = ['Positron', 'Paper', 'Bright', 'Dark', 'Satellite'];
const SATELLITE_NOTE = 'Overview mosaic, sharp to about zoom 9.';
const basemapRows = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('.cng-basemap li[role="menuitemradio"]')].map((li) => ({
      title: li.querySelector('.cng-basemap-title')?.textContent ?? null,
      // Read off the ROW, as `li[role="menuitemradio"] .cng-basemap-note`:
      // the model's status line prints the same sentence while satellite is
      // current, so searching the control for the text would pass with the
      // row's own note deleted.
      note: li.querySelector('.cng-basemap-note')?.textContent ?? null,
      checked: li.getAttribute('aria-checked'),
    })),
  );
const openChooser = async () => {
  if (await page.evaluate(() => document.querySelector('.cng-basemap-menu')?.hidden !== false)) await page.click('.cng-basemap-btn');
};
/** Pick a basemap the way a person does, then wait on the model -- never a sleep. */
const pickBasemap = async (title) => {
  await openChooser();
  const titles = (await basemapRows()).map((r) => r.title);
  const at = titles.indexOf(title);
  // `.nth(-1)` is the LAST row, not an error: a renamed descriptor would
  // otherwise make every check below silently assert about Satellite.
  if (at < 0) throw new Error(`no basemap row titled "${title}" — the chooser lists ${JSON.stringify(titles)}`);
  await page.locator('.cng-basemap li[role="menuitemradio"]').nth(at).click();
  await page.waitForFunction(() => ['ready', 'failed'].includes(window.DEMO.basemapState().status), undefined, { timeout: 120_000 });
  await page.evaluate(() => window.DEMO.manager.settled?.());
  await settle();
  return page.evaluate(() => window.DEMO.basemapState());
};
// MapLibre's own `error` event, so a failure below can say WHAT the map
// complained about -- and, below, so check 22 can assert on it.
//
// It MUST re-log. maplibre-gl only `console.error`s an error event when
// nothing is listening for it, and nothing in @cngeo/maplibre listens
// (`grep -rn "on('error'" packages/maplibre/src/` is empty). So merely
// attaching this listener silences every MapLibre error from here to the end
// of the run, and check 22 -- the one that caught them before -- goes blind
// from this line on. That is the worst place to lose the detector: the defect
// this file's basemap checks exist to guard was itself a MapLibre error event
// raised during a style swap.
await page.evaluate(() => {
  window.__mapErrors = [];
  window.DEMO.map.on('error', (e) => {
    const message = e.error?.message ?? String(e.error);
    window.__mapErrors.push(message);
    console.error(`maplibre error: ${message}`);
  });
});
const mapErrors = () => page.evaluate(() => window.__mapErrors.slice());

// --- Five rows, the satellite's note among them, and the ARIA skeleton ------------------
{
  const collapsed = await page.evaluate(() => {
    const btn = document.querySelector('.cng-basemap-btn');
    return { label: btn?.getAttribute('aria-label'), haspopup: btn?.getAttribute('aria-haspopup'), expanded: btn?.getAttribute('aria-expanded') };
  });
  await openChooser();
  const rows = await basemapRows();
  const shape = await page.evaluate(() => {
    const root = document.querySelector('.cng-basemap');
    const menu = root?.querySelector('ul');
    const box = menu?.getBoundingClientRect();
    const map = document.querySelector('.maplibregl-map').getBoundingClientRect();
    return {
      expanded: root?.querySelector('.cng-basemap-btn')?.getAttribute('aria-expanded'),
      menuRole: menu?.getAttribute('role'),
      menuLabel: menu?.getAttribute('aria-label'),
      // The popover opens UPWARD, and the map container clips: a chooser in a
      // TOP corner would open off the top edge and never be seen. This is the
      // check that the corner it was placed in actually works. Both axes, so
      // the claim in the detail string ("inside the map") is the claim the
      // code makes -- `overflow: hidden` clips the PAINT and leaves the layout
      // rect where it is, which is exactly why this is readable at all.
      onScreen: !!box && box.top >= map.top && box.bottom <= map.bottom && box.left >= map.left && box.right <= map.right && box.width > 0,
    };
  });
  const checkedTitles = rows.filter((r) => r.checked === 'true').map((r) => r.title);
  const notes = rows.filter((r) => r.note !== null);
  check('the chooser lists five basemaps, and the satellite row carries its zoom note unprompted',
    collapsed.label === 'Basemap: Positron' && collapsed.haspopup === 'menu' && collapsed.expanded === 'false' && shape.expanded === 'true'
      && shape.menuRole === 'menu' && shape.menuLabel === 'Basemap' && shape.onScreen
      && same(rows.map((r) => r.title), BASEMAP_TITLES)
      && same(checkedTitles, ['Positron'])
      && notes.length === 1 && notes[0].title === 'Satellite' && notes[0].note === SATELLITE_NOTE,
    `button named "${collapsed.label}" (aria-haspopup=${collapsed.haspopup}, expanded ${collapsed.expanded}→${shape.expanded}); ` +
      `<ul role=${shape.menuRole} aria-label="${shape.menuLabel}">, popover inside the map=${shape.onScreen}; ` +
      `rows ${JSON.stringify(rows.map((r) => r.title))}, checked ${JSON.stringify(checkedTitles)}; ` +
      `${notes.length} row note(s): ${JSON.stringify(notes.map((r) => `${r.title}: ${r.note}`))}`);
  await page.keyboard.press('Escape');
}

// --- Remove and re-add the chooser: its rows come back ----------------------------------
// `onRemove()` nulling its row cache was a real defect found in review: the
// rebuild key is a frozen constant, so without that reset a re-add's fresh
// <ul> is never filled and the popover stays permanently empty.
{
  await page.evaluate(() => {
    const D = window.DEMO;
    // What React's StrictMode does to an effect: mount, unmount, mount.
    D.map.removeControl(D.basemapControl);
    D.map.addControl(D.basemapControl, 'bottom-right');
    D.map.removeControl(D.basemapControl);
    D.map.addControl(D.basemapControl, 'bottom-right');
  });
  await settle();
  await openChooser();
  const rows = await basemapRows();
  const controls = await page.evaluate(() => document.querySelectorAll('.cng-basemap').length);
  check('removing and re-adding the chooser twice in a row leaves one control that still lists five rows',
    controls === 1 && same(rows.map((r) => r.title), BASEMAP_TITLES) && rows.filter((r) => r.note !== null).length === 1,
    `${controls} chooser(s), rows ${JSON.stringify(rows.map((r) => r.title))}`);
  await page.keyboard.press('Escape');
}

// --- A keyboard-focused row keeps its ring, and a click outside closes the menu ---------
// Both are things only a real browser can answer. The ring matters more than
// it looks: the control implements arrow-key navigation by hand, and the
// selected-row background alone is about 1.1:1 against the panel -- under the
// 3:1 bar for a non-text indicator -- so a row whose outline is cancelled is
// a keyboard user with nothing to follow.
{
  await openChooser();
  await page.keyboard.press('ArrowDown');
  const focused = await page.evaluate(() => {
    const row = document.activeElement;
    const style = getComputedStyle(row);
    return {
      isRow: row?.getAttribute('role') === 'menuitemradio',
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineColor: style.outlineColor,
    };
  });
  // Clicking the map to pan: the ordinary way out of a menu opened by
  // mistake, and the one route neither Escape, Tab nor the button covers.
  await page.mouse.click(400, 300);
  await settle();
  const dismissed = await page.evaluate(() => ({
    hidden: document.querySelector('.cng-basemap-menu')?.hidden,
    expanded: document.querySelector('.cng-basemap-btn')?.getAttribute('aria-expanded'),
  }));
  check('an arrow-key focused row shows a focus ring, and a click on the map closes the menu',
    focused.isRow && focused.outlineStyle !== 'none' && parseFloat(focused.outlineWidth) > 0
      && dismissed.hidden === true && dismissed.expanded === 'false',
    `focused ${focused.isRow ? 'a row' : 'something that is NOT a row'}: outline ${focused.outlineStyle} ${focused.outlineWidth} ${focused.outlineColor}; ` +
      `after a click on the map: hidden=${dismissed.hidden}, aria-expanded=${dismissed.expanded}`);
}

// --- Picking satellite draws its imagery beneath every layer of the hybrid style --------
let satelliteDrew = false;
{
  const before = (await mapErrors()).length;
  const model = await pickBasemap('Satellite');
  const s = await state();
  const slots = await page.evaluate(() => window.DEMO.deckSlots());
  const order = await page.evaluate(() => window.DEMO.layersOrder());
  const entry = s.list.find((e) => e.role === 'basemap');
  const basemapSlot = slots.find((l) => l.id.includes('cng-basemap-imagery'));
  const dataSlot = slots.find((l) => l.id === `cng-layer-${ids.imagery}`);
  // "Beneath the hybrid overlay" is exactly this: its deck group is the FIRST
  // thing MapLibre draws, directly below the style's own first layer -- and
  // the demo's own COG still draws above it, where the stack puts it.
  const beneath = !!basemapSlot && basemapSlot.groupAt === 0 && basemapSlot.beforeAt === 1 && order[0] === `deck-maplibre-layer-group-before:${basemapSlot.beforeId}`;
  satelliteDrew = model.status === 'ready' && entry?.status === 'ready' && beneath;
  const newErrors = (await mapErrors()).slice(before);
  check('picking satellite draws imagery beneath the hybrid overlay', satelliteDrew && !!dataSlot && dataSlot.groupAt > basemapSlot?.groupAt,
    `model ${model.status}${model.error ? ` (${model.error})` : ''}; entry ${entry ? `${entry.kind}/${entry.status}` : 'MISSING'}; ` +
      `its deck group at ${basemapSlot?.groupAt ?? '-'} of ${order.length}, directly below "${basemapSlot?.beforeId ?? '-'}" at ${basemapSlot?.beforeAt ?? '-'}; ` +
      `the demo's own COG at ${dataSlot?.groupAt ?? '-'}; map errors during the switch: ${newErrors.length ? JSON.stringify(newErrors) : 'none'}`);
  const shot = path.join(os.tmpdir(), 'layers-demo-satellite.png');
  await page.screenshot({ path: shot });
  console.log(`      (screenshot of the satellite basemap: ${shot})`);
}

// --- The satellite is not a row anyone can remove ---------------------------------------
{
  const rows = (await rowIds()).filter((r) => r !== 'Background');
  const inManager = (await state()).list.some((e) => e.role === 'basemap');
  // `satelliteDrew &&` first, not `inManager === satelliteDrew`: that earlier
  // form was satisfied by `false === false`, so deleting the `role: 'basemap'`
  // add outright left this green -- a check that passes because the thing it
  // is about never happened.
  check('the satellite layer is not a removable row in the layer panel', satelliteDrew && inManager && !rows.includes('cng-basemap-imagery'),
    `panel rows ${JSON.stringify(rows)}; the manager ${inManager ? 'does' : 'does not'} hold a role:'basemap' entry`);
}

// --- Switching back to a style with no imagery removes it --------------------------------
{
  const model = await pickBasemap('Positron');
  const s = await state();
  const order = await page.evaluate(() => window.DEMO.layersOrder());
  const slots = await page.evaluate(() => window.DEMO.deckSlots());
  const data = s.list.filter((e) => e.role !== 'basemap');
  check('switching back to a style with no imagery removes the satellite layer',
    model.status === 'ready' && model.current === 'portolan-positron' && !s.list.some((e) => e.role === 'basemap')
      && !slots.some((l) => l.id.includes('cng-basemap-imagery')) && !order[0].startsWith('deck-maplibre-layer-group-before:')
      && data.length === 3 && data.every((e) => e.status === 'ready') && s.orderMatches,
    `model ${model.status}/${model.current}; ${s.list.filter((e) => e.role === 'basemap').length} basemap entries left, ` +
      `${slots.length} deck layer(s) (${slots.map((l) => l.id).join(', ')}); order[0]="${order[0]}"; ` +
      `${data.length} data layers, ${data.filter((e) => e.status === 'ready').length} ready; real order ${s.orderMatches ? 'ok' : s.orderWhy}`);
}

// --- Two basemap switches leave the panel's rows exactly the stack, plus one --------------
//
// Read what this does NOT cover before trusting it. It does not cover whether
// `LayerControl.setBasemapStyleUrl` reaches the vendored panel, and **nothing
// on this page can**: the panel is constructed with Positron's url, and every
// Portolan style's layer ids are either identical to Positron's (Paper, Bright,
// Dark: all 71, same set) or a strict subset of them (hybrid: 55, with no id of
// its own). So a panel that never updates its id list holds a list that is
// correct for every style this page can reach, and a stale list and a fresh one
// produce byte-identical rows in every state. Answering that question needs a
// page whose starting style is the SUBSET one -- see the task 6 report, where
// this is carried as open rather than covered.
//
// What it does cover, which checks 3/6/8 do not, is the state AFTER two style
// swaps have torn the map's layers down and put them back: no orphan row for a
// style layer, no duplicate, no row lost, and still exactly one Background row
// standing in for the basemap's 77.
{
  const rows = await rowIds();
  // Compared with `manager.list()`, not with a written-down order: check 10
  // moved a layer to the top, so the stack is no longer the one the page set up.
  const matches = await rowsMatchList();
  const styleLayers = await page.evaluate(() => window.DEMO.map.getStyle().layers.length);
  check('after two basemap switches the panel still lists the stack and one Background row',
    satelliteDrew && matches.ok && rows.length === matches.list.length + 1 && rows.includes('Background'),
    `${styleLayers} style layers on the map, panel rows ${JSON.stringify(rows)}, layers ${JSON.stringify(matches.list)}` +
      (satelliteDrew ? '' : ' — but the satellite pick above never reached ready, so only one of the two switches happened'));
}

// --- Remove and re-add the control quickly: still one panel --------------------------
{
  const out = await page.evaluate(async () => {
    const D = window.DEMO;
    // What React's StrictMode does to an effect: mount, unmount, mount.
    D.map.removeControl(D.control);
    D.map.addControl(D.control, 'top-right');
    D.map.removeControl(D.control);
    D.map.addControl(D.control, 'top-right');
    await D.control.ready;
    await D.settle();
    await new Promise((resolve) => setTimeout(resolve, 500));
    return {
      panels: document.querySelectorAll('.layer-control-panel').length,
      rowsForAoi: document.querySelectorAll(`.layer-control-item[data-layer-id="${D.ids.aoi}"]`).length,
      addButtons: document.querySelectorAll('.cng-layer-add-btn').length,
    };
  });
  check('removing and re-adding the control twice in a row leaves exactly one panel', out.panels === 1 && out.rowsForAoi === 1 && out.addButtons === 1,
    `${out.panels} panel(s), ${out.rowsForAoi} row(s) for one layer, ${out.addButtons} Add button(s)`);
}

// --- Removal leaves nothing behind ----------------------------------------------------
{
  const left = await page.evaluate(() => {
    const D = window.DEMO;
    D.map.removeControl(D.control);
    D.manager.destroy();
    return {
      // MapLibre's real layer order: our style layers AND deck.gl's custom layers.
      layers: D.oursInRealOrder(),
      sources: Object.keys(D.map.getStyle().sources).filter((id) => id.startsWith('cng-layer-')),
      dom: document.querySelectorAll('.layer-control-panel, .cng-layer-control, .layer-control-context-menu, .cng-layer-attribution').length,
    };
  });
  check('removing the control and destroying the manager leaves nothing behind', left.layers.length === 0 && left.sources.length === 0 && left.dom === 0,
    `${left.layers.length} layers (deck.gl groups included), ${left.sources.length} sources, ${left.dom} panel or credit elements left`);
}

// One MapLibre error is known, benign and NOT this library's to fix, so it is
// named and counted rather than failed on -- and rather than being hidden,
// which is what simply not listening would do. While `setStyle()` tears the
// old style down, deck.gl's overlay re-adds its custom layer group before a
// `cng-layer-*` layer the manager has not put back yet, and MapLibre says so.
// The rebuild recovers; measured on 2026-12-29 it fires on about five cold
// basemap picks in six. It mattered once: `basemap-model.js` used to race
// `style.load` against ANY map error and so reported a perfectly good
// satellite pick as failed (fixed in 5ce59af). Every OTHER map error still
// fails this check, which is the point of re-logging them at all.
const DECK_SWAP_ERROR = /^maplibre error: Cannot add layer "deck-maplibre-layer-group-before:.*" before non-existing layer "cng-layer-/;
const benign = errors.filter((e) => DECK_SWAP_ERROR.test(e));
const real = errors.filter((e) => !DECK_SWAP_ERROR.test(e));
check('no console errors', real.length === 0,
  `${real.length ? real.join(' | ') : 'none'}${benign.length ? `; ${benign.length} known deck.gl style-swap warning(s): ${benign[0]}` : ''}`);

await page.close();
await browser.close();

console.log('\n=== layers-demo ===');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.n}. ${r.name}`);
if (failed) {
  console.error('\nlayers-demo: FAILED');
  process.exit(1);
}
console.log(`\nlayers-demo: all ${results.length} checks passed.`);
