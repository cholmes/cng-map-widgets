#!/usr/bin/env node
// Drives examples/iceberg-viewer with Playwright against the LIVE Iceberg v3
// test fixtures on Source Cooperative (iceberg-go, geometry + geography,
// multiple snapshots, schema evolution).
//
// It is the test of what unit tests cannot reach: that icebird loads from its
// pinned CDN in a real browser and reads a published table over range
// requests; that the avro-deflate patch is what makes an iceberg-go manifest
// readable at all; that one URL field copes with a collection, a catalog and
// a bare table root; that picking a snapshot really redraws the map; and that
// a table bigger than the row limit says so instead of reporting its sample
// as the answer.
//
// Every assertion is on the REAL data MapLibre holds for the layer
// (`map.getSource(id)._data`), never on the library's own bookkeeping.
//
// Usage: python3 serve.py 8123 &  node examples/iceberg-viewer/verify.mjs 8123
//
// A folder-drop pass runs too when the local Iceberg testbed is present
// (/Users/cholmes/repos/iceberg-testbed/build/tables): it drives the panel's
// directory input with a real table folder, which reads the whole table from
// `File` objects with no network at all. It is skipped, not failed, when that
// folder is absent.

import { existsSync, readdirSync } from 'node:fs';
import { chromium } from 'playwright';

const port = process.argv[2] ?? '8123';
const base = `http://localhost:${port}/examples/iceberg-viewer/index.html?verify=1`;
const FIXTURES = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures';
/** The Portolan testbed: a root catalog over sub-catalogs, one of them on another host. */
const TESTBED = 'https://data.source.coop/portolan-mirrors/iceberg-testbed';
const LOCAL_TABLES = '/Users/cholmes/repos/iceberg-testbed/build/tables';

const ms = (t) => `${(t / 1000).toFixed(1)} s`;
const kb = (n) => `${(n / 1000).toFixed(0)} KB`;

const results = [];
let failed = false;
function check(name, ok, detail) {
  results.push({ name, ok });
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => {
  // The stack matters when it is MapLibre's worker serializer refusing a
  // value (`can't serialize object of type bigint`), which is how a raw
  // BigInt reaching a GeoJSON source was found.
  if (process.env.TRACE) console.log('PAGEERROR', e.stack?.slice(0, 500));
  consoleErrors.push(`pageerror: ${e.message}`);
});
/** Every request the page made, to show what reading a table really costs. */
const network = [];
page.on('requestfinished', async (request) => {
  const url = request.url();
  // localhost is the page serving itself and stays out of `network` -- but
  // the vendored icebird bundle is the one local fetch a check cares about.
  if (!url.startsWith('http://localhost') || /\/packages\/stac\/vendor\/icebird\.js$/.test(url)) {
    let bytes = 0;
    try {
      bytes = (await request.sizes()).responseBodySize ?? 0;
    } catch {
      /* a request that was cancelled reports nothing */
    }
    network.push({ url, range: request.headers().range ?? null, bytes });
  }
});

/** Wait until a predicate holds on the page, or time out. */
async function until(fn, { timeout = 60_000, every = 250, what = 'a condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await page.evaluate(fn);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, every));
  }
}

const layerReady = (id) => until(
  // eslint-disable-next-line no-new-func -- the predicate runs in the page
  new Function('return (window.DEMO.layers().find((l) => l.id === ' + JSON.stringify(id) + ') ?? {}).status === "ready"'),
  { what: `layer ${id} to be ready` },
);

