#!/usr/bin/env node
// Measures examples/iceberg-viewer against EVERY table of a live Iceberg
// catalog, in a real browser, and prints a markdown table of what happened.
//
// `verify.mjs` beside this asks "does the widget behave?" and fails when it
// does not. This asks "what does each real table COST, and what does a user
// see?" and fails only if the run itself breaks: a table that refuses, or
// draws nothing, or takes a minute, is an outcome to be reported, not a
// test failure. It is the matrix for a testbed README.
//
// Usage: python3 serve.py 8131 &  node examples/iceberg-viewer/matrix.mjs 8131 [catalogUrl]
//        (python3 -m http.server will NOT do: it ignores Range.)
// Add --only=a,b to measure named tables alone -- for re-running one row
// after a fix, rather than the whole catalog again.
//
// Method, and its one caveat:
//   - The page is RELOADED between every measurement. The reader caches a
//     table's metadata and manifests for two minutes, and the browser caches
//     nothing of a range read, so a reload is what makes "the cost of a cold
//     first draw" mean the same thing twice. It costs about 8 s a row.
//   - The view is set BEFORE the table is opened, because the layer follows
//     the map: the view is what decides which files and row groups are read.
//   - Each measurement is captured IN THE PAGE, atomically, at the instant
//     the first features land. It has to be: `IcebergControl` fits the map
//     to the table once it is added, and that fit is a map move, which the
//     layer answers with a second read about 400 ms later. Reading the
//     session from Node afterwards would report that second read's numbers
//     against the first read's view.

import { chromium } from 'playwright';

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('--'));
const positional = args.filter((a) => !a.startsWith('--'));
const port = positional[0] ?? '8131';
const CATALOG = positional[1] ?? 'https://data.source.coop/portolan-mirrors/iceberg-testbed/catalog.json';
const only = (flags.find((f) => f.startsWith('--only=')) ?? '').slice('--only='.length).split(',').filter(Boolean);
const base = `http://localhost:${port}/examples/iceberg-viewer/index.html?verify=1`;
/** Only the table's own host counts: the basemap, jsdelivr and unpkg are the page, not the table. */
const DATA_HOST = 'https://data.source.coop/';
const VIEW_TIMEOUT_MS = 180_000;

