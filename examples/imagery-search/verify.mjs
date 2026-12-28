#!/usr/bin/env node
// Drives examples/imagery-search with Playwright against LIVE data, once for
// each of three imagery collections that agree on almost nothing: Sentinel-2
// (hive partitions, JSON assets, 12 years of scenes), NAIP (one parquet file,
// struct assets, NAD83 UTM) and OpenAerialMap (a mirror file, no declared
// columns, scenes that span time and have no instant).
//
// It is the test of what unit tests cannot reach: that a search over real
// published files returns scenes where it was asked to look, that superseding
// works against a real network, that the plan cache really removes the
// listing and footer requests, and that "Add to map" ends in pixels.
// Requires network access and serve.py on the given port.
//
// Usage: python3 serve.py 8123 &  node examples/imagery-search/verify.mjs 8123 [s2|naip|oam|pqidx]
//
// `pqidx` is a mode of its own, not a collection: the same page and the same
// default query, planned from a published index of the 2025 part's footer
// served from this repo rather than from the footer itself. See `runPqidx`.
//
// Checks look at the page and the map, not at what the library believes:
// MapLibre's own source data and layer order, pixels, the DOM, and the
// browser's network log.

import { chromium } from 'playwright';

const port = process.argv[2] ?? '8123';
const only = process.argv[3];
const base = `http://localhost:${port}/examples/imagery-search/index.html`;

// A narrower window than each preset's, for the superseding search. Each is
// known to contain scenes over the preset's view.
const CASES = {
  s2: { narrow: { start: '2025-06-20', end: '2025-06-30' } },
  naip: { narrow: { start: '2024-05-01', end: '2024-06-30' } },
  oam: { narrow: { start: '2025-10-01', end: '2025-12-31' } },
};