try {
  const t0 = Date.now();
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await until(() => Boolean(window.DEMO?.ready), { what: 'the page to be ready' });
  check('the page loads with no Iceberg code fetched yet', (await page.evaluate(() => window.DEMO.layers().length)) === 0 && !network.some((r) => /icebird/.test(r.url)), `${ms(Date.now() - t0)}; ${network.length} requests so far, none for icebird`);

  // --- 1. A STAC collection with an Iceberg asset ---------------------------
  {
    const t1 = Date.now();
    const before = network.length;
    await page.evaluate((url) => window.DEMO.open(url), `${FIXTURES}/snapshots_basic/collection.json`);
    const layers = await until(() => {
      const list = window.DEMO.layers();
      return list.length && list[0].status !== 'loading' ? list : null;
    }, { what: 'the table to be added' });
    const id = layers[0].id;
    await layerReady(id);
    // Only the table's own host: the basemap's tiles and icebird's own
    // modules are not what reading a table costs.
    const cost = network.slice(before).filter((r) => r.url.startsWith('https://data.source.coop/'));
    const bytes = cost.reduce((sum, r) => sum + r.bytes, 0);

    check('a collection with an Iceberg asset becomes one drawable layer', layers.length === 1 && layers[0].kind === 'iceberg' && layers[0].error === null, `"${layers[0].title}" (${layers[0].kind})`);

    const data = await page.evaluate((layerId) => window.DEMO.sourceData(layerId), id);
    const session = await page.evaluate((layerId) => window.DEMO.session(layerId), id);
    check('the map really holds the table\'s features', data?.type === 'FeatureCollection' && data.features > 0 && data.first?.geometry?.type === 'Point',
      `${data?.features} features in the MapLibre source; the first is a ${data?.first?.geometry?.type} at ${data?.first?.geometry?.coordinates?.map((n) => n.toFixed(2)).join(', ')}`);
    const box = await page.evaluate((layerId) => window.DEMO.featureBbox(layerId), id);
    check('every drawn feature is inside the collection\'s declared extent', Boolean(box) && box[0] >= -175 && box[2] <= -66 && box[1] >= 17 && box[3] <= 72,
      `features span ${box?.map((n) => n.toFixed(1)).join(', ')}`);
    check('the geometry column and its CRS are read from the table, not guessed', session?.geometry?.name === 'geometry' && session?.crs === 'OGC:CRS84',
      `${session?.geometry?.name} (${session?.geometry?.type}), crs ${session?.crs}`);
    // A budget, not a contract: metadata.json, the manifest list and its
    // manifests, each selected file's footer (the panel follows the view, so
    // the read is narrowed by one), and the row groups the box can touch.
    // Checking the table OUT costs more than reading one view of it did: every
    // data file's footer and every row group, not the one file a box touched.
    // Measured at 17 requests / 490 KB for this table's 20,000 points, which
    // is the trade the model makes -- pay once, then pay nothing.
    check('checking the table out costs a handful of range requests against the table itself', cost.length <= 24 && bytes < 4_000_000,
      `${cost.length} requests to data.source.coop, ${kb(bytes)}, ${ms(Date.now() - t1)} (metadata.json, the manifests, a file footer, then its row groups)`);

    // --- 2. The snapshot picker, and time travel --------------------------
    const picker = await page.evaluate(() => window.DEMO.snapshotPicker());
    check('the panel offers every snapshot, newest first, with the current one marked',
      picker && picker.options.length === 3 && /current/.test(picker.options[0].label) && picker.value === picker.options[0].value,
      `${picker?.options.length} snapshots: ${picker?.options.map((o) => o.label.replace(/^\S+\s/, '')).join(' | ')}`);

    const oldest = picker.options.at(-1).value;
    const chose = await page.evaluate((snap) => window.DEMO.pickSnapshot(snap), oldest);
    await until(() => window.DEMO.session(window.DEMO.layers()[0].id)?.status === 'ready', { what: 'the older snapshot to draw' });
    const after = await page.evaluate((layerId) => ({ data: window.DEMO.sourceData(layerId), session: window.DEMO.session(layerId) }), id);
    check('picking an older snapshot re-reads the table and redraws the map', chose && after.session.snapshotId === oldest && after.data.features > 0 && after.data.first?.geometry,
      `snapshot ${oldest} drew ${after.data.features} features (rows at that commit: ${after.session.snapshots.at(-1).rows})`);
    check('the older snapshot holds fewer rows than the newest', after.session.snapshots.at(-1).rows < after.session.snapshots[0].rows,
      `${after.session.snapshots.at(-1).rows} then, ${after.session.snapshots[0].rows} now`);

    // --- 3. The working copy: what it holds, and what it costs to ask ------
    const back = await page.evaluate((args) => {
      window.DEMO.pickSnapshot(args.snap);
      return true;
    }, { snap: picker.value });
    await until(() => window.DEMO.session(window.DEMO.layers()[0].id)?.status === 'ready', { what: 'the current snapshot to draw again' });

    const copy = await page.evaluate((layerId) => ({ copy: window.DEMO.copy(layerId), panel: window.DEMO.copyPanel(), requests: window.DEMO.requests() }), id);
    // 20,000 points fit under the row rail, so the table is taken WHOLE --
    // and a count from the copy is then the table's own count, not a sample's.
    check('a table that fits the rail is checked out whole, and says so',
      back && copy.copy?.scope === 'entire' && copy.copy.complete === true && copy.copy.rows === 20000 && copy.copy.totalRowsExact === true,
      `${copy.copy?.scope}: ${copy.copy?.rows} rows held of ${copy.copy?.totalRows}; "${copy.copy?.sentence}"`);
    check('the copy answers for every view, so no re-read is offered',
      copy.panel.open === true && copy.panel.update.disabled === true,
      `panel: "${copy.panel.scope}"; the update button is ${copy.panel.update.disabled ? 'offered as disabled' : 'live'}`);

    // THE claim. Pan the map across the world, filter, and sort -- and the
    // request counter must not move by one.
    const local = await page.evaluate(async (layerId) => {
      const before = window.DEMO.requests();
      window.DEMO.map.jumpTo({ center: [8, 47], zoom: 5 });
      await window.DEMO.settle();
      const panned = window.DEMO.copy(layerId).view.count;
      window.DEMO.map.jumpTo({ center: [-98, 39.5], zoom: 3.2 });
      await window.DEMO.settle();
      const home = window.DEMO.copy(layerId).view.count;
      const filter = window.DEMO.setFilter({ column: 'id', op: 'contains', value: '107' });
      const filtered = window.DEMO.copy(layerId).view.count;
      window.DEMO.setSort('id', 'desc');
      const descending = window.DEMO.drawnIds(layerId).slice(0, 3);
      window.DEMO.setSort('id', 'asc');
      const ascending = window.DEMO.drawnIds(layerId).slice(0, 3);
      window.DEMO.clearQuery();
      return { before, after: window.DEMO.requests(), panned, home, filter, filtered, descending, ascending, cleared: window.DEMO.copy(layerId).view.count, note: window.DEMO.copyPanel().note };
    }, id);

    check('panning, filtering and sorting a checked-out table costs NOTHING',
      local.after === local.before,
      `${local.before} requests before, ${local.after} after two pans, a filter and two sorts — "${local.note}"`);
    check('every one of those answers is exact, taken from the copy itself',
      local.panned < local.home && local.filtered > 0 && local.filtered < local.home && local.cleared === local.home,
      `${local.home} in view at home, ${local.panned} over Switzerland, ${local.filtered} matching id contains "107", ${local.cleared} again once cleared`);
    // Two panels, one number. The layer panel re-renders its note on a
    // manager `note` event, which a locally filtered copy is the only thing
    // that emits on its own -- without that it showed the count from before
    // the filter beside a panel showing the one after it.
    const notes = await page.evaluate(async (layerId) => {
      window.DEMO.setFilter({ column: 'id', op: 'contains', value: '107' });
      await new Promise((r) => setTimeout(r, 200));
      const view = window.DEMO.copy(layerId).view.count;
      const panel = window.DEMO.panelNote();
      window.DEMO.clearQuery();
      return { view, panel };
    }, id);
    check('the layer panel\'s note follows a local filter, with the same number',
      notes.panel.some((n) => n.includes(notes.view.toLocaleString())),
      `${notes.view.toLocaleString()} in view; the panel says "${notes.panel.join(' | ')}"`);

    check('a sort really reorders what is drawn, locally',
      local.descending.length === 3 && local.ascending.length === 3 && String(local.descending[0]) > String(local.ascending[0]),
      `descending starts ${local.descending.join(', ')}; ascending starts ${local.ascending.join(', ')}`);

    await page.evaluate((layerId) => window.DEMO.manager.remove(layerId), id);
  }

  // --- 4. A bare table root, resolved through version-hint.text -------------
  {
    const before = network.length;
    await page.evaluate((url) => window.DEMO.open(url), `${FIXTURES}/warehouse/fixtures/hilbert_sorted`);
    const layers = await until(() => {
      const list = window.DEMO.layers();
      return list.length && list[0].status !== 'loading' ? list : null;
    }, { what: 'the table root to resolve' });
    await layerReady(layers[0].id);
    const hint = network.slice(before).find((r) => /version-hint\.text$/.test(r.url));
    const session = await page.evaluate((id) => window.DEMO.session(id), layers[0].id);
    check('a URL that is only a table folder resolves its current metadata itself',
      layers.length === 1 && layers[0].status === 'ready' && Boolean(hint),
      `read ${hint ? 'metadata/version-hint.text' : 'NO version-hint'}, then drew ${session?.counts?.features} features of ${session?.counts?.rowsAvailable} rows`);
    await page.evaluate((id) => window.DEMO.manager.remove(id), layers[0].id);
  }

  // --- 5. A whole STAC catalog, across hosts and sub-catalogs --------------
  {
    await page.evaluate((url) => window.DEMO.open(url), `${TESTBED}/catalog.json`);
    const state = await until(() => {
      const s = window.DEMO.model();
      return s.status === 'resolved' || s.status === 'error' ? s : null;
    }, { what: 'the catalog walk', timeout: 120_000 });
    // The root holds nothing itself: every table is under a sub-catalog
    // (`standalone`, `hydrography`), so a walk that stopped at the root's own
    // collections would find none of this. Until December 2026 the testbed
    // also linked the c-loftus fixtures as a `child` and this check counted
    // two publishers; they are a `related` link now, which a STAC walk is
    // right not to follow, so cross-host walking is covered by the unit tests
    // and by steps 1-4 above, which read that host directly.
    const hosts = new Set(state.tables.map((t) => new URL(t.url).pathname.split('/')[1]));
    const names = state.tables.map((t) => t.id);
    const groups = new Set(state.tables.map((t) => new URL(t.url).pathname.split('/')[3]));
    check('a catalog of catalogs is walked, through every sub-catalog', state.status === 'resolved' && state.kind === 'catalog' && state.tables.length >= 17 && groups.size >= 2,
      `${state.tables.length} tables from ${groups.size} sub-catalogs (${[...groups].join(', ')}) and ${hosts.size} publisher(s) (${[...hosts].join(', ')})${state.skipped.length ? `, ${state.skipped.length} skipped` : ''}`);
    check('it finds the testbed\'s standalone tables', ['sandy-parcels', 'east-hampton-flood-zones', 'firms-detections-2025', 'census-blocks-ca', 'geoboundaries-adm0'].every((n) => names.includes(n)),
      names.filter((n) => !n.includes('_')).join(', '));
    // Whichever state it is in, the walk must not fail -- it either lists
    // the table or reports why it could not.
    const versioned = names.includes('airports-edits');
    check('a table whose files are not published yet is listed or skipped, never fatal', state.status === 'resolved',
      versioned ? 'airports-edits is listed' : `not listed; skipped: ${state.skipped.map((x) => x.reason).join(', ') || 'none'}`);

    const list = await page.evaluate(() => [...document.querySelectorAll('.cng-ib-found li')].map((li) => li.textContent.trim()));
    check('the panel lists them to choose from', list.length === state.tables.length, `${list.length} rows in the panel`);

    // Add two of them, the way a user does: tick, then Add.
    await page.evaluate(async () => {
      const boxes = [...document.querySelectorAll('.cng-ib-found input[type="checkbox"]')];
      boxes.forEach((box) => { if (box.checked) box.click(); });
      // By URL, not by the row's text: the rows show collection TITLES,
      // which are prose and say nothing about the table's name.
      const urls = window.DEMO.model().tables.map((t) => t.url);
      const wanted = urls.map((url, i) => ({ url, i })).filter(({ url }) => /ch-aerodromes|east-hampton-flood-zones/.test(url)).slice(0, 2);
      for (const { i } of wanted) boxes[i].click();
      window.__picked = wanted.map(({ url }) => url);
      const add = [...document.querySelectorAll('.cng-iceberg button')].find((b) => /^Add/.test(b.textContent));
      add.click();
      await new Promise((r) => setTimeout(r, 50));
    });
    await until(() => window.DEMO.layers().length === 2 && window.DEMO.layers().every((l) => l.status !== 'loading'), { what: 'both tables to draw', timeout: 120_000 });
    const drawn = await page.evaluate(() => window.DEMO.layers().map((l) => ({ id: l.id, status: l.status, note: l.note, features: window.DEMO.sourceData(l.id)?.features ?? 0 })));
    check('two tables are ticked and added to one stack', drawn.length === 2 && drawn.every((l) => l.status === 'ready'),
      drawn.map((l) => `${l.id.split('/').pop()}: ${l.status}, ${l.features} features`).join('; '));
    // One of them is Swiss and the map is over the United States: it reads
    // correctly and has nothing to draw. A bare "0 features" would read as
    // an empty table, so the note has to say which it is.
    const empty = drawn.find((l) => l.features === 0);
    // A bare "0 features" would read as an empty table. With a working copy
    // the honest sentence is sharper than it was: the rows ARE held, and none
    // of them is in this view -- two facts, both exact.
    check('a table with nothing in the current view says so, rather than reporting a bare zero',
      !empty || /in this view/.test(empty.note ?? ''), empty ? `"${empty.note}"` : 'both tables had features in view');
    let zoomed = null;
    if (empty) {
      const moved = await page.evaluate((id) => {
        window.DEMO.iceberg.model.select(id);
        return window.DEMO.iceberg.model.zoomTo(id);
      }, empty.id);
      // The map moves, the debounced moveend fires, and the re-read takes as
      // long as source.coop takes: poll rather than guess at a wait.
      const features = await until(
        // eslint-disable-next-line no-new-func -- the predicate runs in the page
        new Function('return window.DEMO.sourceData(' + JSON.stringify(empty.id) + ')?.features || null'),
        { what: 'the table to draw after zooming to it', timeout: 90_000 },
      ).catch(() => 0);
      zoomed = { moved, features };
    }
    check('"Zoom to data" takes the map to the table, and it then draws', !empty || (zoomed.moved && zoomed.features > 0),
      empty ? `moved: ${zoomed.moved}; ${zoomed.features} features after zooming to ${empty.id.split('/').pop()}` : 'not needed');
    check('the two layers have different ids', new Set(drawn.map((l) => l.id)).size === 2, drawn.map((l) => l.id).join(', '));
    for (const l of drawn) await page.evaluate((id) => window.DEMO.manager.remove(id), l.id);
  }

  // --- 5c. An Iceberg REST catalog, served as static files -----------------
  // Not STAC at all: the testbed's hydrography group is also reachable
  // through a tree of JSON files answering the REST protocol's read
  // endpoints. No service runs, and no credentials are sent.
  {
    await page.evaluate((url) => window.DEMO.open(url), `${TESTBED}/hydrography/iceberg-rest/v1/config`);
    const state = await until(() => {
      const s = window.DEMO.model();
      return s.status === 'resolved' || s.status === 'error' ? s : null;
    }, { what: 'the REST catalog', timeout: 120_000 });
    check('a static Iceberg REST catalog lists its tables', state.status === 'resolved' && state.kind === 'rest-catalog' && state.tables.length >= 15,
      `${state.tables.length} tables, ${state.skipped.length} skipped (${state.error?.message ?? 'no error'})`);
    const [first] = state.tables;
    check('a REST table is named for its identifier and opens at its metadata-location',
      Boolean(first) && /^nhdplus_hr\./.test(first.title) && /\.metadata\.json$/.test(first.url) && first.rowCount > 0,
      first ? `${first.title}: ${first.rowCount} rows, ${first.url.split('/').slice(-3).join('/')}` : 'no tables');

    // And one of them draws. nhdplus_sink is 29,270 points in EPSG:4269.
    const sink = state.tables.find((t) => t.title.includes('nhdplus_sink'));
    await page.evaluate(() => window.DEMO.map.jumpTo({ center: [-120, 37.5], zoom: 5 }));
    await page.evaluate(async (url) => {
      window.DEMO.iceberg.model.toggle(url);
      await window.DEMO.iceberg.model.add();
    }, sink.url);
    const drew = await until(() => {
      const [layer] = window.DEMO.layers();
      if (!layer || layer.status === 'loading') return null;
      return { layer, features: window.DEMO.sourceData(layer.id)?.features ?? 0 };
    }, { what: 'the REST table to draw', timeout: 120_000 });
    check('a table found through REST draws like any other', drew.layer.status === 'ready' && drew.features > 0,
      `${drew.layer.id}: ${drew.features} features, "${drew.layer.note}"`);
    await page.evaluate((id) => window.DEMO.manager.remove(id), drew.layer.id);
  }

  // --- 5d. The two panels do not overlap -----------------------------------
  // A page-level check, because it is page CSS: the control grows with the
  // catalog it opened, and before it was capped it reached down over the
  // page's own panel and hid the copy's sentence.
  {
    const boxes = await page.evaluate(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      return { control: rect(document.querySelector('.cng-iceberg')), info: rect(document.getElementById('info')) };
    });
    const apart = boxes.control.bottom <= boxes.info.top || boxes.control.right <= boxes.info.left || boxes.info.right <= boxes.control.left;
    check('the Iceberg panel and the page\'s own panel do not overlap', apart,
      `control ends at ${Math.round(boxes.control.bottom)}px, the page panel starts at ${Math.round(boxes.info.top)}px`);
  }

  // --- 5b. A projected CRS: State Plane, in US survey feet ------------------
  // Two of the testbed tables are State Plane. They are the case a viewer
  // that only knows 4326/3857/UTM fails on, and a large share of real
  // local-government data is published this way.
  for (const [name, inside, zoom] of [
    ['sandy-parcels', [-111.85, 40.57], 12],
    ['east-hampton-flood-zones', [-72.2, 41.0], 10],
  ]) {
    await page.evaluate(([lon, lat, z]) => window.DEMO.map.jumpTo({ center: [lon, lat], zoom: z }), [inside[0], inside[1], zoom]);
    await page.evaluate((url) => window.DEMO.open(url), `${TESTBED}/standalone/${name}/collection.json`);
    const layers = await until(() => {
      const list = window.DEMO.layers();
      if (!list.length) return null;
      if (list[0].status === 'error') return list;
      return window.DEMO.sourceData(list[0].id)?.features ? list : null;
    }, { what: `${name} to draw`, timeout: 150_000 });
    const id = layers[0].id;
    const session = await page.evaluate((layerId) => window.DEMO.session(layerId), id);
    const box = await page.evaluate((layerId) => window.DEMO.featureBbox(layerId), id);
    const collection = await fetch(`${TESTBED}/standalone/${name}/collection.json`).then((r) => r.json());
    const declared = collection.extent.spatial.bbox[0];
    const within = (point, b) => point[0] >= b[0] && point[0] <= b[2] && point[1] >= b[1] && point[1] <= b[3];

    check(`${name} (${session?.crs}) draws, reprojected to lon/lat`, layers[0].status === 'ready' && box !== null && session?.reprojectedFrom === session?.crs,
      `${session?.counts?.features} features of ${session?.counts?.rowsAvailable} rows, reprojected from ${session?.reprojectedFrom}`);
    // A 0.01-degree tolerance against the DECLARED extent, not against the
    // data: these two tables are now drawn whole rather than per view, and
    // sandy-parcels then reaches about 0.0003 degrees past the eastern edge
    // its collection declares. The reprojection is not what is off by a
    // thousandth of a degree -- the declared extent is slightly tight. A
    // check that rides on someone else's metadata to four decimal places
    // would be testing their catalog, not this reader.
    const slack = 0.01;
    const loose = [declared[0] - slack, declared[1] - slack, declared[2] + slack, declared[3] + slack];
    check(`${name} lands where it belongs on the ground`, Boolean(box) && within(inside, [box[0] - 0.02, box[1] - 0.02, box[2] + 0.02, box[3] + 0.02]) && within([box[0], box[1]], loose) && within([box[2], box[3]], loose),
      `drawn ${box?.map((n) => n.toFixed(4)).join(', ')}; the collection declares ${declared.map((n) => n.toFixed(4)).join(', ')}`);

    // Pruning is a property of a BOUNDED read, and a copy of a whole table is
    // not one -- so ask for one, through the panel's own button, the way a
    // reader does when the view leaves what was read. The manifest and
    // row-group bounds are in FEET, so the view box has to be projected into
    // the table's CRS before any of them can be compared.
    const narrowed = await page.evaluate(async (args) => {
      const [layerId, lon, lat] = args;
      window.DEMO.map.jumpTo({ center: [lon, lat], zoom: 15 });
      await window.DEMO.settle();
      // Through the session, not the panel's button: a copy of a whole table
      // answers every view, so the button is (rightly) not offered for one.
      await window.DEMO.updateCopyToView(layerId);
      return layerId;
    }, [id, inside[0], inside[1]]);
    await until(
      // eslint-disable-next-line no-new-func -- the predicate runs in the page, which cannot see this scope
      new Function(`const id = ${JSON.stringify(narrowed)}; return window.DEMO.session(id)?.status === 'ready' && window.DEMO.copy(id)?.definition?.area === true;`),
      { what: `${name} to be re-read for one view`, timeout: 150_000 },
    );
    const bounded = await page.evaluate((layerId) => ({ session: window.DEMO.session(layerId), copy: window.DEMO.copy(layerId) }), narrowed);

    check(`${name} prunes in its own CRS rather than reading everything`,
      bounded.session?.counts?.rowGroupsTotal > 0 && bounded.session.counts.rowGroupsRead < bounded.session.counts.rowGroupsTotal,
      `${bounded.session?.counts?.rowGroupsRead} of ${bounded.session?.counts?.rowGroupsTotal} row groups read; ${bounded.session?.counts?.rowsScanned} rows scanned of ${bounded.session?.counts?.rowsAvailable}`);
    check(`${name}'s bounded copy is a subset with an edge, not a sample`,
      bounded.copy?.scope === 'subset' && bounded.copy.rows < 100000,
      `${bounded.copy?.scope}: ${bounded.copy?.rows} rows for one view — "${bounded.copy?.sentence}"`);
    await page.evaluate((layerId) => window.DEMO.manager.remove(layerId), id);
  }
  await page.evaluate(() => window.DEMO.map.jumpTo({ center: [-98, 39.5], zoom: 3.2 }));

  // --- 5c. Deletion vectors, time travel and schema evolution --------------
  // The most important check here: an Iceberg v3 deletion vector hides rows
  // that are still in the data files. A client that ignores them draws
  // deleted rows as live, and nothing on the map says so. These counts are
  // DuckDB's, read over HTTPS from the same tables.
  {
    const EXPECTED = [970, 1722, 1631, 1631, 2290, 2290];
    await page.evaluate((url) => window.DEMO.open(url), `${TESTBED}/standalone/airports-edits/collection.json`);
    const layers = await until(() => {
      const list = window.DEMO.layers();
      return list.length && list[0].status !== 'loading' ? list : null;
    }, { what: 'airports-edits to open', timeout: 150_000 });
    const id = layers[0].id;
    check('a table with deletion vectors opens', layers[0].status === 'ready', `${layers[0].status}${layers[0].error ? ` (${layers[0].error})` : ''}`);

    const picker = await page.evaluate(() => window.DEMO.snapshotPicker());
    check('its six commits are all offered', picker?.options.length === 6,
      `${picker?.options.length} snapshots: ${picker?.options.map((o) => o.label.split(' · ')[1]).join(', ')}`);

    // Oldest first, so the comparison reads like the table's history.
    const oldestFirst = [...picker.options].reverse();
    const counted = [];
    for (const [i, option] of oldestFirst.entries()) {
      await page.evaluate((snap) => window.DEMO.pickSnapshot(snap), option.value);
      // Wait for THIS snapshot to be the one that is ready: a bare
      // "status === ready" samples the previous read.
      await until(
        // eslint-disable-next-line no-new-func -- the predicate runs in the page
        new Function(`const s = window.DEMO.session(window.DEMO.layers()[0].id); return s && s.status === 'ready' && s.snapshotId === ${JSON.stringify(option.value)};`),
        { what: `snapshot ${i + 1} to draw`, timeout: 120_000 },
      );
      const session = await page.evaluate((layerId) => window.DEMO.session(layerId), id);
      counted.push({ drawn: session.counts.features, live: session.counts.rowsAvailable, cols: session.schema?.fields?.length ?? 0 });
    }
    // On the LIVE count the table reports for each commit, not on how many
    // were drawn: the page caps a read at 2,000 features and the map is over
    // one part of the world, so what is drawn is a view, not a count.
    const matches = counted.every((c, i) => c.live === EXPECTED[i]);
    check('every snapshot holds exactly what DuckDB says it holds, deletion vectors applied', matches,
      counted.map((c, i) => `#${i + 1}: ${c.live} live (DuckDB ${EXPECTED[i]})`).join('; '));
    // ...and nothing deleted is ever drawn: a snapshot can only draw what it holds.
    check('no snapshot draws more than it holds', counted.every((c) => c.drawn <= c.live),
      counted.map((c, i) => `#${i + 1}: ${c.drawn} drawn of ${c.live}`).join('; '));
    check('the last snapshot is not the sum of its data files', counted.at(-1).live === 2290,
      `${counted.at(-1).live} live, where summing the five data files gives 3,006 — the difference is the deletion vectors`);

    // This table's `osm_id` column is a long (INT64), which hyparquet decodes
    // as a BigInt -- and it is drawn across SEVERAL data files per snapshot,
    // so this is the exact progressive-draw shape that used to hand MapLibre
    // a raw BigInt mid-read and crash its worker serializer ("can't serialize
    // object of type bigint") before every batch was settled. The table has
    // just redrawn from the last (current) snapshot above; its first feature
    // is sampled from what MapLibre actually holds, not from the reader's
    // own return value, so this fails if the fix regresses in the renderer
    // rather than only in `IcebergTable.features()`.
    const sample = await page.evaluate((layerId) => {
      const data = window.DEMO.map.getSource(`cng-layer-${layerId.replace(/[^A-Za-z0-9_-]+/g, '-')}--data`)?._data;
      const features = (data?.geojson ?? data)?.features ?? [];
      const withId = features.find((f) => f.properties && 'osm_id' in f.properties);
      return withId ? { type: typeof withId.properties.osm_id, value: String(withId.properties.osm_id) } : null;
    }, id);
    check('a long (INT64) column never reaches the map as a raw BigInt',
      Boolean(sample) && sample.type !== 'bigint' && (sample.type === 'number' || sample.type === 'string'),
      sample ? `osm_id: ${sample.type} = ${sample.value}` : 'no drawn feature carried osm_id');

    // Schema evolution across time travel: a rename that kept its field id,
    // and a column dropped.
    const atFifth = await page.evaluate((snap) => window.DEMO.pickSnapshot(snap), oldestFirst[4].value);
    await until(
      // eslint-disable-next-line no-new-func -- the predicate runs in the page
      new Function(`const s = window.DEMO.session(window.DEMO.layers()[0].id); return s && s.status === 'ready' && s.snapshotId === ${JSON.stringify(oldestFirst[4].value)};`),
      { what: 'the fifth snapshot', timeout: 120_000 },
    );
    const fifth = await page.evaluate((layerId) => window.DEMO.session(layerId)?.fields ?? [], id);
    await page.evaluate((snap) => window.DEMO.pickSnapshot(snap), oldestFirst[5].value);
    await until(
      // eslint-disable-next-line no-new-func -- the predicate runs in the page
      new Function(`const s = window.DEMO.session(window.DEMO.layers()[0].id); return s && s.status === 'ready' && s.snapshotId === ${JSON.stringify(oldestFirst[5].value)};`),
      { what: 'the sixth snapshot', timeout: 120_000 },
    );
    const sixth = await page.evaluate((layerId) => window.DEMO.session(layerId)?.fields ?? [], id);
    check('time travel reads the schema of the commit, not the table\'s current one',
      atFifth && fifth.includes('local_ref') && fifth.includes('aeroway') && sixth.includes('local_code') && !sixth.includes('aeroway'),
      `#5 has ${fifth?.length} columns incl. local_ref, aeroway; #6 has ${sixth?.length} incl. local_code, no aeroway`);
    await page.evaluate((layerId) => window.DEMO.manager.remove(layerId), id);
  }

  // --- 5d. Deletion vectors, seen on the map -------------------------------
  // Three years of mangrove extent, each replacing the last with a deletion
  // vector over every earlier file. A client that ignores them draws all
  // three years at once.
  {
    await page.evaluate(() => window.DEMO.map.jumpTo({ center: [90.5, 22], zoom: 8 }));
    await page.evaluate((url) => window.DEMO.open(url), `${TESTBED}/standalone/mangrove-extent-annual/collection.json`);
    const layers = await until(() => {
      const list = window.DEMO.layers();
      if (!list.length) return null;
      if (list[0].status === 'error') return list;
      return window.DEMO.sourceData(list[0].id)?.features ? list : null;
    }, { what: 'mangrove extent to draw', timeout: 180_000 });
    const id = layers[0].id;
    const yearsOf = () => page.evaluate((layerId) => {
      const data = window.DEMO.map.getSource(`cng-layer-${layerId.replace(/[^A-Za-z0-9_-]+/g, '-')}--data`)?._data;
      const features = (data?.geojson ?? data)?.features ?? [];
      return [...new Set(features.map((f) => f.properties.year))].sort();
    }, id);
    const now = await yearsOf();
    const session = await page.evaluate((layerId) => window.DEMO.session(layerId), id);
    check('the current snapshot draws one year, not all three', now.length === 1 && Number(now[0]) === 2025,
      `years drawn: ${now.join(', ')} — the deletion vectors retired 2023 and 2024`);
    check('its live count is the summary\'s, not the sum of 25 data files', session.counts.rowsAvailable === 1_551_714,
      `${session.counts.rowsAvailable.toLocaleString()} live (the files sum to 4,242,368)`);

    const oldest = session.snapshots.at(-1);
    await page.evaluate((snap) => window.DEMO.pickSnapshot(snap), oldest.id);
    await until(() => window.DEMO.session(window.DEMO.layers()[0].id)?.status === 'ready', { what: 'the 2023 snapshot', timeout: 180_000 });
    const then = await yearsOf();
    check('travelling to the first commit draws the first year instead', then.length === 1 && Number(then[0]) === 2023,
      `years drawn at ${oldest.id}: ${then.join(', ')} (${oldest.rows?.toLocaleString()} rows live then)`);
    await page.evaluate((layerId) => window.DEMO.manager.remove(layerId), id);
    await page.evaluate(() => window.DEMO.map.jumpTo({ center: [-98, 39.5], zoom: 3.2 }));
  }

  // --- 6. Errors say what was tried ---------------------------------------
  {
    const cases = [
      [`${FIXTURES}/nope/collection.json`, 'ICEBERG_METADATA_NOT_FOUND', 'a URL that is nothing'],
      ['https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/hilbert_sorted/thumbnail.png', 'ICEBERG_METADATA_NOT_FOUND', 'a URL that is not JSON'],
    ];
    for (const [url, code, what] of cases) {
      await page.evaluate((u) => window.DEMO.open(u), url);
      const state = await until(() => {
        const s = window.DEMO.model();
        return s.status === 'error' || s.status === 'resolved' ? s : null;
      }, { what: `${what} to be refused` });
      const said = await page.evaluate(() => ({ text: window.DEMO.panelStatus(), toned: Boolean(document.querySelector('.cng-ib-status.is-error')), told: window.DEMO.errors.at(-1)?.code ?? null }));
      check(`${what} is refused with a code and a sentence that says what was tried`, state.status === 'error' && state.error?.code === code && said.text.length > 20,
        `${state.error?.code}: "${said.text.slice(0, 160)}"`);
      check(`${what} is shown in the panel's error tone and handed to onError`, said.toned && said.told === code, `is-error: ${said.toned}; onError got ${said.told}`);
    }
  }

  // --- 7. The drop surfaces ------------------------------------------------
  {
    const inputs = await page.evaluate(() => window.DEMO.fileInputs());
    check('the panel has a file input and a directory input (the paths automation can drive)',
      inputs.length === 2 && inputs.some((i) => i.directory) && inputs.every((i) => i.multiple), JSON.stringify(inputs));

    const tables = existsSync(LOCAL_TABLES) ? readdirSync(LOCAL_TABLES).filter((name) => existsSync(`${LOCAL_TABLES}/${name}/metadata`)) : [];
    const folder = tables.includes('ch-aerodromes') ? `${LOCAL_TABLES}/ch-aerodromes` : null;
    if (!folder) {
      console.log(`SKIP  a dropped table folder reads with no network — ${LOCAL_TABLES}/ch-aerodromes is not on this machine`);
    } else {
      const before = network.length;
      await page.setInputFiles('.cng-iceberg input[webkitdirectory]', folder);
      const state = await until(() => {
        const s = window.DEMO.model();
        return s.status === 'error' || window.DEMO.layers().length ? { status: s.status, error: s.error?.code ?? null, kind: s.kind } : null;
      }, { what: 'the dropped folder to be read' });
      if (state.status === 'error') {
        check('a dropped table folder is read from the files, with no upload', false, `${state.error}`);
      } else {
        // The map is framed on the table once it is added (a dropped table is
        // somewhere in particular), and that view is what gets read -- so
        // wait for the features, not merely for the layer to stop loading.
        const layers = await until(() => {
          const list = window.DEMO.layers();
          if (!list.length) return null;
          if (list[0].status === 'error') return list;
          return window.DEMO.sourceData(list[0].id)?.features ? list : null;
        }, { what: 'the dropped table to draw', timeout: 90_000 });
        const data = (await page.evaluate((id) => window.DEMO.sourceData(id), layers[0].id)) ?? { features: 0 };
        // Nothing of the TABLE may be fetched. Its recorded location is
        // under /iceberg-testbed/ (these tables were built to be published
        // there), so a request for any of its files would name that path --
        // and none may appear. The basemap, icebird's own modules, and the
        // deliberate 404s of the section above are the page, not the table.
        const remote = network.slice(before).filter((r) => /iceberg-testbed/.test(r.url));
        check('a dropped table folder is read from the files, with no upload and no data request',
          layers[0].status === 'ready' && data.features > 0 && remote.length === 0,
          `${layers[0].status}${layers[0].error ? ` (${layers[0].error})` : ''}: ${data.features} features drawn from ${folder.split('/').pop()}; ${remote.length} remote request(s) for the table${remote.length ? `: ${remote.slice(0, 2).map((r) => r.url).join(', ')}` : ''}`);
        const session = await page.evaluate((id) => window.DEMO.session(id), layers[0].id);
        check('a dropped table keeps every digit of its 64-bit snapshot id',
          /^\d+$/.test(session?.snapshotId ?? '') && session.snapshotId === session.snapshots[0].id && session.snapshotId.length >= 19 && !session.snapshotId.endsWith('000'),
          `snapshot ${session?.snapshotId} (JSON.parse would have made it ${session?.snapshotId ? String(Number(session.snapshotId)) : '?'})`);
        await page.evaluate((id) => window.DEMO.manager.remove(id), layers[0].id);
      }
    }
  }

  // --- 8. Hygiene ----------------------------------------------------------
  {
    const aria = await page.evaluate(() => [...document.querySelectorAll('.cng-iceberg button')].every((b) => !b.disabled));
    check('the panel\'s buttons use aria-disabled, not disabled, so they keep focus', aria, 'no button sets the disabled property');
    const hostTrouble = (e) => /Failed to load resource: (net::ERR_|the server responded with a status of [45]\d\d)/.test(e);
    const own = consoleErrors.filter((e) => !hostTrouble(e));
    check('no console errors', own.length === 0, own.length ? own.join(' || ').slice(0, 900) : `none of the page's own${consoleErrors.length ? `; ${consoleErrors.length} from a data host (the deliberate 404s above)` : ''}`);
    const esmsh = network.filter((r) => /esm\.sh/.test(r.url));
    const vendored = network.filter((r) => /\/packages\/stac\/vendor\/icebird\.js$/.test(r.url));
    check('icebird is the committed vendor bundle: one local request, nothing from esm.sh',
      vendored.length === 1 && esmsh.length === 0,
      `${vendored.length} vendor request(s) (${kb(vendored.reduce((s, r) => s + r.bytes, 0))}), ${esmsh.length} esm.sh request(s)`);
    const hyparquets = [...new Set(network.map((r) => r.url.match(/jsdelivr\.net\/npm\/hyparquet@([\d.]+)\//)?.[1]).filter(Boolean))];
    check('one hyparquet version on the page', hyparquets.length <= 1, `hyparquet version(s) seen: ${hyparquets.join(', ') || 'none'}`);
  }
} catch (err) {
  check('the run got to the end', false, String(err?.message ?? err).split('\n')[0].slice(0, 300));
} finally {
  await page.close();
  await browser.close();
}

const bad = results.filter((r) => !r.ok);
console.log(bad.length ? `\n${bad.length} of ${results.length} checks FAILED:\n${bad.map((r) => `  ${r.name}`).join('\n')}` : `\niceberg-viewer: all ${results.length} checks passed.`);
process.exit(failed ? 1 : 0);