const ms = (t) => `${(t / 1000).toFixed(1)} s`;
const bytes = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(0)} KB`);
const n = (v) => (typeof v === 'number' ? v.toLocaleString('en-US') : '—');
const cell = (s) => String(s ?? '—').replace(/\|/g, '\\|').replace(/\n+/g, ' ');

/**
 * A zoomed view for a table whose published extent is most of the world: the
 * middle of such an extent is open ocean, and "0 features, correctly" says
 * nothing about reading a table. Each of these is a place the table actually
 * has data. Everything else uses the middle THIRD of its own bbox by span --
 * a tenth was tried first and put the camera between the aerodromes.
 */
const REGIONAL = {
  'gem-oil-ngl-pipelines': { bbox: [-98, 28, -93, 31], why: 'the Gulf Coast: its extent is global, its density is not' },
  'geoboundaries-adm0': { bbox: [-10, 36, 20, 56], why: 'western Europe: a global extent of 218 countries' },
  'geoboundaries-adm2': { bbox: [-10, 36, 20, 56], why: 'western Europe' },
  'osm-airfield-features': { bbox: [-0.6, 51.2, 0.3, 51.7], why: 'London' },
  'firms-detections-2025': { bbox: [-122.6, 37.2, -121.6, 38.1], why: 'the Bay Area' },
};

const browser = await chromium.launch();
const results = [];
const notes = [];
let broke = null;

/** Every request the page finished, with WHEN, so a measurement can be cut at an instant. */
let network = [];
let consoleErrors = [];

async function freshPage() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  network = [];
  consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  page.on('requestfinished', async (request) => {
    const url = request.url();
    if (!url.startsWith(DATA_HOST)) return;
    const at = Date.now();
    let size = 0;
    try {
      size = (await request.sizes()).responseBodySize ?? 0;
    } catch {
      /* a cancelled request reports nothing */
    }
    network.push({ url, at, bytes: size, range: request.headers().range ?? null });
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.DEMO?.ready), undefined, { timeout: 60_000 });
  return page;
}

/**
 * Open one table at one view and capture what the user would see at the
 * moment the map first has something on it. Runs the poll inside the page so
 * the snapshot is atomic (see the header).
 */
async function measure(page, { url, view }) {
  if (view.kind === 'world') {
    await page.evaluate(() => window.DEMO.map.jumpTo({ center: [0, 20], zoom: 1.2 }));
  } else {
    await page.evaluate((box) => {
      window.DEMO.map.fitBounds([[box[0], box[1]], [box[2], box[3]]], { duration: 0, padding: 20, maxZoom: 14 });
    }, view.bbox);
  }
  await page.evaluate(() => window.DEMO.settle());

  const openedAt = Date.now();
  const snapshot = await page.evaluate(
    async ({ tableUrl, deadlineMs }) => {
      const sleep = (t) => new Promise((r) => setTimeout(r, t));
      const started = Date.now();
      window.DEMO.open(tableUrl).catch(() => {});
      const describe = (value) => {
        const type = typeof value;
        if (value === null) return { type: 'null', sample: 'null' };
        if (Array.isArray(value)) return { type: 'array', sample: JSON.stringify(value).slice(0, 60) };
        if (type === 'object') return { type: 'object', sample: JSON.stringify(value).slice(0, 60) };
        // Never return the value itself: a BigInt cannot cross page.evaluate.
        return { type, sample: String(value).slice(0, 60) };
      };
      for (;;) {
        const model = window.DEMO.model();
        const layers = window.DEMO.layers();
        const layer = layers[0];
        const data = layer ? window.DEMO.sourceData(layer.id) : null;
        const resolved = model.status === 'error' || layer?.status === 'error' || (data && data.features > 0) || layer?.status === 'ready';
        if (resolved) {
          const session = layer ? window.DEMO.session(layer.id) : null;
          const props = data?.first?.properties ?? null;
          let stringifies = true;
          try {
            JSON.stringify(data?.first ?? null);
          } catch {
            stringifies = false;
          }
          return {
            capturedAt: Date.now(),
            elapsed: Date.now() - started,
            modelStatus: model.status,
            modelError: model.error?.code ?? null,
            layerStatus: layer?.status ?? null,
            layerError: layer?.error ?? null,
            layerId: layer?.id ?? null,
            title: layer?.title ?? null,
            note: layer?.note ?? null,
            panel: window.DEMO.panelStatus(),
            features: data?.features ?? 0,
            featureBbox: layer ? window.DEMO.featureBbox(layer.id) : null,
            geometryType: data?.first?.geometry?.type ?? null,
            session,
            stringifies,
            properties: props ? Object.fromEntries(Object.entries(props).slice(0, 40).map(([k, v]) => [k, describe(v)])) : null,
          };
        }
        if (Date.now() - started > deadlineMs) {
          return { capturedAt: Date.now(), elapsed: Date.now() - started, timedOut: true, modelStatus: model.status, panel: window.DEMO.panelStatus(), features: 0 };
        }
        await sleep(200);
      }
    },
    { tableUrl: url, deadlineMs: VIEW_TIMEOUT_MS },
  );

  // Cut the network at the instant of capture: anything after it belongs to
  // the re-read the map's own fit provokes, not to this view.
  const spent = network.filter((r) => r.at >= openedAt && r.at <= snapshot.capturedAt + 150);
  return {
    ...snapshot,
    requests: spent.length,
    bytesRead: spent.reduce((sum, r) => sum + r.bytes, 0),
    consoleErrors: [...consoleErrors],
  };
}

function outcomeOf(m) {
  if (m.crashed) return 'crashes the browser tab (out of memory)';
  if (m.timedOut) return `times out (>${Math.round(VIEW_TIMEOUT_MS / 1000)} s)`;
  if (m.modelStatus === 'error') return `refused (${m.modelError ?? 'no code'})`;
  if (m.layerStatus === 'error') return `fails (${m.layerError ?? 'no code'})`;
  if (!m.features) return 'draws nothing (nothing in view)';
  return m.session?.complete === false ? 'draws a sample' : 'draws';
}

try {
  // --- the catalog, walked here in Node so the matrix names its own source ---
  const catalog = await fetch(CATALOG).then((r) => r.json());
  const children = (catalog.links ?? []).filter((l) => l.rel === 'child').map((l) => new URL(l.href, CATALOG).href);
  /** @type {{ id: string, url: string, bbox: number[], rows: number|null, crs: string|null }[]} */
  const tables = [];
  const walkNotes = [];
  for (const child of children) {
    const response = await fetch(child);
    if (!response.ok) {
      walkNotes.push(`${child} -> HTTP ${response.status}`);
      continue;
    }
    const doc = await response.json();
    const kids = (doc.links ?? []).filter((l) => l.rel === 'child').map((l) => new URL(l.href, child).href);
    if (doc.type === 'Catalog') walkNotes.push(`${doc.id}: ${kids.length} collection(s)`);
    for (const kid of kids) {
      const collection = await fetch(kid).then((r) => (r.ok ? r.json() : null));
      if (!collection) {
        walkNotes.push(`${kid} -> could not be read`);
        continue;
      }
      const box = collection.extent?.spatial?.bbox?.[0] ?? [];
      const bbox = box.length === 6 ? [box[0], box[1], box[3], box[4]] : box;
      const geo = (collection['table:columns'] ?? []).find((c) => /geometry|geography/i.test(String(c?.type ?? '')));
      tables.push({
        id: collection.id,
        url: kid,
        bbox,
        rows: Number.isFinite(collection['table:row_count']) ? collection['table:row_count'] : null,
        crs: (String(geo?.type ?? '').match(/\(([^,)]+)/) ?? [])[1] ?? 'OGC:CRS84',
      });
    }
  }
  if (!tables.length) throw new Error(`no collections found under ${CATALOG}`);
  // A catalog may link a child on ANOTHER host (this one links the c-loftus
  // fixtures). Those are reported as reachable and left unmeasured: this
  // matrix is about the tables of the catalog it was pointed at.
  const root = CATALOG.slice(0, CATALOG.lastIndexOf('/') + 1);
  const foreign = tables.filter((t) => !t.url.startsWith(root));
  if (foreign.length) walkNotes.push(`${foreign.length} collection(s) on another host, reachable but not measured here (${new URL(foreign[0].url).pathname.split('/')[1]}…)`);
  const own = tables.filter((t) => t.url.startsWith(root));
  const chosen = only.length ? tables.filter((t) => only.includes(t.id)) : own;
  if (!chosen.length) throw new Error(`--only matched none of: ${tables.map((t) => t.id).join(', ')}`);

  for (const table of chosen) {
    const middle = (() => {
      const [w, s, e, nth] = table.bbox;
      const cx = (w + e) / 2;
      const cy = (s + nth) / 2;
      return [cx - (e - w) * 0.15, cy - (nth - s) * 0.15, cx + (e - w) * 0.15, cy + (nth - s) * 0.15];
    })();
    const regional = REGIONAL[table.id];
    const views = [
      { kind: 'world', label: 'world', bbox: null },
      { kind: 'zoomed', label: regional ? regional.why : 'the middle third of its own extent', bbox: regional?.bbox ?? middle },
    ];
    for (const view of views) {
      const page = await freshPage();
      const startedAt = Date.now();
      try {
        const m = await measure(page, { url: table.url, view });
        results.push({ table, view, m, outcome: outcomeOf(m) });
        const counts = m.session?.counts;
        console.error(
          `  ${table.id} / ${view.kind}: ${outcomeOf(m)} — ${m.requests} req, ${bytes(m.bytesRead)}, ${ms(m.elapsed)}, ${n(m.features)} features` +
            (counts ? `, files ${counts.filesTotal - counts.filesPruned}/${counts.filesTotal}, row groups ${counts.rowGroupsRead ?? '—'}/${counts.rowGroupsTotal ?? '—'}` : ''),
        );
      } catch (err) {
        // A renderer that dies mid-read is an OUTCOME, not a broken run: a
        // table of 12 MB rows can exhaust the tab's memory before the row
        // limit is anywhere near reached. What it managed to pull before
        // dying is the number that matters, so it is still counted.
        const crashed = /target crashed|target closed|page crashed/i.test(String(err?.message ?? err));
        const spent = network.filter((r) => r.at >= startedAt);
        const m = {
          crashed,
          elapsed: Date.now() - startedAt,
          requests: spent.length,
          bytesRead: spent.reduce((sum, r) => sum + r.bytes, 0),
          features: 0,
          note: crashed ? 'the tab died before the map was drawn' : null,
          panel: null,
          consoleErrors: [...consoleErrors],
        };
        results.push({ table, view, m, outcome: crashed ? outcomeOf(m) : `run error: ${String(err?.message ?? err).slice(0, 80)}` });
        console.error(`  ${table.id} / ${view.kind}: ${crashed ? 'TAB CRASHED' : 'RUN ERROR'} after ${ms(m.elapsed)}, ${bytes(m.bytesRead)} pulled — ${String(err?.message ?? err).slice(0, 90)}`);
      } finally {
        await page.close();
      }
    }
  }

  // --- the matrix -----------------------------------------------------------
  console.log(`\n<!-- generated by examples/iceberg-viewer/matrix.mjs, ${new Date().toISOString().slice(0, 10)} -->`);
  console.log(`Catalog: ${CATALOG} · browser: headless Chromium (Playwright) · the page caps one read at 2,000 features · requests and bytes are to data.source.coop only.\n`);
  console.log('| table | rows | CRS | view | outcome | requests | bytes | to first features | drawn / rows | files read | row groups | note shown |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const { table, view, m, outcome } of results) {
    const c = m.session?.counts;
    console.log(
      `| ${cell(table.id)} | ${n(table.rows)} | ${cell(table.crs)} | ${view.kind} | ${cell(outcome)} | ${m.requests} | ${bytes(m.bytesRead)} | ${ms(m.elapsed)} | ` +
        `${n(m.features)} / ${n(c?.rowsAvailable ?? table.rows)} | ${c ? `${c.filesTotal - c.filesPruned}/${c.filesTotal}` : '—'} | ` +
        `${c?.rowGroupsTotal ? `${c.rowGroupsRead}/${c.rowGroupsTotal}` : '—'} | ${cell(m.note ?? m.panel ?? '')} |`,
    );
  }

  // --- what to look at ------------------------------------------------------
  console.log('\n## What to look at\n');
  if (walkNotes.length) console.log(`Catalog walk: ${walkNotes.join('; ')}.`);

  const heaviest = [...results].sort((a, b) => b.m.bytesRead - a.m.bytesRead)[0];
  if (heaviest) {
    console.log(
      `\nHeaviest single view: ${heaviest.table.id} / ${heaviest.view.kind} pulled ${bytes(heaviest.m.bytesRead)} in ${heaviest.m.requests} requests ` +
        `for ${n(heaviest.m.features)} features (${ms(heaviest.m.elapsed)}). A row limit does not bound bytes; only a byte budget would.`,
    );
  }

  for (const id of ['unosat-pakistan-flood-2025', 'east-hampton-flood-zones']) {
    const rows = results.filter((r) => r.table.id === id);
    if (!rows.length) continue;
    console.log(
      `\n${id} (${n(rows[0].table.rows)} rows): ` +
        rows.map((r) => `${r.view.kind} ${bytes(r.m.bytesRead)} in ${ms(r.m.elapsed)} for ${n(r.m.features)} features`).join('; ') +
        `. Panel said: "${rows.at(-1).m.panel ?? ''}".`,
    );
  }

  const firms = results.filter((r) => r.table.id === 'firms-detections-2025');
  for (const r of firms) {
    console.log(
      `\nfirms-detections-2025 / ${r.view.kind}: ${r.outcome}; ${n(r.m.features)} of ${n(r.m.session?.counts?.rowsAvailable)} rows, ` +
        `${r.m.session?.counts?.rowsScanned ? `${n(r.m.session.counts.rowsScanned)} rows scanned, ` : ''}${bytes(r.m.bytesRead)} in ${ms(r.m.elapsed)}. ` +
        `The sample is explained as: "${r.m.note ?? '(no note)'}" / panel "${r.m.panel ?? ''}".`,
    );
  }

  for (const r of results.filter((x) => x.table.id === 'geoboundaries-adm0')) {
    const box = r.m.featureBbox;
    const wrapped = box && box[0] <= -179 && box[2] >= 179;
    console.log(
      `\ngeoboundaries-adm0 / ${r.view.kind}: ${n(r.m.features)} features, ${bytes(r.m.bytesRead)}, drawn bbox ${box ? box.map((v) => v.toFixed(1)).join(', ') : '—'}` +
        (wrapped ? ' — spans the whole world, which for a view of Europe means a polygon wrapped across the antimeridian (Russia/Fiji) rather than real data.' : '.'),
    );
  }

  for (const r of results.filter((x) => x.table.id === 'gem-oil-ngl-pipelines')) {
    const c = r.m.session?.counts;
    console.log(
      `\ngem-oil-ngl-pipelines / ${r.view.kind}: ${n(r.m.features)} features from ${n(c?.rowsScanned)} rows scanned` +
        `${c ? `, ${n(c.droppedFeatures)} dropped, ${n(c.outsideBbox)} outside the box` : ''}; drawn bbox ${r.m.featureBbox ? r.m.featureBbox.map((v) => v.toFixed(2)).join(', ') : '—'}` +
        ` (371 of its 1,926 rows have a null geometry: those are skipped, not drawn at 0,0).`,
    );
  }

  console.log('\n### Feature properties\n');
  for (const id of ['osm-airfield-features', 'unosat-pakistan-flood-2025', 'firms-detections-2025']) {
    const r = results.find((x) => x.table.id === id && x.m.properties);
    if (!r) {
      console.log(`- ${id}: no features drawn, so no properties to report.`);
      continue;
    }
    const odd = Object.entries(r.m.properties).filter(([, v]) => v.type === 'object' || v.type === 'array' || v.type === 'bigint');
    console.log(`- ${id} (${Object.keys(r.m.properties).length} properties on the first feature; JSON.stringify ${r.m.stringifies ? 'works' : 'THROWS'}):`);
    for (const [name, v] of Object.entries(r.m.properties).slice(0, 6)) console.log(`    ${name}: ${v.type} = ${v.sample}`);
    console.log(`    non-scalar or BigInt properties: ${odd.length ? odd.map(([k, v]) => `${k} (${v.type})`).join(', ') : 'none'}`);
  }

  const stateplane = results.filter((r) => /EPSG:(2263|3566)/.test(r.table.crs));
  if (stateplane.length) {
    console.log('\n### State Plane (US survey feet)\n');
    for (const r of stateplane) {
      console.log(
        `- ${r.table.id} (${r.table.crs}) / ${r.view.kind}: ${r.outcome}` +
          (r.m.featureBbox ? `, drawn bbox ${r.m.featureBbox.map((v) => v.toFixed(3)).join(', ')} (published extent ${r.table.bbox.map((v) => v.toFixed(3)).join(', ')})` : '') +
          `${r.m.session?.reprojectedFrom ? `, reprojected from ${r.m.session.reprojectedFrom}` : ''}.`,
      );
    }
  }

  const noisy = results.filter((r) => r.m.consoleErrors?.length);
  console.log(`\n### Console\n\n${noisy.length ? noisy.map((r) => `- ${r.table.id}/${r.view.kind}: ${r.m.consoleErrors.slice(0, 2).join(' | ').slice(0, 300)}`).join('\n') : 'No console errors in any run.'}`);
} catch (err) {
  broke = err;
  console.error(`\nThe run itself broke: ${err?.stack ?? err}`);
} finally {
  await browser.close();
}

process.exit(broke ? 1 : 0);