function diff(a, b, tol = 12) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > tol || Math.abs(a[i + 1] - b[i + 1]) > tol || Math.abs(a[i + 2] - b[i + 2]) > tol) changed++;
  }
  return changed / (a.length / 4);
}
/** A scene id inside a CSS attribute selector, from Node (there is no `CSS.escape` here). */
const attr = (value) => String(value).replace(/["\\]/g, '\\$&');
const boxesIntersect = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const ms = (t) => `${(t / 1000).toFixed(1)} s`;

const browser = await chromium.launch();
const results = [];
const timings = {};
let failed = false;
function check(collection, name, ok, detail) {
  results.push({ collection, name, ok });
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${collection}] ${name} — ${detail}`);
}

/** Every check for one collection, in a page of its own. Throws only on something no check anticipated. */
async function runCase(key, expect, page) {
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  // The browser's own account of what was fetched. A parquet response says
  // how big its file is (`Content-Range: bytes a-b/TOTAL`), which is how a
  // footer read -- one that runs to the end of the file -- is told from a row
  // read without asking the library.
  /** @type {{ url: string, method: string, kind: string }[]} */
  let network = [];
  /** Requests to epsg.io over the WHOLE session; `network` is reset part-way. */
  const epsgRequests = [];
  // A request the browser never got a response to: these are the data host's
  // or the network's, and are reported apart from the page's own errors.
  const dropped = [];
  /** Requests the PAGE cancelled (a superseded search stopping its reads). */
  const aborted = [];
  page.on('requestfailed', (req) => {
    if (req.url().startsWith(`http://localhost:${port}/`)) return;
    const why = req.failure()?.errorText ?? 'failed';
    if (/ERR_ABORTED/.test(why)) aborted.push(req.url());
    else dropped.push(`${why} ${req.url().slice(0, 90)}`);
  });
  page.on('response', (res) => {
    const req = res.request();
    const url = req.url();
    if (url.startsWith(`http://localhost:${port}/`)) return;
    if (/^https?:\/\/([^/]*\.)?epsg\.io\//.test(url)) epsgRequests.push(url);
    const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(res.headers()['content-range'] ?? '');
    let kind = 'other';
    if (/epsg\.io\//.test(url)) kind = 'epsg';
    else if (/\.parquet(\?|$)/.test(url)) kind = req.method() === 'HEAD' ? 'head' : range && Number(range[2]) === Number(range[3]) - 1 ? 'footer' : range ? 'rows' : 'whole-file';
    else if (/\.json(\?|$)/.test(url) || /\/items\/[^/]+$/.test(url)) kind = 'document';
    network.push({ url, method: req.method(), kind });
  });
  const count = (kind) => network.filter((r) => r.kind === kind).length;
  /**
   * Put the pointer somewhere that hovers nothing. NOT a corner of the map:
   * a footprint is usually under it, and the map would then hover that one
   * (an earlier version of this file did exactly that and measured its own
   * pointer).
   */
  const park = async () => {
    await page.locator('#info h1').hover();
    await page.waitForFunction(() => window.DEMO?.model.state.hovered === null, undefined, { timeout: 5000 }).catch(() => {});
  };

  const started = Date.now();
  await page.goto(`${base}?collection=${key}&verify=1`, { waitUntil: 'load' });
  await page.waitForFunction(() => /^(ready|error):/.test(document.getElementById('status')?.textContent ?? ''), undefined, { timeout: 120_000 });
  const status = await page.textContent('#status');

  // --- 1. Ready ------------------------------------------------------------------
  const info = status.startsWith('ready:') ? await page.evaluate(() => ({
    id: window.DEMO.profile.id,
    title: window.DEMO.profile.title,
    assets: window.DEMO.search.profile.assets,
    table: window.DEMO.search.profile.table,
    filters: window.DEMO.search.profile.filters.map((f) => f.column),
    credit: window.DEMO.profile.attribution?.[0]?.text ?? null,
    inputs: [...document.querySelectorAll('.cng-is-form input, .cng-is-form select')].length,
  })) : null;
  check(key, 'the page becomes ready', Boolean(info), info ? `${status} in ${ms(Date.now() - started)}; assets are ${info.assets}; time ${JSON.stringify(info.table.timeInterval ?? info.table.timeColumn)}; filters ${info.filters.join(', ')}; ${info.inputs} form controls` : `${status} ${errors.join(' | ')}`);
  if (!info) return;

  // --- 2. A search returns scenes, and their footprints are on the map --------------
  const first = await page.evaluate(async () => {
    const D = window.DEMO;
    const t0 = performance.now();
    await D.control.search();
    const elapsed = performance.now() - t0;
    const s = D.model.state;
    const features = await D.footprints();
    return {
      elapsed,
      status: s.status,
      error: s.error?.message ?? null,
      scenes: s.scenes.map((x) => ({ id: x.id, datetime: x.datetime, start: x.start, end: x.end, bbox: x.bbox })),
      area: s.area?.bboxes ?? null,
      footprints: features?.map((f) => f.properties.id) ?? null,
      cards: document.querySelectorAll('.cng-is-card').length,
      statusLine: document.querySelector('.cng-is-status')?.textContent ?? '',
      plan: s.plan ? { requests: s.plan.requests, rowGroups: s.plan.rowGroups, files: s.plan.files } : null,
    };
  });
  timings[key] = { first: first.elapsed, firstRequests: { document: count('document'), head: count('head'), footer: count('footer'), rows: count('rows') } };
  const timed = first.scenes.every((s) => s.id && (s.datetime || s.start));
  check(key, 'a search returns scenes with an id and a time', first.status === 'done' && first.scenes.length > 0 && timed,
    `${first.scenes.length} scenes in ${ms(first.elapsed)} (${first.status}${first.error ? `: ${first.error}` : ''}); "${first.statusLine.trim().slice(0, 110)}"`);
  check(key, 'one footprint and one card per scene', first.footprints?.length === first.scenes.length && first.cards === first.scenes.length && first.scenes.length > 0,
    `${first.scenes.length} scenes, ${first.footprints?.length} footprints in the map source, ${first.cards} cards`);

  // --- 3. Every scene is where the search looked ------------------------------------
  // Recomputed here from the scenes' own boxes and the searched area's.
  {
    const outside = first.scenes.filter((s) => !s.bbox || !(first.area ?? []).some((a) => boxesIntersect(a, s.bbox)));
    check(key, 'every scene intersects the searched area', first.area?.length > 0 && outside.length === 0,
      `area ${JSON.stringify(first.area?.map((b) => b.map((n) => Math.round(n * 100) / 100)))}; ${outside.length} of ${first.scenes.length} outside${outside.length ? `: ${outside.map((s) => s.id).join(', ')}` : ''}`);
  }

  // --- 4. A second search, started while the first is in flight, wins outright --------
  // "In flight" has to be true. The first version started the second search
  // in the same tick, before the first had sent anything, and so tested
  // nothing about a real network. Now the first search is left to announce
  // its plan -- its row reads go out at that moment -- and the browser's own
  // log must then show requests of its that were ABORTED.
  const abortedBefore = aborted.length;
  const race = await page.evaluate(async (narrow) => {
    const D = window.DEMO;
    const [from, to] = document.querySelectorAll('.cng-is-form input[type="date"]');
    const wide = D.control.search();
    const reading = await new Promise((resolve) => {
      const off = D.model.on('change', (s) => {
        if (!s.plan && s.status === 'searching') return;
        off();
        resolve(s.status === 'searching');
      });
    });
    await new Promise((r) => setTimeout(r, 0)); // let the reads actually leave
    from.value = narrow.start;
    to.value = narrow.end;
    const second = D.control.search();
    await Promise.all([wide, second]);
    const s = D.model.state;
    return { reading, status: s.status, time: s.time, scenes: s.scenes.map((x) => ({ id: x.id, at: x.datetime ?? x.start, end: x.end ?? x.datetime })) };
  }, expect.narrow);
  {
    const lo = Date.parse(`${expect.narrow.start}T00:00:00Z`);
    const hi = Date.parse(`${expect.narrow.end}T00:00:00Z`) + 86_400_000;
    const stray = race.scenes.filter((s) => !(Date.parse(s.end) >= lo && Date.parse(s.at) < hi));
    const stopped = aborted.length - abortedBefore;
    check(key, 'a search superseded while it is reading stops, and leaves only the new one\'s scenes', race.reading && stopped > 0 && race.status === 'done' && race.scenes.length > 0 && stray.length === 0,
      `the first search was reading: ${race.reading}; ${stopped} of its requests were aborted by the browser; ${race.scenes.length} scenes, all within ${expect.narrow.start}..${expect.narrow.end}: ${stray.length === 0}${stray.length ? ` (stray: ${stray.map((s) => `${s.id} ${s.at}`).join(', ')})` : ''}`);
  }

  // --- 5. The same search again pays for rows only -------------------------------------
  network = [];
  const repeat = await page.evaluate(async () => {
    const D = window.DEMO;
    const t0 = performance.now();
    await D.control.search();
    return { elapsed: performance.now() - t0, scenes: D.model.state.scenes.length, status: D.model.state.status };
  });
  timings[key].repeat = repeat.elapsed;
  timings[key].repeatRequests = { document: count('document'), head: count('head'), footer: count('footer'), rows: count('rows') };
  check(key, 'a repeated search makes no listing or footer request', repeat.status === 'done' && repeat.scenes === race.scenes.length && count('document') === 0 && count('head') === 0 && count('footer') === 0 && count('rows') > 0,
    `${ms(repeat.elapsed)} (the first search took ${ms(first.elapsed)}); requests: ${count('rows')} row reads, ${count('footer')} footers, ${count('head')} HEADs, ${count('document')} documents`);

  // --- 6. Hovering a card highlights its footprint, and the reverse ----------------------
  {
    const firstId = race.scenes[0].id;
    // What the map looks like inside the first scene before anything is hovered...
    const sampleFirst = () => page.evaluate(async () => {
      const D = window.DEMO;
      const bbox = D.model.state.scenes[0].bbox;
      const view = D.viewBox();
      await D.settle();
      return D.grab([Math.max(bbox[0], view[0]), Math.max(bbox[1], view[1]), Math.min(bbox[2], view[2]), Math.min(bbox[3], view[3])]);
    });
    const plain = await sampleFirst();
    await page.locator('.cng-is-card').first().hover();
    const hovered = await page.evaluate(async () => (await window.DEMO.footprints()).filter((f) => f.properties.hovered).map((f) => f.properties.id));
    // ...and with its card hovered: the highlight has to be something a person can SEE.
    const tinted = diff(plain, await sampleFirst(), 6);
    check(key, 'a hovered footprint is visibly highlighted', tinted > 0.5,
      `${(tinted * 100).toFixed(0)}% of the pixels inside the first scene change when its card is hovered`);
    // The other half, found live: footprints that are NOT hovered must not
    // tint the map. Scenes overlap, and a faint fill on each of 27 stacked
    // into solid colour over the basemap and over an added image. So: with
    // nothing hovered, hiding every footprint may change outlines only.
    await park();
    const unhovered = await page.evaluate(async () => {
      const D = window.DEMO;
      const bbox = D.model.state.scenes[0].bbox;
      const view = D.viewBox();
      const box = [Math.max(bbox[0], view[0]), Math.max(bbox[1], view[1]), Math.min(bbox[2], view[2]), Math.min(bbox[3], view[3])];
      const layers = ['cng-layer-imagery-footprints--fill', 'cng-layer-imagery-footprints--line'];
      await D.settle();
      const shown = D.grab(box);
      for (const id of layers) D.map.setLayoutProperty(id, 'visibility', 'none');
      await D.settle();
      const hidden = D.grab(box);
      for (const id of layers) D.map.setLayoutProperty(id, 'visibility', 'visible');
      await D.settle();
      return { shown, hidden, hovered: D.model.state.hovered, count: D.model.state.scenes.length };
    });
    const tint = diff(unhovered.shown, unhovered.hidden, 6);
    check(key, 'footprints that are not hovered do not tint the map', unhovered.hovered === null && tint < 0.15,
      `${(tint * 100).toFixed(1)}% of the pixels inside the first scene differ with all ${unhovered.count} footprints shown and hidden (outlines only)`);
    // Then from the map: move to a point the top footprint covers and see which card lights up.
    await park();
    const target = await page.evaluate(async () => {
      const D = window.DEMO;
      await D.settle();
      for (const [x, y] of [[760, 480], [900, 430], [700, 620], [1000, 600], [820, 300]]) {
        const hits = D.map.queryRenderedFeatures([x, y], { layers: ['cng-layer-imagery-footprints--fill'] });
        // Which scene a point belongs to is the panel's answer, not the
        // drawing order's: footprints overlap (a week of Sentinel-2 puts
        // several on one point), and both hover and click take the one
        // highest in the list of results, so that what lights up is what a
        // click would add.
        const id = D.model.topOf(hits.map((f) => f.properties.id));
        if (id) return { x, y, id, under: hits.length };
      }
      return null;
    });
    let reverse = null;
    if (target) {
      await page.mouse.move(target.x, target.y);
      await page.mouse.move(target.x + 2, target.y + 2);
      await page.waitForFunction((id) => window.DEMO.model.state.hovered === id, target.id, { timeout: 5000 }).catch(() => {});
      reverse = await page.evaluate(() => ({ model: window.DEMO.model.state.hovered, card: document.querySelector('.cng-is-card.is-hovered')?.dataset.sceneId ?? null }));
    }
    check(key, 'hovering a card highlights its footprint, and a footprint its card', hovered.length === 1 && hovered[0] === firstId && Boolean(target) && reverse?.model === target.id && reverse?.card === target.id,
      `card ${firstId} -> footprint ${JSON.stringify(hovered)}; map point ${target ? `(${target.x}, ${target.y}) over ${target.id} (${target.under} footprints under it)` : 'none found'} -> card ${reverse?.card}`);
    await park();
  }

  // --- 6b. The Order menu orders, at once ---------------------------------------------------
  // Oldest first for every collection; then, where the collection has cloud
  // cover, least cloudy first -- which is also the scene worth adding below
  // (a deck of white cloud over a pale basemap is a poor test of "it drew").
  // Choosing an order has to change the list THEN, not at the next Search
  // (Phase 2 review, M2) -- and, since every match is already here, without
  // asking the network again.
  {
    const before = network.length;
    const sortBy = async (label) => page.evaluate(async (text) => {
      const D = window.DEMO;
      const select = [...document.querySelectorAll('.cng-is-form select')].at(-1);
      const option = [...select.options].find((o) => o.textContent === text);
      if (!option) return null;
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
      const s = D.model.state;
      return {
        status: s.status,
        error: s.error?.message ?? null,
        scenes: s.scenes.map((x) => ({ at: Date.parse(x.datetime ?? x.start), cloud: x.properties['eo:cloud_cover'] ?? null })),
        cards: [...document.querySelectorAll('.cng-is-card')].map((c) => c.dataset.sceneId).join('|') === s.scenes.map((x) => x.id).join('|'),
      };
    }, label);
    const ascending = (values) => values.every((v, i) => i === 0 || values[i - 1] <= v);
    const oldest = await sortBy('Oldest first');
    const cloud = await sortBy('Lowest cloud cover (%)');
    const oldestOk = oldest?.status === 'done' && oldest.scenes.length > 0 && oldest.cards && ascending(oldest.scenes.map((s) => s.at));
    const cloudOk = cloud === null || (cloud.status === 'done' && cloud.scenes.length > 0 && cloud.cards && ascending(cloud.scenes.map((s) => s.cloud)));
    if (cloud === null) await sortBy('Newest first');
    const asked = network.length - before;
    check(key, 'the Order menu reorders the list at once, with no new request', oldestOk && cloudOk && asked === 0,
      `oldest first: ${oldest?.scenes.length} scenes, ${oldest?.status}${oldest?.error ? ` (${oldest.error})` : ''}, in date order: ${oldestOk}; ${cloud === null ? 'no cloud cover to order by' : `least cloudy first: ${cloud.scenes.slice(0, 4).map((s) => s.cloud?.toFixed(1)).join(', ')}… (${cloud.status}${cloud.error ? `: ${cloud.error}` : ''})`}; ${asked} requests made`);
  }

  // --- 6c. Cards are kept, not rebuilt, as batches arrive (review, C6) ---------------------
  // Every arriving batch used to replace the whole list. A keyboard user on
  // the third card's button was thrown to <body>, and a card that is a new
  // element never gets `mouseenter` under a motionless pointer, so the
  // highlighted footprint went stale. A card whose scene is still a result
  // must be the SAME element at the end of the search as when it appeared.
  {
    const out = await page.evaluate(async () => {
      const D = window.DEMO;
      const list = document.querySelector('.cng-is-results');
      const run = D.control.search();
      const until = Date.now() + 120_000;
      while (list.children.length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      // Mark the elements of the first batch, as elements.
      const early = [...list.children].map((card) => {
        card.dataset.probe = '1';
        return card.dataset.sceneId;
      });
      await run;
      const cards = [...list.children];
      return { early, ids: cards.map((c) => c.dataset.sceneId), marked: cards.filter((c) => c.dataset.probe === '1').map((c) => c.dataset.sceneId) };
    });
    const survivors = out.early.filter((id) => out.ids.includes(id));
    check(key, 'a card whose scene is still a result survives the batches that follow', survivors.length > 0 && survivors.every((id) => out.marked.includes(id)),
      `${out.early.length} cards in the first batch, ${out.ids.length} at the end; ${survivors.length} of those first scenes are still results and ${survivors.filter((id) => out.marked.includes(id)).length} of them are still the same element`);
  }

  // --- 6d. A settled profile does not rebuild the form under the typist (review, C5) --------
  // `warm()` replaces `state.profile` with a settled object whose filters are
  // the same ones already on screen. The panel rebuilt the whole filter grid
  // and Order menu for it: values survived, focus and the caret did not.
  {
    const out = await page.evaluate(async () => {
      const D = window.DEMO;
      const field = document.querySelector('.cng-is-filters input[type="number"]') ?? document.querySelector('.cng-is-form select');
      if (!field) return null;
      const which = field.dataset.cngField;
      field.focus();
      // Exactly what warm() does: the same filters, as a new object.
      const profile = D.model.state.profile;
      D.model.state.profile = { ...profile, filters: (profile.filters ?? []).map((f) => ({ ...f })) };
      D.model.hover('\u0000none'); // a change, to make the panel render
      D.model.hover(null);
      await new Promise((r) => setTimeout(r, 0));
      const active = document.activeElement;
      return { which, same: active === field, stillThere: document.body.contains(field), field: active?.dataset?.cngField ?? null, tag: active?.tagName ?? null };
    });
    check(key, 'a settled profile with the same filters leaves the form, and the focus in it, alone', out === null || (out.same && out.stillThere && out.field === out.which),
      out === null ? 'this collection offers no filters and no order to type in' : `focus was in "${out.which}" and is in "${out.field}" (${out.tag}); the same element: ${out.same}`);
  }

  // --- 7. "Add to map" ends in a ready layer and in pixels --------------------------------
  {
    const firstScene = await page.evaluate(() => {
      const s = window.DEMO.model.state.scenes[0];
      return { id: s.id, bbox: s.bbox };
    });
    await page.locator('.cng-is-card [data-role="add"]').first().click();
    // The SCENE's layer, not any layer: a collection whose overview the tiles
    // service renders already has a `raster-tiles` backdrop sitting there
    // `ready`, which would end this wait before the scene had opened a file.
    await page.waitForFunction((group) => {
      const D = window.DEMO;
      return D.manager.list().some((e) => e.spec?.group === group && (e.status === 'ready' || e.status === 'error')) || Boolean(D.model.state.addError);
    }, info.id, { timeout: 120_000 }).catch(() => {});
    const added = await page.evaluate(() => {
      const D = window.DEMO;
      return {
        list: D.manager.list().map((e) => ({ id: e.id, kind: e.kind, status: e.status, group: e.spec?.group ?? null, url: e.spec?.source?.url ?? null, error: e.error?.message ?? null, note: e.note ?? null })),
        addError: D.model.state.addError ? `${D.model.state.addError.error?.code}: ${D.model.state.addError.error?.message}` : null,
        button: document.querySelector('.cng-is-card [data-role="add"]')?.dataset.state,
        pressed: document.querySelector('.cng-is-card [data-role="add"]')?.getAttribute('aria-pressed'),
        added: [...D.model.state.added],
      };
    });
    // The panel's own layers, not every layer on the map: a collection whose
    // overview the tiles service renders also has a `raster-tiles` backdrop
    // under the stack (see check 13).
    const scenesAdded = added.list.filter((e) => e.group === info.id);
    const layer = scenesAdded[0];
    const ok =
      scenesAdded.length === 1 &&
      layer.kind === 'cog' &&
      layer.status === 'ready' &&
      added.added.includes(firstScene.id) &&
      added.button === 'added' &&
      added.pressed === 'true';
    check(key, '"Add to map" adds the scene as a ready cog layer in the collection\'s group', ok,
      layer ? `${layer.id}: ${layer.kind}, ${layer.status}, group ${layer.group}; the icon shows "${added.button}" (aria-pressed=${added.pressed})${layer.error ? `; error: ${layer.error}` : ''}${layer.note ? `; note: ${layer.note}` : ''}` : `nothing was added; ${added.addError}`);

    // Review C8/C9: every button is named after its own scene, and the one
    // just clicked keeps focus -- `disabled` on the button under the
    // person's hand threw focus to <body>. Since the icons went in, the
    // second click is not a refusal but the OTHER half of the toggle: it
    // takes the layer off the map again.
    {
      const layersBefore = await page.evaluate(() => window.DEMO.manager.list().length);
      const buttons = await page.evaluate(() => {
        const first = document.querySelector('.cng-is-card [data-role="add"]');
        return {
          focused: document.activeElement === first,
          label: first?.getAttribute('aria-label') ?? null,
          title: document.querySelector('.cng-is-card .cng-is-title')?.textContent ?? '',
          pressed: first?.getAttribute('aria-pressed') ?? null,
          aria: first?.getAttribute('aria-disabled') ?? null,
          disabled: first?.disabled ?? null,
          marked: document.querySelector('.cng-is-card')?.classList.contains('is-added') ?? null,
          names: [...document.querySelectorAll('.cng-is-card [data-role="add"]')].map((b) => b.getAttribute('aria-label')),
        };
      });
      await page.locator('.cng-is-card [data-role="add"]').first().click();
      await page.waitForTimeout(600);
      const after = await page.evaluate(() => ({
        layers: window.DEMO.manager.list().length,
        added: [...window.DEMO.model.state.added],
        state: document.querySelector('.cng-is-card [data-role="add"]')?.dataset.state,
        pressed: document.querySelector('.cng-is-card [data-role="add"]')?.getAttribute('aria-pressed'),
      }));
      const distinct = new Set(buttons.names).size === buttons.names.length;
      check(key, 'each add icon is named after its scene, shows the added state, keeps focus, and a second click takes the layer off again',
        buttons.focused && buttons.pressed === 'true' && buttons.aria === null && buttons.disabled === false && buttons.label === `Added ${buttons.title}` && buttons.marked && distinct &&
          after.layers === layersBefore - 1 && !after.added.includes(firstScene.id) && after.state === 'add' && after.pressed === 'false',
        `${buttons.names.length} icons, ${new Set(buttons.names).size} distinct names, e.g. "${buttons.names[1] ?? buttons.names[0]}"; the clicked one reads "${buttons.label}" (aria-pressed=${buttons.pressed}, aria-disabled=${buttons.aria}), still focused: ${buttons.focused}; clicking it again: layers ${layersBefore} -> ${after.layers}, icon "${after.state}"`);
      // Put it back for the pixel check below.
      await page.locator('.cng-is-card [data-role="add"]').first().click();
      await page.waitForFunction((id) => window.DEMO.model.state.added.has(id), firstScene.id, { timeout: 120_000 }).catch(() => {});
    }

    // Pixels: the part of the scene that is in view, with the layer shown and
    // hidden. Polled, because tiles arrive after the layer is "ready".
    //
    // Only pixels inside the scene's FOOTPRINT are counted, not its bounding
    // box: a Sentinel-2 scene is often a slice of its tile (the edge of the
    // satellite's swath), and the rest of the box is no-data that rightly
    // draws nothing. The first version of this check sampled the box and
    // failed on a scene that was drawing perfectly.
    let drew = { inside: 0, changed: 0, box: 0 };
    let waited = 0;
    if (ok) {
      const t0 = Date.now();
      while (Date.now() - t0 < 90_000) {
        drew = await page.evaluate(async ({ id, bbox }) => {
          const D = window.DEMO;
          const scene = D.model.state.scenes.find((s) => `${D.profile.id}:${s.id}` === id);
          const view = D.viewBox();
          const box = [Math.max(bbox[0], view[0]), Math.max(bbox[1], view[1]), Math.min(bbox[2], view[2]), Math.min(bbox[3], view[3])];
          // Outer rings only; even-odd.
          const rings = scene.geometry?.type === 'Polygon' ? [scene.geometry.coordinates[0]] : scene.geometry?.type === 'MultiPolygon' ? scene.geometry.coordinates.map((p) => p[0]) : null;
          const inRing = ([x, y], ring) => {
            let hit = false;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
              const [xi, yi] = ring[i], [xj, yj] = ring[j];
              if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
            }
            return hit;
          };
          await D.settle();
          const shown = D.grabWithCoords(box);
          D.manager.setVisible(id, false);
          await D.settle();
          const hidden = D.grabWithCoords(box);
          D.manager.setVisible(id, true);
          await D.settle();
          let inside = 0, changed = 0, boxChanged = 0;
          for (let p = 0; p < shown.coords.length; p++) {
            const i = p * 4;
            const differs = Math.abs(shown.pixels[i] - hidden.pixels[i]) > 12 || Math.abs(shown.pixels[i + 1] - hidden.pixels[i + 1]) > 12 || Math.abs(shown.pixels[i + 2] - hidden.pixels[i + 2]) > 12;
            if (differs) boxChanged++;
            if (rings && !rings.some((ring) => inRing(shown.coords[p], ring))) continue;
            inside++;
            if (differs) changed++;
          }
          return { inside: inside / shown.coords.length, changed: inside ? changed / inside : 0, box: boxChanged / shown.coords.length };
        }, { id: layer.id, bbox: firstScene.bbox });
        if (drew.inside > 0.02 && drew.changed > 0.8) break;
        await page.waitForTimeout(1500);
      }
      waited = Date.now() - t0;
    }
    check(key, 'the added scene draws', drew.inside > 0.02 && drew.changed > 0.8,
      `${(drew.changed * 100).toFixed(1)}% of the pixels inside its footprint change when it is hidden (the footprint is ${(drew.inside * 100).toFixed(0)}% of the part of its bounding box in view; ${(drew.box * 100).toFixed(1)}% of that whole box changes), after ${ms(waited)}; ${layer?.url ?? ''}`);

    // --- 8. The footprints stay above the imagery, under the labels ----------------------
    const order = await page.evaluate(() => {
      const D = window.DEMO;
      const all = D.map.getLayersOrder();
      const label = all.find((id) => !id.startsWith('cng-layer-') && !id.startsWith('deck-maplibre-layer-group') && D.map.getLayer(id)?.type === 'symbol');
      return {
        fill: all.indexOf('cng-layer-imagery-footprints--fill'),
        line: all.indexOf('cng-layer-imagery-footprints--line'),
        label: all.indexOf(label),
        deck: all.map((id, i) => (id.startsWith('deck-maplibre-layer-group') ? i : -1)).filter((i) => i >= 0),
        labelId: label,
      };
    });
    check(key, 'footprints are drawn above the added image and below the labels', order.deck.length > 0 && order.deck.every((i) => i < order.fill) && order.line === order.fill + 1 && order.label === order.line + 1,
      `deck.gl group at ${JSON.stringify(order.deck)}, fill ${order.fill}, line ${order.line}, first label "${order.labelId}" at ${order.label}`);

    // --- 9. Credit ------------------------------------------------------------------------
    const credit = await page.evaluate(() => ({
      map: [...document.querySelectorAll('.cng-layer-attribution, .maplibregl-ctrl-attrib')].map((el) => el.textContent.trim()).join(' || '),
      panel: document.querySelector('.cng-is-credit')?.textContent.trim() ?? '',
    }));
    check(key, "the collection's credit is displayed, on the map and in the panel", Boolean(info.credit) && credit.map.includes(info.credit) && credit.panel.includes(info.credit),
      `"${info.credit}" — panel: "${credit.panel}"`);
  }

  // --- 9a. One click adds, two zoom, and they do not fight --------------------------------
  //
  // The card's own click handling, the zoom icon, a click on a footprint and
  // "Add all" all go through the same two model primitives (`toggle` and
  // `focus`); these checks are that the DOM and the map really reach them.
  {
    await park();
    // A card that is not already on the map. By now the narrow search of
    // check 4 may have left only one scene, and check 7 may have added it --
    // in which case take it off again, which is the primitive under test
    // anyway.
    const target = await page.evaluate(() => {
      const D = window.DEMO;
      let scene = D.model.state.scenes.find((s) => !D.model.state.added.has(s.id));
      if (!scene && D.model.state.scenes.length) {
        scene = D.model.state.scenes[0];
        D.model.remove(scene.id);
      }
      return scene ? { id: scene.id, bbox: scene.bbox } : null;
    });
    if (!target) {
      check(key, 'a single click on a card adds the scene and a second one takes it off', false, 'every scene found is already on the map');
    } else {
      const card = page.locator(`.cng-is-card[data-scene-id="${attr(target.id)}"] .cng-is-card-main`);
      await card.click();
      const addedByClick = await page
        .waitForFunction((id) => window.DEMO.model.state.added.has(id) || window.DEMO.model.state.adding.has(id), target.id, { timeout: 20_000 })
        .then(() => true)
        .catch(() => false);
      await page.waitForFunction((id) => !window.DEMO.model.state.adding.has(id), target.id, { timeout: 120_000 }).catch(() => {});
      const onMap = await page.evaluate((id) => ({ added: window.DEMO.model.state.added.has(id), layers: window.DEMO.manager.list().length }), target.id);
      await card.click();
      const goneAgain = await page
        .waitForFunction((id) => !window.DEMO.model.state.added.has(id), target.id, { timeout: 20_000 })
        .then(() => true)
        .catch(() => false);
      check(key, 'a single click on a card adds the scene and a second one takes it off', addedByClick && onMap.added && goneAgain,
        `${target.id}: click -> added ${onMap.added} (${onMap.layers} layers), click again -> off the map ${goneAgain}`);
    }

    // Double click: the map moves to the scene and NOTHING is added -- the
    // pending single click is dropped by the second one.
    if (target) {
      const before = await page.evaluate(() => ({ center: window.DEMO.map.getCenter().toArray(), zoom: window.DEMO.map.getZoom(), added: [...window.DEMO.model.state.added] }));
      await page.locator(`.cng-is-card[data-scene-id="${attr(target.id)}"] .cng-is-card-main`).dblclick();
      await page.waitForTimeout(1200); // longer than CLICK_DELAY_MS: a straggling single click would have fired
      const after = await page.evaluate(() => ({ center: window.DEMO.map.getCenter().toArray(), zoom: window.DEMO.map.getZoom(), added: [...window.DEMO.model.state.added], adding: [...window.DEMO.model.state.adding] }));
      const moved = after.center[0] !== before.center[0] || after.center[1] !== before.center[1] || after.zoom !== before.zoom;
      const inside = after.center[0] >= target.bbox[0] - 0.01 && after.center[0] <= target.bbox[2] + 0.01 && after.center[1] >= target.bbox[1] - 0.01 && after.center[1] <= target.bbox[3] + 0.01;
      check(key, 'a double click zooms to the scene and adds nothing', moved && inside && after.added.length === before.added.length && after.adding.length === 0,
        `centre ${before.center.map((n) => n.toFixed(3))} z${before.zoom.toFixed(1)} -> ${after.center.map((n) => n.toFixed(3))} z${after.zoom.toFixed(1)}; inside the footprint's box: ${inside}; added ${before.added.length} -> ${after.added.length}`);
      // Back to where this collection's checks expect to be looking.
      await page.evaluate(({ center, zoom }) => window.DEMO.map.jumpTo({ center, zoom }), before);
      await page.waitForTimeout(300);
    }

    // A double click on an ICON is two presses of that icon, NOT a zoom: an
    // impatient second press of Add toggles the scene again (a toggle pressed
    // twice is where it started) and must leave the map exactly where it was
    // (review, I1 -- it used to zoom).
    if (target) {
      const before = await page.evaluate(() => ({ center: window.DEMO.map.getCenter().toArray(), zoom: window.DEMO.map.getZoom() }));
      await page.locator(`.cng-is-card[data-scene-id="${attr(target.id)}"] [data-role="add"]`).dblclick();
      await page.waitForTimeout(1200);
      const after = await page.evaluate((id) => ({
        center: window.DEMO.map.getCenter().toArray(),
        zoom: window.DEMO.map.getZoom(),
        added: window.DEMO.model.state.added.has(id),
        adding: window.DEMO.model.state.adding.has(id),
      }), target.id);
      const still = after.center[0] === before.center[0] && after.center[1] === before.center[1] && after.zoom === before.zoom;
      check(key, 'a double click on the add icon presses it twice and does not move the map', still,
        `centre ${before.center.map((n) => n.toFixed(3))} z${before.zoom.toFixed(1)} -> ${after.center.map((n) => n.toFixed(3))} z${after.zoom.toFixed(1)}; the scene ended ${after.added ? 'on the map' : after.adding ? 'still loading' : 'off the map'} (two presses of a toggle)`);
      // Leave nothing of this check behind, whichever way the two presses fell.
      await page.waitForFunction((id) => !window.DEMO.model.state.adding.has(id), target.id, { timeout: 120_000 }).catch(() => {});
      await page.evaluate((id) => window.DEMO.model.remove(id), target.id);
    }

    // The zoom icon does the same thing from the keyboard path.
    if (target) {
      const out = await page.evaluate(async (id) => {
        const D = window.DEMO;
        const before = { center: D.map.getCenter().toArray(), zoom: D.map.getZoom() };
        const button = document.querySelector(`.cng-is-card[data-scene-id="${CSS.escape(id)}"] [data-role="zoom"]`);
        const label = button?.getAttribute('aria-label') ?? null;
        button?.click();
        await new Promise((r) => setTimeout(r, 800));
        return { before, label, after: { center: D.map.getCenter().toArray(), zoom: D.map.getZoom() }, added: [...D.model.state.added].length };
      }, target.id);
      const moved = out.after.center[0] !== out.before.center[0] || out.after.zoom !== out.before.zoom;
      check(key, "a card's zoom icon moves the map and is named after its scene", moved && /^Zoom to /.test(out.label ?? ''),
        `"${out.label}": centre ${out.before.center.map((n) => n.toFixed(3))} -> ${out.after.center.map((n) => n.toFixed(3))}, z${out.before.zoom.toFixed(1)} -> ${out.after.zoom.toFixed(1)}`);
    }

    // --- a click on a footprint, on the MAP ------------------------------------
    // The same action the card's add gives, for whichever scene is highest in
    // the list of results at that point.
    {
      const aim = await page.evaluate(() => {
        const D = window.DEMO;
        const canvas = D.map.getCanvas().getBoundingClientRect();
        const panel = document.querySelector('.cng-imagery-search')?.getBoundingClientRect();
        // A grid of candidate points, skipping anything under the panels.
        for (let fx = 0.3; fx <= 0.95; fx += 0.08) {
          for (let fy = 0.2; fy <= 0.9; fy += 0.08) {
            const point = [canvas.width * fx, canvas.height * fy];
            if (panel && point[0] < panel.right - canvas.left + 10 && point[1] < panel.bottom - canvas.top + 10) continue;
            const features = D.map.queryRenderedFeatures(point, { layers: ['cng-layer-imagery-footprints--fill'] });
            const id = D.model.topOf(features.map((f) => f.properties?.id));
            if (id && !D.model.state.added.has(id)) return { point, id, x: canvas.left + point[0], y: canvas.top + point[1] };
          }
        }
        return null;
      });
      if (!aim) {
        check(key, 'clicking a footprint adds the top result at that point', false, 'no footprint of an unadded scene was reachable on the map');
      } else {
        await page.mouse.click(aim.x, aim.y);
        const landed = await page
          .waitForFunction((id) => window.DEMO.model.state.added.has(id) || window.DEMO.model.state.adding.has(id), aim.id, { timeout: 20_000 })
          .then(() => true)
          .catch(() => false);
        await page.waitForFunction((id) => !window.DEMO.model.state.adding.has(id), aim.id, { timeout: 120_000 }).catch(() => {});
        const state = await page.evaluate((id) => ({ added: window.DEMO.model.state.added.has(id), error: window.DEMO.model.state.addError?.error?.message ?? null }), aim.id);
        check(key, 'clicking a footprint adds the top result at that point', landed && state.added,
          `clicked ${aim.point.map((n) => Math.round(n))} -> ${aim.id}${state.error ? `; add error: ${state.error}` : ''}`);
      }
    }

    // --- "Add all" -------------------------------------------------------------
    // Started and then stopped: this check is that the run reports itself and
    // that stopping it keeps what it had already added -- not that a browser
    // will hold ten COGs at once.
    {
      const labelBefore = await page.evaluate(() => {
        const D = window.DEMO;
        // Something must be left to add, or the button is "All added" and
        // this check would be measuring its own setup.
        const spare = D.model.state.scenes.find((s) => D.model.state.added.has(s.id));
        if (D.model.state.scenes.every((s) => D.model.state.added.has(s.id)) && spare) D.model.remove(spare.id);
        const b = document.querySelector('[data-role="add-all"]');
        return { text: b?.textContent ?? null, hidden: b?.hidden ?? null, added: [...D.model.state.added].length };
      });
      // What the panel said WHILE it ran is recorded as it happens, not
      // sampled afterwards: a list the search has narrowed to one scene can
      // be done before any poll of ours comes round.
      const seen = await page.evaluate(async () => {
        const D = window.DEMO;
        const frames = [];
        const off = D.model.on('change', () => {
          frames.push({
            text: document.querySelector('[data-role="add-all"]')?.textContent ?? null,
            line: document.querySelector('.cng-is-status-line')?.textContent ?? '',
            running: D.model.state.addingAll !== null,
          });
        });
        // Dispatched, not `locator.click()`: an aria-disabled button is one
        // Playwright refuses to click, and whether this one is disabled is
        // part of what is being checked (W8).
        document.querySelector('[data-role="add-all"]')?.click();
        // Stop it as soon as one scene has landed. With a longer list that
        // leaves the rest unadded, which is the point of a Stop button.
        await new Promise((resolve) => {
          const done = () => D.model.state.addingAll === null || D.model.state.addingAll.done >= 1;
          const tick = () => (done() ? resolve() : setTimeout(tick, 50));
          tick();
        });
        const left = D.model.state.addingAll ? D.model.state.addingAll.total - D.model.state.addingAll.done : 0;
        D.model.cancelAddAll();
        await new Promise((r) => setTimeout(r, 300));
        off();
        return {
          frames,
          left,
          after: {
            text: document.querySelector('[data-role="add-all"]')?.textContent ?? null,
            added: [...D.model.state.added].length,
            run: D.model.state.addingAll,
          },
        };
      });
      const during = seen.frames.find((f) => f.running) ?? { text: null, line: '' };
      const after = seen.after;
      check(key, '"Add all" runs down the top of the list, says so, and stops where it is told',
        /^Stop \(\d+\/\d+\)$/.test(during.text ?? '') && /^Adding \d+ of [\d,]+ scenes? to the map…$/.test(during.line) && after.run === null && after.added > labelBefore.added,
        `"${labelBefore.text}" -> "${during.text}" ("${during.line}") -> "${after.text}"; ${labelBefore.added} scenes on the map -> ${after.added}, ${seen.left} left unadded when it was stopped`);
    }

    // --- "Zoom to" in the layer panel ------------------------------------------
    {
      const out = await page.evaluate(async () => {
        const D = window.DEMO;
        const rows = [...document.querySelectorAll('.layer-control-item[data-layer-id]')];
        const withButton = rows.filter((r) => r.querySelector('.cng-layer-zoom-btn'));
        const row = withButton.find((r) => D.manager.get(r.dataset.layerId)?.bbox);
        if (!row) return { rows: rows.length, buttons: withButton.length, moved: false, label: null };
        const bbox = D.manager.get(row.dataset.layerId).bbox;
        D.map.jumpTo({ center: [0, 0], zoom: 1 });
        await new Promise((r) => setTimeout(r, 200));
        const button = row.querySelector('.cng-layer-zoom-btn');
        const label = button.getAttribute('aria-label');
        // `fitBounds` eases there; from the whole world to one scene that
        // takes longer than any fixed wait worth writing.
        const landed = new Promise((resolve) => D.map.once('moveend', resolve));
        button.click();
        await Promise.race([landed, new Promise((r) => setTimeout(r, 8000))]);
        const centre = D.map.getCenter().toArray();
        return {
          rows: rows.length,
          buttons: withButton.length,
          label,
          bbox,
          centre,
          moved: centre[0] >= bbox[0] - 0.5 && centre[0] <= bbox[2] + 0.5 && centre[1] >= bbox[1] - 0.5 && centre[1] <= bbox[3] + 0.5,
        };
      });
      check(key, 'the layer panel has a "zoom to" on every row that knows where it is, and it moves the map', out.buttons > 0 && out.moved && /^Zoom to /.test(out.label ?? ''),
        `${out.buttons} of ${out.rows} rows have one; "${out.label}" moved the view to ${out.centre?.map((n) => n.toFixed(2))} inside ${JSON.stringify(out.bbox)}`);
    }
  }

  // --- 9b. The panel's words stay put (Phase 2 review, I5) -------------------------------------
  // Hovering a card used to rebuild the whole status: an opened narration
  // snapped shut, and the announced line was re-inserted for a screen reader
  // on every pointer move.
  {
    await park();
    const out = await page.evaluate(async () => {
      const details = document.querySelector('.cng-is-plan');
      const live = document.querySelector('.cng-is-status-line');
      details.open = true;
      let mutations = 0;
      const observer = new MutationObserver((records) => { mutations += records.length; });
      observer.observe(live, { childList: true, characterData: true, subtree: true });
      const cards = [...document.querySelectorAll('.cng-is-card')];
      for (const card of cards.slice(0, 3)) {
        // Hover is delegated to the list now, so these have to bubble.
        card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        card.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 50));
      observer.disconnect();
      return { open: details.open, mutations, hidden: details.hidden, stages: details.querySelectorAll('li').length, live: live.getAttribute('aria-live'), text: live.textContent };
    });
    check(key, 'hovering does not close the plan narration or re-announce the status', out.open && !out.hidden && out.stages > 0 && out.mutations === 0 && out.live === 'polite',
      `narration open after three hovers: ${out.open} (${out.stages} stages); ${out.mutations} changes to the live region ("${out.text}")`);
  }

  // --- 9b2. An add error for a scene that is off screen (review, C2) --------------------------
  // `addError` is one slot keyed by scene id, painted by a loop over the
  // cards on screen. When the list has moved on -- another keystroke, or a
  // `moveend` re-ran the search while the scene's assets were being read --
  // there is no card to paint it on, and the message was simply dropped.
  {
    const out = await page.evaluate(async () => {
      const D = window.DEMO;
      const line = document.querySelector('.cng-is-status-line');
      const before = line.textContent;
      D.model.state.addError = { id: 'a-scene-that-is-not-a-result', title: 'Scene of Somewhere', error: new Error('its files could not be worked out') };
      D.model.hover('\u0000none'); // a change, to make the panel render
      D.model.hover(null);
      await new Promise((r) => setTimeout(r, 0));
      const said = { text: line.textContent, error: document.querySelector('.cng-is-status').classList.contains('is-error'), cards: [...document.querySelectorAll('.cng-is-card-error')].map((n) => n.textContent).filter(Boolean) };
      D.model.state.addError = undefined;
      D.model.hover('\u0000none');
      D.model.hover(null);
      await new Promise((r) => setTimeout(r, 0));
      return { before, said, after: line.textContent };
    });
    check(key, 'an add error for a scene that is off screen is said in the status line, named',
      out.said.text.includes('Scene of Somewhere') && out.said.text.includes('could not be worked out') && out.said.error && out.said.cards.length === 0 && out.after === out.before,
      `the status line said "${out.said.text}" (error tone: ${out.said.error}); ${out.said.cards.length} card errors; back to "${out.after}" afterwards`);
  }

  // --- 9c. `map.setStyle()` (Phase 2 review, I3) -------------------------------------------------
  // The footprints are style layers, and a new style drops them. They have to
  // come back by themselves -- above the image, which the manager restores.
  {
    const out = await page.evaluate(async () => {
      const D = window.DEMO;
      const before = (await D.footprints())?.length ?? 0;
      const loaded = new Promise((resolve) => D.map.once('style.load', resolve));
      D.map.setStyle(D.styleUrl, { diff: false });
      await loaded;
      await new Promise((resolve) => D.map.once('idle', resolve));
      await D.settle();
      const all = D.map.getLayersOrder();
      const label = all.find((id) => !id.startsWith('cng-layer-') && !id.startsWith('deck-maplibre-layer-group') && D.map.getLayer(id)?.type === 'symbol');
      return {
        before,
        after: (await D.footprints())?.length ?? null,
        fill: all.indexOf('cng-layer-imagery-footprints--fill'),
        line: all.indexOf('cng-layer-imagery-footprints--line'),
        label: all.indexOf(label),
        deck: all.map((id, i) => (id.startsWith('deck-maplibre-layer-group') ? i : -1)).filter((i) => i >= 0),
        layers: D.manager.list().map((e) => e.status),
      };
    });
    check(key, 'after map.setStyle() the footprints are back, above the image and below the labels',
      out.before > 0 && out.after === out.before && out.fill >= 0 && out.line === out.fill + 1 && out.label === out.line + 1 && out.deck.length > 0 && out.deck.every((i) => i < out.fill),
      `${out.after} of ${out.before} footprints; deck.gl group at ${JSON.stringify(out.deck)}, fill ${out.fill}, line ${out.line}, first label at ${out.label}; layers ${out.layers.join(', ')}`);
  }

  // --- 9d. Remove the control and add it again (Phase 2 review, I4) --------------------------------
  // What a React wrapper does to one instance: mount, unmount, mount.
  {
    const out = await page.evaluate(async () => {
      const D = window.DEMO;
      D.map.removeControl(D.control);
      const gone = {
        panels: document.querySelectorAll('.cng-imagery-search').length,
        source: Boolean(D.map.getSource('cng-layer-imagery-footprints')),
        layers: D.map.getLayersOrder().filter((id) => id.startsWith('cng-layer-imagery-footprints')).length,
      };
      D.map.addControl(D.control, 'top-left');
      await D.control.ready;
      await D.control.search();
      const s = D.model.state;
      return {
        gone,
        panels: document.querySelectorAll('.cng-imagery-search').length,
        title: document.querySelector('.cng-is-header h3')?.textContent ?? '',
        status: s.status,
        scenes: s.scenes.length,
        cards: document.querySelectorAll('.cng-is-card').length,
        footprints: (await D.footprints())?.length ?? null,
      };
    });
    check(key, 'the control can be removed and added again', out.gone.panels === 0 && !out.gone.source && out.gone.layers === 0 && out.panels === 1 && Boolean(out.title) && out.status === 'done' && out.scenes > 0 && out.cards === out.scenes && out.footprints === out.scenes,
      `removed: ${out.gone.panels} panels, source left: ${out.gone.source}, ${out.gone.layers} layers left; added again: "${out.title}", ${out.status}, ${out.scenes} scenes, ${out.cards} cards, ${out.footprints} footprints`);
  }

  // --- 9e. What tiles.portolan-sdi.org serves, and what it does not ---------------------
  //
  // The service's index keys collection-level COGs, collection item mirrors
  // and zarr -- not per-item asset hrefs. So a collection whose overview it
  // holds gets a server-rendered backdrop (NAIP's national overview, the one
  // file of these three collections it holds), and every scene stays on the
  // client-side COG path. This check is that the page REPORTS which, and that
  // anything it moved over really draws from the service.
  {
    const tiles = await page.evaluate(() => {
      const D = window.DEMO;
      const served = D.manager.list().filter((e) => e.kind === 'raster-tiles');
      return {
        ...D.tiles,
        layers: served.map((e) => ({ id: e.id, status: e.status, tiles: e.spec?.source?.tiles ?? [], maxzoom: e.spec?.source?.maxzoom ?? null })),
        status: document.getElementById('status')?.textContent ?? '',
      };
    });
    const fromService = tiles.layers.every((l) => l.tiles.every((t) => t.startsWith(tiles.service)) && l.status !== 'error');
    const counted = tiles.layers.length === tiles.moved.length;
    const said = tiles.moved.length ? tiles.status.includes('served by') : tiles.status.includes('holds none of this collection');
    check(key, 'collection files the tiles service holds are drawn as server tiles, and the page says which', !tiles.error && fromService && counted && said,
      tiles.moved.length
        ? `${tiles.moved.length} moved over: ${tiles.moved.map((m) => `${m.id} -> ${m.tilesetId}/${m.preset}`).join(', ')}; layers ${tiles.layers.map((l) => `${l.id} (${l.status}, maxzoom ${l.maxzoom})`).join(', ')}`
        : `nothing moved over; ${tiles.kept.length} collection COG(s) the service does not hold: ${tiles.kept.map((k) => k.url).join(', ') || 'none'}; scenes stay on the client-side COG path`);
  }

  // --- 10. Thumbnails are lazy and http(s); nothing went to epsg.io; no console errors -----
  {
    const thumbs = await page.evaluate(() => [...document.querySelectorAll('.cng-is-card img')].map((img) => ({ lazy: img.loading === 'lazy', http: /^https?:\/\//.test(img.getAttribute('src') ?? '') })));
    check(key, 'thumbnails are lazy and from http(s) only', thumbs.every((t) => t.lazy && t.http), `${thumbs.length} thumbnail images`);
    check(key, 'no request went to epsg.io', epsgRequests.length === 0, `${epsgRequests.length} requests${epsgRequests.length ? `: ${epsgRequests.join(', ')}` : ''}`);
    // A request the network dropped, or that the data host answered with a
    // 5xx, is logged by the browser as a console error. Every search above
    // still had to succeed for its check to pass -- the reader makes a failed
    // read once more -- so these are the system working: reported, not
    // failed. (Seen live: two HTTP 520s and a QUIC drop in one run, all
    // checks green.) A 4xx is not excused: that is a wrong request.
    const hostTrouble = (e) => /Failed to load resource: (net::ERR_|the server responded with a status of 5\d\d)/.test(e);
    const own = errors.filter((e) => !hostTrouble(e));
    const excused = errors.length - own.length;
    check(key, 'no console errors', own.length === 0,
      `${own.length ? own.join(' | ').slice(0, 600) : 'none of the page\'s own'}${excused ? `; ${excused} from the data host or network (5xx or a dropped request), each retried${dropped.length ? `: ${dropped.join(' | ').slice(0, 200)}` : ''}` : ''}`);
  }
}

/**
 * `pqidx`: the same page, the same default query, planned from a PUBLISHED
 * INDEX of the 2025 part's footer instead of the footer itself
 * (spec-draft/parquet-sidecar.md §12's "validating the client end to end").
 *
 * Nothing on the data host changes: an index's offsets are absolute, so it
 * may be served from anywhere, and here it is served from this repo's own
 * `serve.py` while the 6.31 GB parquet is read live from source.coop. That is
 * the whole point of the mode -- the feature can be proved before any
 * publisher republishes.
 *
 * The index itself is generated, never committed (400 KB), by:
 *
 *   node tools/make-parquet-index.mjs \
 *     https://data.source.coop/tge-labs/s2-stac-geoparquet/sentinel-2-c1-l2a/year=2025/items.parquet \
 *     --columns id,datetime,bbox,geometry,eo:cloud_cover,thumbnail_url,links,platform,constellation \
 *     --stats datetime,eo:cloud_cover \
 *     --out examples/imagery-search/.pqidx/'year=2025.items.pqidx.json'
 *
 * `.pqidx/` is gitignored. Set PQIDX_DIR to serve one from elsewhere.
 */
async function runPqidx(page) {
  const key = 'pqidx';
  const { existsSync, readdirSync, statSync } = await import('node:fs');
  const dir = process.env.PQIDX_DIR ?? new URL('./.pqidx/', import.meta.url).pathname;
  const file = 'year=2025.items.pqidx.json';
  if (!existsSync(`${dir}${file}`)) {
    check(key, 'the generated index is there to serve', false,
      `${dir}${file} is missing -- generate it with tools/make-parquet-index.mjs (see this file's comment)${existsSync(dir) ? `; the directory holds ${readdirSync(dir).join(', ') || '(nothing)'}` : ''}`);
    return;
  }
  const indexBytes = statSync(`${dir}${file}`).size;
  // The template is filled from each part's URL: `{parent}` is its last
  // directory segment (`year=2025`), `{name}` the file's basename. Only the
  // part a June 2025 window selects is ever asked for; every other part's
  // index would 404 and fall back to the footer, which is why `indexNaming`
  // is opt-in.
  const template = `http://localhost:${port}/examples/imagery-search/.pqidx/{parent}.{name}.pqidx.json`;

  /** Load the page once and run the default search, logging every request. */
  const run = async (usePqidx) => {
    const requests = [];
    const errors = [];
    const t0 = Date.now();
    // The index's own path, NOT the page URL -- which carries the template in
    // its query string and so matches a naive `includes('.pqidx.json')`.
    const isIndex = (url) => /\.pqidx\.json$/.test(url.split('?')[0]);
    const onResponse = (res) => {
      const url = res.request().url();
      if (url.startsWith(`http://localhost:${port}/`) && !isIndex(url)) return;
      const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(res.headers()['content-range'] ?? '');
      const bytes = Number(res.headers()['content-length'] ?? 0);
      requests.push({
        url,
        at: Date.now() - t0,
        bytes: Number.isFinite(bytes) ? bytes : 0,
        // A footer read is the one that runs to the END of the file.
        footer: Boolean(range) && Number(range[2]) === Number(range[3]) - 1,
        index: isIndex(url),
        parquet: /\.parquet(\?|$)/.test(url),
      });
    };
    const onError = (m) => { if (m.type() === 'error') errors.push(m.text()); };
    page.on('response', onResponse);
    page.on('console', onError);
    try {
      const started = Date.now();
      const url = `${base}?collection=s2&verify=1${usePqidx ? `&pqidx=${encodeURIComponent(template)}` : ''}`;
      await page.goto(url, { waitUntil: 'load' });
      await page.waitForFunction(() => /^(ready|error):/.test(document.getElementById('status')?.textContent ?? ''), undefined, { timeout: 120_000 });
      const warmed = Date.now() - started;
      const out = await page.evaluate(async () => {
        const D = window.DEMO;
        const t0 = performance.now();
        let firstSceneAt = null;
        const off = D.model.on('change', (s) => { if (firstSceneAt === null && s.scenes.length > 0) firstSceneAt = performance.now() - t0; });
        await D.control.search();
        off();
        const s = D.model.state;
        return {
          elapsed: performance.now() - t0,
          firstSceneAt,
          status: s.status,
          error: s.error?.message ?? null,
          scenes: s.scenes.map((x) => x.id),
          plan: s.plan ? { prune: s.plan.prune, files: s.plan.files, rowGroups: s.plan.rowGroups, requests: s.plan.requests, metadataSource: s.plan.metadataSource, warnings: s.plan.warnings.map((w) => w.code) } : null,
        };
      });
      return { ...out, warmed, requests, errors };
    } finally {
      page.off('response', onResponse);
      page.off('console', onError);
    }
  };

  const viaIndex = await run(true);
  const viaFooter = await run(false);
  if (!viaIndex.plan || !viaFooter.plan) {
    check(key, 'both runs searched', false, `index run: ${viaIndex.status} ${viaIndex.error ?? ''}; footer run: ${viaFooter.status} ${viaFooter.error ?? ''}`);
    return;
  }

  const of = (run, pred) => run.requests.filter(pred);
  const bytes = (rows) => rows.reduce((n, r) => n + r.bytes, 0);
  const items2025 = (r) => r.parquet && r.url.includes('year=2025/items.parquet');

  // 1. The footer of the 6.31 GB file was never touched.
  const footerReads = of(viaIndex, (r) => items2025(r) && r.footer);
  const indexReads = of(viaIndex, (r) => r.index);
  check(key, 'the index replaced the footer: no footer-range request to items.parquet', footerReads.length === 0 && indexReads.length === 1,
    `${footerReads.length} footer reads of items.parquet (the footer path made ${of(viaFooter, (r) => items2025(r) && r.footer).length}); ${indexReads.length} index fetch of ${(indexBytes / 1e3).toFixed(0)} KB, at ${indexReads.map((r) => `${r.at}ms`).join(', ')} -- the warm's, which the search then found in the plan cache`);

  // 2. metadataSource says so, and nothing was warned about.
  check(key, "the plan says metadataSource: 'index'", viaIndex.plan.metadataSource === 'index' && viaFooter.plan.metadataSource === 'footer',
    `index run: ${viaIndex.plan.metadataSource}, warnings ${JSON.stringify(viaIndex.plan.warnings)}; footer run: ${viaFooter.plan.metadataSource}`);

  // 3. The pruning narration is identical, stage for stage, basis included.
  const same = JSON.stringify(viaIndex.plan.prune) === JSON.stringify(viaFooter.plan.prune);
  const rg = viaIndex.plan.prune.find((s) => s.stage === 'row-group-bbox');
  check(key, 'est.prune is identical to the footer path, down to the basis', same && rg?.before > 100 && rg.after < rg.before / 5,
    `row-group-bbox ${rg?.before} -> ${rg?.after} by '${rg?.basis}'; every stage equal: ${same}${same ? '' : `\n  index:  ${JSON.stringify(viaIndex.plan.prune)}\n  footer: ${JSON.stringify(viaFooter.plan.prune)}`}`);

  // 4. The answer itself.
  check(key, 'the scene list is identical to the footer path\'s', viaIndex.scenes.length > 0 && viaIndex.scenes.join('|') === viaFooter.scenes.join('|'),
    `${viaIndex.scenes.length} scenes either way; files ${JSON.stringify(viaIndex.plan.files)} vs ${JSON.stringify(viaFooter.plan.files)}; rowGroups ${JSON.stringify(viaIndex.plan.rowGroups)} vs ${JSON.stringify(viaFooter.plan.rowGroups)}`);

  // 5. And what it cost, both ways. Reported, not asserted: every request to
  //    this host varies by seconds run to run, so a threshold here would be
  //    a coin toss (AGENTS.md recipe 7 says the same of the cold footer).
  // The split between "metadata" and "rows" cannot be read off the request
  // log alone: hyparquet's footer read is a 64 KiB tail to the end of the
  // file AND a second range for the rest of the footer, and that second one
  // looks exactly like a row read. So the parquet total is reported whole,
  // and the difference between the two runs IS the footer.
  const summary = (run, label) => {
    // STAC documents and the index -- not the basemap's tiles and styles.
    const docs = run.requests.filter((r) => r.index || /\.json$/.test(r.url.split('?')[0]));
    const parquet = run.requests.filter((r) => r.parquet);
    return `${label}: page+warm ${ms(run.warmed)}, first scene ${run.firstSceneAt === null ? 'n/a' : ms(run.firstSceneAt)}, search ${ms(run.elapsed)}; documents ${docs.length} / ${(bytes(docs) / 1e3).toFixed(0)} KB; parquet ${parquet.length} requests / ${(bytes(parquet) / 1e6).toFixed(2)} MB`;
  };
  console.log(`      ${summary(viaIndex, 'index ')}`);
  console.log(`      ${summary(viaFooter, 'footer')}`);
  timings[key] = { first: viaIndex.elapsed, firstRequests: null, repeat: viaFooter.elapsed, repeatRequests: null };

  const own = [...viaIndex.errors, ...viaFooter.errors].filter((e) => !/Failed to load resource: (net::ERR_|the server responded with a status of 5\d\d)/.test(e));
  check(key, 'no console errors in either run', own.length === 0, own.length ? own.join(' | ').slice(0, 400) : 'none');
}

if (only === 'pqidx') {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  try {
    await runPqidx(page);
  } catch (err) {
    check('pqidx', 'the run got to the end', false, String(err?.message ?? err).split('\n')[0].slice(0, 300));
  } finally {
    await page.close();
  }
}

for (const [key, expect] of Object.entries(CASES)) {
  if (only && only !== key) continue;
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  try {
    await runCase(key, expect, page);
  } catch (err) {
    // Almost always: an earlier check failed (a search that ended in an
    // error) and a later one had nothing to look at.
    check(key, 'the run got to the end', false, String(err?.message ?? err).split('\n')[0].slice(0, 300));
  } finally {
    await page.close();
  }
}

await browser.close();

console.log('\n=== imagery-search ===');
for (const [key, t] of Object.entries(timings)) {
  const r = (x) => (x ? `${x.rows} row reads, ${x.footer} footers, ${x.head} HEADs, ${x.document} documents` : 'n/a');
  console.log(`${key}: first search ${ms(t.first)} (page load + first search: ${r(t.firstRequests)}); repeat ${t.repeat ? ms(t.repeat) : 'n/a'} (${r(t.repeatRequests)})`);
}
const bad = results.filter((r) => !r.ok);
console.log(bad.length ? `\n${bad.length} of ${results.length} checks FAILED:\n${bad.map((r) => `  [${r.collection}] ${r.name}`).join('\n')}` : `\nAll ${results.length} checks passed.`);
process.exit(failed ? 1 : 0);
