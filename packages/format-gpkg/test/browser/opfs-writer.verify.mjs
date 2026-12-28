#!/usr/bin/env node
// Headless regression test for the OPFS-backed GeoPackage writer
// (packages/format-gpkg/src/opfs-writer.js + opfs-worker-source.js),
// against a REAL `opfs-sahpool` VFS, the REAL `@sqlite.org/sqlite-wasm`
// fetched from the pinned CDN URL, and a REAL blob-bootstrapped module
// worker.
//
// Why a browser script and not `node --test`: `opfs-sahpool` needs
// `FileSystemSyncAccessHandle`, which exists in no Node runtime and only
// inside a dedicated worker in a browser. `npm test` covers everything
// either side of that -- the host protocol against a fake worker
// (gpkg-opfs-protocol.test.js), and the real worker body against a fake
// OPFS (gpkg-opfs-worker.test.js) -- but three things can only be true or
// false in a browser:
//
//   1. a cross-origin `@cngeo/format-gpkg` can actually create a worker
//      that `import()`s the pinned sqlite-wasm URL (design doc §4.4 rule
//      6's blob shim, and whether the `.wasm` beside it resolves);
//   2. the chunked read of a real SAHPool pool file produces a byte-valid
//      GeoPackage (`via: 'slice'`, not the `exportFile` fallback);
//   3. nothing is left in OPFS afterwards -- the quota leak GitHub issue
//      #3 calls out, on both the success and the abort path.
//
// It also measures what the whole change is for: peak renderer memory
// against output size, for the same download through both writers. See
// the README's measurement table for the numbers and their caveats; this
// script prints them with `--measure`.
//
// The GeoPackage it produces is validated the way the rest of this
// package's output is: `ogrinfo` (GDAL) and DuckDB `ST_Read`, on the bytes
// pulled back out of the browser.
//
// Usage:
//   node packages/format-gpkg/test/browser/opfs-writer.verify.mjs [port] [--measure] [--large]
//   (starts its own `serve.py` when no port is given; a port must be in
//   8150-8159, which is this script's reserved range in this repo)

import { chromium } from 'playwright';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { runTool } from '../helpers/run-tool.js';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const PORT_RANGE = [8150, 8159];

const failures = [];
function check(cond, msg) {
  if (!cond) {
    failures.push(msg);
    console.error('FAIL:', msg);
  } else {
    console.log('ok:', msg);
  }
}

function has(bin) {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_OGRINFO = has('ogrinfo');
const HAS_DUCKDB = has('duckdb');

async function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort() {
  for (let p = PORT_RANGE[0]; p <= PORT_RANGE[1]; p++) if (await portFree(p)) return p;
  throw new Error(`no free port in ${PORT_RANGE.join('-')}`);
}

async function startServer(port) {
  // serve.py, not `python3 -m http.server`: real Range support (AGENTS.md).
  const proc = spawn('python3', [path.join(repoRoot, 'serve.py'), String(port)], {
    cwd: repoRoot,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://localhost:${port}/package.json`);
      if (res.ok) return proc;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error(`serve.py did not come up on :${port}`);
}

const HARNESS_HTML = `<!doctype html>
<meta charset="utf-8">
<title>format-gpkg OPFS harness</title>
<script type="importmap">
{ "imports": {
  "@cngeo/spec": "/packages/spec/src/index.js",
  "@cngeo/extract-core": "/packages/extract-core/src/index.js"
} }
</script>
<body><div id="ready">loading</div></body>
<script type="module">
import { download, fileSystemSink, registerFormat, effectiveCeiling, UNBOUNDED_BYTES, memoryFactorOf } from '/packages/extract-core/src/index.js';
import { boundedExact } from '/packages/extract-core/src/bounded.js';
import { defaultCeiling } from '/packages/extract-core/src/ceiling.js';
import { gpkgFormatDescriptor, probeGpkgPath, createGpkgOpfsFormat, createGpkgFormat, loadSqlJs, verifySqliteWasmLoads, VFS_DIR_PREFIX } from '/packages/format-gpkg/src/index.js';

const DATASET = { spec: 'cng-dataset/1.0', source: { kind: 'parquet', url: 'https://example.test/d.parquet' } };
const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };
const SCHEMA = [{ name: 'id', type: 'string' }, { name: 'score', type: 'float64' }, { name: 'geometry', type: 'geometry' }];
const PLAN = {
  geometryColumn: 'geometry',
  table: { crs: 'OGC:CRS84', columns: SCHEMA },
  resolved: { attribution: [] },
  outputColumns: ['id', 'score', 'geometry'],
};

/** A closed ring of \`vertices\` points as raw little-endian WKB Polygon
 *  bytes -- the same generator test/memory-factor.verify.mjs uses, so the
 *  two measurements are of the same thing. */
function polygonWkb(vertices, seed) {
  const n = Math.max(4, vertices);
  const buf = new ArrayBuffer(1 + 4 + 4 + 4 + n * 16);
  const view = new DataView(buf);
  let o = 0;
  view.setUint8(o, 1); o += 1;
  view.setUint32(o, 3, true); o += 4;
  view.setUint32(o, 1, true); o += 4;
  view.setUint32(o, n, true); o += 4;
  const cx = (seed % 360) - 180 + 0.5;
  const cy = ((seed * 7) % 170) - 85 + 0.5;
  for (let i = 0; i < n; i++) {
    const t = i === n - 1 ? 0 : (i / (n - 1)) * 2 * Math.PI;
    view.setFloat64(o, cx + Math.cos(t) * 0.001, true); o += 8;
    view.setFloat64(o, cy + Math.sin(t) * 0.001, true); o += 8;
  }
  return new Uint8Array(buf);
}

function estimate(overrides = {}) {
  return {
    requestDigest: 'verify', rows: boundedExact(0), readBytes: boundedExact(0), outputBytes: boundedExact(0),
    files: { total: 1, selected: 1 }, rowGroups: { total: 1, selected: 1 }, requests: 1, prune: [],
    columns: ['id', 'score', 'geometry'], warnings: [],
    ceiling: { exceeded: false, limits: defaultCeiling(), breaches: [] }, elapsedMs: 0, ...overrides,
  };
}

/** An engine that synthesizes \`batches\` x \`rowsPerBatch\` rows. */
function fakeEngine({ batches, rowsPerBatch, vertices, between }) {
  return {
    id: 'fake',
    capabilities: ['bbox', 'intersects'],
    async plan(dataset, area, filter) { return { dataset, area, filter, plan: PLAN }; },
    async run(enginePlan, onBatch, ctx) {
      let written = 0;
      for (let b = 0; b < batches; b++) {
        const ids = [];
        const scores = [];
        const geometry = [];
        for (let i = 0; i < rowsPerBatch; i++) {
          const seed = b * rowsPerBatch + i;
          ids.push('row-' + seed);
          scores.push(seed / 10);
          geometry.push(polygonWkb(vertices, seed));
        }
        await onBatch({ rows: rowsPerBatch, columns: { id: ids, score: scores }, geometry });
        written += rowsPerBatch;
        await ctx.onProgress({ phase: 'reading', rowGroupsDone: b + 1, rowGroupsTotal: batches, rowsMatched: written, bytesRead: 0 });
        if (between) await between(b, written);
      }
      return { rows: written, readBytes: 0, requests: batches };
    },
  };
}

async function opfsRoot() { return navigator.storage.getDirectory(); }

async function opfsEntries() {
  const names = [];
  for await (const key of (await opfsRoot()).keys()) names.push(key);
  return names;
}

async function leftoverVfsDirs() {
  return (await opfsEntries()).filter((n) => n.startsWith(VFS_DIR_PREFIX));
}

async function clearOpfs() {
  const root = await opfsRoot();
  for await (const key of root.keys()) {
    try { await root.removeEntry(key, { recursive: true }); } catch { /* locked: leave it */ }
  }
}

async function sinkFor(filename) {
  const handle = await (await opfsRoot()).getFileHandle(filename, { create: true });
  return fileSystemSink({ handle });
}

async function fileBytes(filename) {
  const handle = await (await opfsRoot()).getFileHandle(filename);
  return (await handle.getFile()).arrayBuffer();
}

async function base64(filename) {
  const buf = new Uint8Array(await fileBytes(filename));
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) out += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
  return btoa(out);
}

window.__probe = async () => {
  const decided = await probeGpkgPath({ force: true });
  return {
    decided,
    descriptor: {
      path: gpkgFormatDescriptor.path,
      streaming: gpkgFormatDescriptor.streaming,
      memoryFactor: memoryFactorOf(gpkgFormatDescriptor),
      approxBytes: gpkgFormatDescriptor.approxBytes,
    },
    ceilingOnDisk: effectiveCeiling({ format: gpkgFormatDescriptor, sink: { kind: 'filesystem' } }).outputBytes,
    unbounded: UNBOUNDED_BYTES,
    // What OPFS will actually let this origin store -- the real bound on
    // this path, which no format ceiling can see (see the README's
    // "Known limits").
    storage: await navigator.storage.estimate(),
  };
};

window.__workerSourceInfo = async () => {
  // The blob worker, created and asked to load the real sqlite-wasm,
  // directly -- so a CDN/worker failure is reported as itself rather than
  // as a mysterious download failure.
  const probe = await probeGpkgPath({ force: true });
  return probe;
};

/*
 * Load the wasm a measurement is about to use, and nothing else.
 *
 * The idle baseline has to be taken AFTER this. Sampled before it, the
 * baseline excludes the SQLite runtime -- 340 KB or 590 KB of wasm plus
 * its heap -- so every "peak minus idle" silently included a fixed cost
 * that has nothing to do with output size, and the two paths' fixed
 * costs differ. That, plus one sample per case, is how the first version
 * of this script reported a 305 MB run as cheaper than a 153 MB one.
 */
window.__warm = async (which) => {
  if (which === 'sqljs') await loadSqlJs();
  else await verifySqliteWasmLoads(); // fetches AND instantiates sqlite-wasm
  return true;
};

window.__run = async ({ which, filename, batches, rowsPerBatch, vertices, abortAfter }) => {
  const plugin = which === 'opfs'
    ? createGpkgOpfsFormat()
    : createGpkgFormat(await loadSqlJs());

  const sink = await sinkFor(filename);
  const t0 = performance.now();
  let handle;
  const engine = fakeEngine({
    batches, rowsPerBatch, vertices,
    between: abortAfter === undefined ? undefined : (b) => { if (b === abortAfter) handle.cancel('verify abort'); },
  });
  // How download() is told which writer to use: the registry, by id --
  // eagerly, so neither the probe nor a lazy load runs again here. A
  // second registerFormat for the same id replaces the first.
  registerFormat(plugin);
  handle = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format: 'gpkg', filename }, {
    engine, sink, estimateOverride: estimate(),
  });
  let result = null;
  let error = null;
  try {
    result = await handle.result;
  } catch (err) {
    error = { code: err?.code ?? null, message: String(err?.message ?? err) };
  }
  const elapsedMs = performance.now() - t0;
  let size = null;
  try { size = (await (await (await opfsRoot()).getFileHandle(filename)).getFile()).size; } catch { /* never written */ }
  return {
    which,
    elapsedMs,
    state: handle.state,
    error,
    rows: result?.rows ?? null,
    bytes: result?.bytes ?? null,
    warnings: (result?.warnings ?? []).map((w) => w.code),
    size,
    leftovers: await leftoverVfsDirs(),
    opfsEntries: await opfsEntries(),
    peakJsHeap: performance.memory ? performance.memory.usedJSHeapSize : null,
  };
};

/*
 * TWO GeoPackage writers at once in this page, each driven directly (the
 * registry holds one plugin per format id, so download() cannot run two
 * different ones concurrently -- but two of the SAME plugin is exactly
 * the case worth testing, and open() is what the registry would call).
 *
 * The hazard: every worker's open() sweeps leftover .cng-gpkg-*
 * directories, and installOpfsSAHPoolVfs() creates its directory before
 * it acquires its handles. Without a claim held across that window, the
 * second writer's sweep deletes the first writer's VFS.
 */
window.__concurrent = async () => {
  const plugin = createGpkgOpfsFormat();
  const mk = async (name, rows) => {
    const handle = await (await opfsRoot()).getFileHandle(name, { create: true });
    const sink = await fileSystemSink({ handle });
    const sinkWriter = await sink.open();
    const writer = await plugin.open({
      writer: sinkWriter,
      schema: SCHEMA,
      geometryColumn: 'geometry',
      crs: 'OGC:CRS84',
      options: { layerName: 'features' },
      attribution: [],
    });
    return { writer, sink, rows, name };
  };

  const a = await mk('concurrent-a.gpkg', 40);
  const b = await mk('concurrent-b.gpkg', 70);
  const vfsDirs = [a.writer._opfs.vfsName, b.writer._opfs.vfsName];

  // Interleaved, so neither finishes before the other starts.
  const batch = (n, tag) => ({
    rows: n,
    columns: { id: Array.from({ length: n }, (_, i) => tag + "-" + i), score: Array.from({ length: n }, (_, i) => i / 10) },
    geometry: Array.from({ length: n }, (_, i) => polygonWkb(40, i)),
  });
  await a.writer.writeBatch(batch(a.rows, 'a'));
  await b.writer.writeBatch(batch(b.rows, 'b'));
  await a.writer.writeBatch(batch(a.rows, 'a2'));
  await b.writer.writeBatch(batch(b.rows, 'b2'));

  const ra = await a.writer.close();
  await a.sink.close();
  const rb = await b.writer.close();
  await b.sink.close();

  return {
    vfsDirs,
    a: { rows: ra.rows, bytes: ra.bytes, warnings: ra.warnings.map((w) => w.code), size: (await (await (await opfsRoot()).getFileHandle(a.name)).getFile()).size },
    b: { rows: rb.rows, bytes: rb.bytes, warnings: rb.warnings.map((w) => w.code), size: (await (await (await opfsRoot()).getFileHandle(b.name)).getFile()).size },
    leftovers: await leftoverVfsDirs(),
  };
};

/*
 * One awkward fixture through either writer, for a VALUE-level comparison
 * of the two.
 *
 * The claim the shared schema module exists to make good on is that the
 * two paths are interchangeable for a given input. What the verifier used
 * to compare was ogrinfo's -so summary and DuckDB's count(*) plus
 * sum(ST_Area(geom)) -- no attribute value, ever, over a three-column
 * fixture of string/float64/geometry. A swapped bind order, a dropped
 * column, a null coerced differently, a Date, a bigint, a boolean, a
 * nested value: none would have been caught.
 *
 * So: every type that gets special treatment in the encoder, a null in
 * each of geometry and attribute, and a row wide enough to spill onto an
 * overflow page.
 */
const FIXTURE_SCHEMA = [
  { name: 'id', type: 'string' },
  { name: 'n', type: 'int32' },
  { name: 'big', type: 'int64' },
  { name: 'flag', type: 'boolean' },
  { name: 'ts', type: 'timestamp' },
  { name: 'nested', type: 'string' },
  { name: 'maybe', type: 'string' },
  { name: 'wide', type: 'string' },
  { name: 'geometry', type: 'geometry' },
];

window.__fixture = async ({ which, filename }) => {
  const plugin = which === 'opfs' ? createGpkgOpfsFormat() : createGpkgFormat(await loadSqlJs());
  const handle = await (await opfsRoot()).getFileHandle(filename, { create: true });
  const sink = await fileSystemSink({ handle });
  const sinkWriter = await sink.open();
  const writer = await plugin.open({
    writer: sinkWriter,
    schema: FIXTURE_SCHEMA,
    geometryColumn: 'geometry',
    crs: 'OGC:CRS84',
    options: { layerName: 'fixture' },
    attribution: [],
  });

  const ids = ['a', 'b', 'c', 'd'];
  const batch = {
    rows: 4,
    columns: {
      id: ids,
      n: [0, -1, 2147483647, 7],
      // Beyond 2^53, so the documented lossy bigint -> Number coercion is
      // what both paths must agree on, rather than one keeping precision.
      big: [1n, 9007199254740993n, -5n, 0n],
      flag: [true, false, true, false],
      ts: [new Date('2026-12-02T10:11:12.000Z'), new Date(0), null, new Date('1999-01-01T00:00:00.000Z')],
      nested: [{ k: 'v', deep: [1, { z: null }] }, [1, 2, 3], null, {}],
      maybe: ['present', null, undefined, ''],
      // ~40 KB: past SQLite's page size, so the record spills.
      wide: ['x'.repeat(40000), 'y', '', 'z'.repeat(40000)],
    },
    // A null geometry must stay a null geom, not be dropped.
    geometry: [polygonWkb(40, 1), null, polygonWkb(40, 2), polygonWkb(2000, 3)],
  };
  await writer.writeBatch(batch);
  const result = await writer.close();
  await sink.close();
  // warnings is optional on FormatWriter.close()'s result -- the sql.js
  // path returns none at all.
  return { rows: result.rows, bytes: result.bytes, warnings: (result.warnings ?? []).map((w) => w.code) };
};

window.__bytes = (filename) => base64(filename);
window.__clear = () => clearOpfs();
window.__plugins = async () => {
  const opfs = createGpkgOpfsFormat();
  const sqljs = createGpkgFormat(await loadSqlJs());
  return {
    opfs: { streaming: opfs.streaming, memoryFactor: opfs.capabilities.memoryFactor },
    sqljs: { streaming: sqljs.streaming, memoryFactor: sqljs.capabilities.memoryFactor },
  };
};

document.getElementById('ready').textContent = 'ready';
</script>
`;

/**
 * Every Chromium RENDERER process on the machine right now, with its RSS.
 *
 * Renderers only, deliberately. An earlier version of this script summed
 * every chromium process and measured noise: the OPFS path moves its
 * output through the BROWSER process three times (SQLite's writes, the
 * chunked read back, the sink's writes), and the file data cached there
 * is not memory the tab has to hold -- which is the thing this change is
 * about. A tab's own working set is its renderer, and the SQLite worker
 * lives in the page's renderer, so that is what is sampled.
 */
function rendererProcesses() {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid=,rss=,command='], { encoding: 'utf8' });
    return out
      .trim()
      .split('\n')
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .filter((m) => m && /--type=renderer/.test(m[3]))
      .map((m) => ({ pid: Number(m[1]), rss: Number(m[2]) * 1024 }));
  } catch {
    return [];
  }
}

/**
 * Peak resident memory of the renderer processes this script started,
 * sampled every 100ms while `fn` runs, against an idle reading taken just
 * before it.
 *
 * The caller must have WARMED the page's wasm first (`window.__warm`), so
 * that the SQLite runtime is inside the baseline and not inside the
 * delta. It is a fixed cost, it differs between the two paths (340 KB of
 * sql.js against 590 KB of sqlite-wasm, each with its own heap), and
 * leaving it in the delta put a constant in a number that is supposed to
 * be per-output-byte.
 *
 * Caveats, so nobody over-reads the table this feeds: RSS is sampled, so
 * a peak between two samples is missed (the same limitation the issue's
 * own Node measurements carry); it includes garbage V8 has not returned
 * to the OS yet, which on this harness means the synthetic WKB each batch
 * allocates; macOS memory compression makes large readings read low; and
 * one more fixed cost stays inside the window for the OPFS path only --
 * its worker, and so its wasm heap, is created inside `__run` and cannot
 * be warmed, because each download gets its own.
 *
 * A single run of this is not evidence. The caller takes a median.
 */
async function withRssSampling(ignoredPid, fn, preexisting) {
  let peak = 0;
  let baseline = 0;
  const sample = () => {
    let total = 0;
    for (const p of rendererProcesses()) if (!preexisting.has(p.pid)) total += p.rss;
    if (total > peak) peak = total;
  };
  sample();
  baseline = peak;
  peak = 0;
  const timer = setInterval(sample, 100);
  try {
    const value = await fn(sample);
    sample();
    return { value, peakRss: peak || null, baselineRss: baseline || null };
  } finally {
    clearInterval(timer);
  }
}

function writeTemp(name, base64Bytes) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cng-gpkg-verify-')), name);
  fs.writeFileSync(file, Buffer.from(base64Bytes, 'base64'));
  return file;
}

/** `ogrinfo -al -so`, normalized enough to compare two writers' output. */
function ogrSummary(file) {
  const out = runTool('ogrinfo', ['-al', '-so', file]);
  return out
    .split('\n')
    .filter((l) => !/^INFO: Open of|^Layer SRS WKT|^using driver|^\s*$/.test(l))
    .map((l) => l.replace(file, '<file>').trimEnd())
    .join('\n');
}

/**
 * Every value of the awkward fixture, as DuckDB reads it back. This is
 * the comparison that was missing: `duckdbCount` below looks only at
 * count(*) and the summed area, so no attribute value was ever compared
 * between the two writers.
 *
 * `md5` of the wide column rather than the column, so a 40 KB cell does
 * not have to be diffed by eye when this fails.
 */
function fixtureRows(file) {
  const sql =
    'INSTALL spatial; LOAD spatial; ' +
    "SELECT id, n, big, flag, ts, nested, maybe, md5(wide) AS wide_md5, length(wide) AS wide_len, " +
    `coalesce(ST_AsText(geom), '<null geom>') AS geom FROM ST_Read('${file}', layer='fixture') ORDER BY id;`;
  return runTool('duckdb', ['-csv', '-c', sql]).trim();
}

function duckdbCount(file) {
  const sql = `INSTALL spatial; LOAD spatial; SELECT count(*)::VARCHAR || '|' || round(sum(ST_Area(geom))::DOUBLE, 9)::VARCHAR FROM ST_Read('${file}');`;
  return runTool('duckdb', ['-noheader', '-list', '-c', sql]).trim();
}

const fmtMB = (b) => (b === null ? 'n/a' : `${(b / 1024 ** 2).toFixed(1)} MB`);

async function main() {
  const args = process.argv.slice(2);
  const measure = args.includes('--measure') || args.includes('--large');
  const large = args.includes('--large');
  const givenPort = args.find((a) => /^\d+$/.test(a));
  if (givenPort && (Number(givenPort) < PORT_RANGE[0] || Number(givenPort) > PORT_RANGE[1])) {
    throw new Error(`port ${givenPort} is outside this script's reserved range ${PORT_RANGE.join('-')}`);
  }
  const port = givenPort ? Number(givenPort) : await pickPort();
  const server = givenPort ? null : await startServer(port);

  // Captured BEFORE launch, so `--measure` can tell this script's
  // renderer processes from any the developer already had open.
  const preexistingChrome = new Set(rendererProcesses().map((p) => p.pid));
  const browser = await chromium.launch();
  const consoleErrors = [];

  /** A fresh context + page on the harness, ready to drive. */
  const newHarnessPage = async () => {
    const context = await browser.newContext();
    const p = await context.newPage();
    p.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    p.on('pageerror', (e) => consoleErrors.push(String(e)));
    await p.route('**/gpkg-opfs-harness.html', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS_HTML }),
    );
    await p.goto(`http://localhost:${port}/gpkg-opfs-harness.html`);
    await p.waitForSelector('#ready:has-text("ready")', { timeout: 30000 });
    return p;
  };
  /** The same harness in a throwaway PERSISTENT profile -- the only way
   *  to measure OPFS past ~1 GB (see the `--large` comment below). */
  const newPersistentHarnessPage = async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cng-gpkg-profile-'));
    const context = await chromium.launchPersistentContext(profileDir, {});
    const p = await context.newPage();
    p.__profileDir = profileDir;
    p.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    p.on('pageerror', (e) => consoleErrors.push(String(e)));
    await p.route('**/gpkg-opfs-harness.html', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS_HTML }),
    );
    await p.goto(`http://localhost:${port}/gpkg-opfs-harness.html`);
    await p.waitForSelector('#ready:has-text("ready")', { timeout: 30000 });
    return p;
  };

  const page = await newHarnessPage();

  const measurements = [];
  try {
    await page.evaluate(() => window.__clear());

    // --- 1. the capability probe, in a real browser --------------------
    const probe = await page.evaluate(() => window.__probe());
    console.log('\nprobe:', JSON.stringify(probe, null, 2));
    check(probe.decided.path === 'opfs', `headless Chromium takes the OPFS path (got ${probe.decided.path}, reason ${probe.decided.reason})`);
    check(probe.descriptor.streaming === true, 'the probed descriptor reports streaming');
    check(probe.descriptor.memoryFactor === 0, `the probed descriptor reports memoryFactor 0 (got ${probe.descriptor.memoryFactor})`);
    check(probe.ceilingOnDisk === probe.unbounded, 'the probed descriptor’s outputBytes ceiling on a filesystem sink is unbounded');

    const plugins = await page.evaluate(() => window.__plugins());
    check(plugins.opfs.memoryFactor === 0 && plugins.opfs.streaming === true, 'the OPFS plugin declares streaming/0');
    check(plugins.sqljs.memoryFactor === 3.0 && plugins.sqljs.streaming === false, 'the sql.js plugin still declares non-streaming/3.0');

    // --- 2. a real GeoPackage, written through the real SAHPool --------
    const small = { batches: 8, rowsPerBatch: 50, vertices: 40 };
    const opfsRun = await page.evaluate(
      (o) => window.__run({ which: 'opfs', filename: 'opfs-path.gpkg', ...o }),
      small,
    );
    console.log('\nOPFS path:', JSON.stringify(opfsRun, null, 2));
    check(opfsRun.error === null, `the OPFS download succeeded (${JSON.stringify(opfsRun.error)})`);
    check(opfsRun.rows === 400, `every row was written (got ${opfsRun.rows})`);
    check(opfsRun.size === opfsRun.bytes, `the committed file size matches DownloadResult.bytes (${opfsRun.size} vs ${opfsRun.bytes})`);
    check(
      !opfsRun.warnings.includes('gpkg-opfs-whole-file-export'),
      `the finished database was read in CHUNKS, not exported whole (warnings: ${JSON.stringify(opfsRun.warnings)})`,
    );
    check(opfsRun.leftovers.length === 0, `no SAHPool directory is left behind (${JSON.stringify(opfsRun.leftovers)})`);

    const opfsFile = writeTemp('opfs-path.gpkg', await page.evaluate(() => window.__bytes('opfs-path.gpkg')));
    if (HAS_OGRINFO) {
      const info = ogrSummary(opfsFile);
      check(/GPKG|GeoPackage/.test(runTool('ogrinfo', [opfsFile])), 'ogrinfo opens it as a GeoPackage');
      check(/Feature Count: 400/.test(info), `ogrinfo counts 400 features\n${info}`);
      check(/Geometry: Polygon/.test(info), 'ogrinfo reports a Polygon layer');
      check(/Extent: /.test(info), 'ogrinfo reports an extent, so gpkg_contents was patched at close');
    }
    if (HAS_DUCKDB) {
      const [count] = duckdbCount(opfsFile).split('|');
      check(count === '400', `DuckDB ST_Read reads 400 rows (got ${count})`);
    }

    // --- 3. the same input through the fallback writer -----------------
    const sqljsRun = await page.evaluate(
      (o) => window.__run({ which: 'sqljs', filename: 'sqljs-path.gpkg', ...o }),
      small,
    );
    console.log('\nsql.js path:', JSON.stringify(sqljsRun, null, 2));
    check(sqljsRun.error === null, `the sql.js fallback download succeeded (${JSON.stringify(sqljsRun.error)})`);
    check(sqljsRun.rows === 400, `the fallback wrote every row (got ${sqljsRun.rows})`);
    check(sqljsRun.leftovers.length === 0, 'the fallback leaves no SAHPool directory (it never makes one)');

    const sqljsFile = writeTemp('sqljs-path.gpkg', await page.evaluate(() => window.__bytes('sqljs-path.gpkg')));
    if (HAS_OGRINFO) {
      check(
        ogrSummary(opfsFile) === ogrSummary(sqljsFile),
        `both writers produce the same GeoPackage, as GDAL sees it\n--- opfs ---\n${ogrSummary(opfsFile)}\n--- sql.js ---\n${ogrSummary(sqljsFile)}`,
      );
    }
    if (HAS_DUCKDB) {
      check(duckdbCount(opfsFile) === duckdbCount(sqljsFile), `both writers produce the same rows and geometry (${duckdbCount(opfsFile)} vs ${duckdbCount(sqljsFile)})`);
    }

    // --- 3b. the two writers agree on VALUES, not just on counts -------
    await page.evaluate(() => window.__clear());
    const fixOpfs = await page.evaluate(() => window.__fixture({ which: 'opfs', filename: 'fixture-opfs.gpkg' }));
    const fixSqljs = await page.evaluate(() => window.__fixture({ which: 'sqljs', filename: 'fixture-sqljs.gpkg' }));
    console.log('\nfixture:', JSON.stringify({ opfs: fixOpfs, sqljs: fixSqljs }));
    check(fixOpfs.rows === 4 && fixSqljs.rows === 4, `both writers wrote the fixture (${fixOpfs.rows}, ${fixSqljs.rows})`);
    check(fixOpfs.warnings.length === 0, `the fixture went through the chunked path (${JSON.stringify(fixOpfs.warnings)})`);
    const fixOpfsFile = writeTemp('fixture-opfs.gpkg', await page.evaluate(() => window.__bytes('fixture-opfs.gpkg')));
    const fixSqljsFile = writeTemp('fixture-sqljs.gpkg', await page.evaluate(() => window.__bytes('fixture-sqljs.gpkg')));
    if (HAS_OGRINFO) {
      check(
        ogrSummary(fixOpfsFile) === ogrSummary(fixSqljsFile),
        `the two writers declare the same schema for the awkward fixture\n--- opfs ---\n${ogrSummary(fixOpfsFile)}\n--- sql.js ---\n${ogrSummary(fixSqljsFile)}`,
      );
    }
    if (HAS_DUCKDB) {
      const opfsRows = fixtureRows(fixOpfsFile);
      const sqljsRows = fixtureRows(fixSqljsFile);
      check(
        opfsRows === sqljsRows,
        `the two writers produce IDENTICAL VALUES for nulls, a Date, a bigint past 2^53, a boolean, a nested value and a 40 KB row\n--- opfs ---\n${opfsRows}\n--- sql.js ---\n${sqljsRows}`,
      );
      // ...and not identically empty, which would pass the line above.
      check(/9007199254740992|9007199254740993/.test(opfsRows), `the bigint column really is there (${opfsRows.split('\n')[1] ?? ''})`);
      check(/2026-12-02/.test(opfsRows), 'the Date column really is there');
      check(/"k":"v"|k.{0,3}:.{0,3}v/.test(opfsRows), 'the nested column really is there, as JSON text');
      check(opfsRows.split('\n').length === 5, `4 rows plus a header (got ${opfsRows.split('\n').length})`);
    }

    // --- 4. an aborted download leaves no quota behind -----------------
    await page.evaluate(() => window.__clear());
    const aborted = await page.evaluate(() =>
      window.__run({ which: 'opfs', filename: 'aborted.gpkg', batches: 8, rowsPerBatch: 50, vertices: 40, abortAfter: 1 }),
    );
    console.log('\naborted:', JSON.stringify(aborted, null, 2));
    check(aborted.state === 'cancelled', `the run really did cancel (state ${aborted.state})`);
    check(aborted.error?.code === 'CANCELLED', `it rejected with CANCELLED (got ${JSON.stringify(aborted.error)})`);
    check(aborted.leftovers.length === 0, `an aborted download leaves no SAHPool directory (${JSON.stringify(aborted.leftovers)})`);

    // --- 5. a crashed session's leftovers are swept on next use --------
    const swept = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      // A crashed session leaves its claim file behind, unheld -- which is
      // exactly how the sweep tells "crashed" from "running right now".
      const mk = async (name, withClaim) => {
        const dir = await root.getDirectoryHandle(name, { create: true });
        if (withClaim) await dir.getFileHandle('.cng-claim', { create: true });
        const opaque = await dir.getDirectoryHandle('.opaque', { create: true });
        const f = await opaque.getFileHandle('slot-0', { create: true });
        const w = await f.createWritable();
        await w.write(new Uint8Array(4096));
        await w.close();
      };
      await mk('.cng-gpkg-stale-session', true);
      // And one that never got as far as claiming itself, which must be
      // left alone: it is indistinguishable from a writer mid-startup.
      await mk('.cng-gpkg-unclaimed', false);
      const before = [];
      for await (const k of root.keys()) before.push(k);
      const run = await window.__run({ which: 'opfs', filename: 'after-crash.gpkg', batches: 1, rowsPerBatch: 10, vertices: 20 });
      const after = [];
      for await (const k of root.keys()) after.push(k);
      return { before, after, run };
    });
    console.log('\nsweep:', JSON.stringify({ before: swept.before, after: swept.after }, null, 2));
    check(swept.before.includes('.cng-gpkg-stale-session'), 'the stale directory existed before the run');
    check(!swept.after.includes('.cng-gpkg-stale-session'), `a crashed session’s leftovers are swept on next use (${JSON.stringify(swept.after)})`);
    check(
      swept.after.includes('.cng-gpkg-unclaimed'),
      `a directory that has not claimed itself is NOT swept -- it could be a writer mid-startup (${JSON.stringify(swept.after)})`,
    );
    check(swept.run.error === null, 'the download that swept them still succeeded');

    // --- 5b. two GeoPackage writers at once in one page ----------------
    await page.evaluate(() => window.__clear());
    const concurrent = await page.evaluate(() => window.__concurrent());
    console.log('\nconcurrent:', JSON.stringify(concurrent, null, 2));
    check(concurrent.vfsDirs[0] !== concurrent.vfsDirs[1], 'two writers got different VFS directories');
    check(concurrent.a.rows === 80 && concurrent.b.rows === 140, `both wrote every row (${concurrent.a.rows}, ${concurrent.b.rows})`);
    check(
      concurrent.a.warnings.length === 0 && concurrent.b.warnings.length === 0,
      `neither fell back to a whole-file copy (${JSON.stringify([concurrent.a.warnings, concurrent.b.warnings])})`,
    );
    check(concurrent.a.size === concurrent.a.bytes && concurrent.b.size === concurrent.b.bytes, 'both committed what they reported');
    check(concurrent.leftovers.length === 0, `and neither left a directory behind (${JSON.stringify(concurrent.leftovers)})`);
    if (HAS_OGRINFO) {
      const fa = writeTemp('concurrent-a.gpkg', await page.evaluate(() => window.__bytes('concurrent-a.gpkg')));
      const fb = writeTemp('concurrent-b.gpkg', await page.evaluate(() => window.__bytes('concurrent-b.gpkg')));
      check(/Feature Count: 80/.test(ogrSummary(fa)), 'the first concurrent GeoPackage is valid and complete');
      check(/Feature Count: 140/.test(ogrSummary(fb)), 'the second concurrent GeoPackage is valid and complete');
    }

    // --- 6. memory: peak renderer RSS against output size --------------
    if (measure) {
      // Playwright exposes no browser pid, so the measured set is every
      // chromium process that appeared after launch.
      //
      // Measured at TWO output sizes, both paths, because the claim being
      // tested is about the SLOPE, not one number: a writer that holds
      // its whole output costs memory in proportion to it, a writer that
      // streams to storage does not. A single size cannot tell the two
      // apart -- peak RSS also carries a fixed cost (the wasm runtime,
      // the page, one batch in flight) and whatever V8 has not yet
      // returned to the OS.
      const SIZES = [
        { label: 'half', batches: 10, rowsPerBatch: 50, vertices: 20000 },
        { label: 'full', batches: 20, rowsPerBatch: 50, vertices: 20000 },
        // `--large`: ~1.2 GB, the OPFS path only. This is the size the
        // whole change is for -- more than three times what the sql.js
        // path's own ceiling allows -- so there is nothing to compare it
        // against; it either completes or it does not.
        ...(large ? [{ label: 'large', batches: 80, rowsPerBatch: 50, vertices: 20000, opfsOnly: true }] : []),
      ];

      // EVERY measurement runs in a throwaway PERSISTENT profile, and
      // that is not a detail.
      //
      // Measured 2026-12-02, same code, same 305.7 MB of output, the
      // browser context the only difference: 6,361 ms in a Playwright
      // ephemeral context against 1,756 ms in a persistent profile. The
      // ephemeral context's OPFS charges roughly 3.6x per write, so a
      // throughput measured there is a measurement of Playwright. That is
      // how the figure "the OPFS path writes at ~47 MB/s, a fifth of
      // sql.js's speed" came about -- it was never a property of this
      // writer. (The same context also refuses OPFS writes past ~1.05 GB
      // while reporting a 10 GiB quota, which is how the ephemeral
      // context's effect was first noticed.) The `ephemeral` row below
      // keeps that artifact on the record rather than in the prose.
      //
      // REPEATS, likewise: the idle baseline alone varies by a hundred MB
      // or more between runs, so a single sample cannot carry a claim.
      // The tables report medians.
      const REPEATS = 3;
      const median = (xs) => {
        const s = [...xs].sort((a, b) => a - b);
        return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
      };

      /** One measured run in its own fresh page, profile and renderer. */
      const runOnce = async (which, size, { ephemeral = false } = {}) => {
        // A FRESH page (and renderer) per measurement: otherwise the
        // previous run's not-yet-returned memory becomes this run's
        // "idle" baseline, which is how the first version of this
        // script reported a 305 MB OPFS run as costing LESS than a 153
        // MB one.
        const measurePage = ephemeral ? await newHarnessPage() : await newPersistentHarnessPage();
        await measurePage.evaluate(() => window.__clear());
        // Warm the wasm BEFORE the baseline is taken, so the SQLite
        // runtime is a fixed cost inside the baseline rather than a
        // constant inside every delta.
        await measurePage.evaluate((w) => window.__warm(w), which);
        const { value, peakRss, baselineRss } = await withRssSampling(
          null,
          () => measurePage.evaluate((o) => window.__run(o), { which, filename: `measure-${which}.gpkg`, batches: size.batches, rowsPerBatch: size.rowsPerBatch, vertices: size.vertices }),
          preexistingChrome,
        );
        const profileDir = measurePage.__profileDir;
        await measurePage.context().close();
        if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
        await new Promise((r) => setTimeout(r, 1500)); // let the renderer process actually exit
        check(value.error === null, `measurement run (${which}, ${size.label}${ephemeral ? ', ephemeral' : ''}) succeeded: ${JSON.stringify(value.error)}`);
        return { ...value, peakRss, baselineRss, deltaRss: peakRss && baselineRss ? peakRss - baselineRss : null };
      };

      const collect = async (which, size, opts = {}) => {
        const runs = [];
        for (let i = 0; i < REPEATS; i++) runs.push(await runOnce(which, size, opts));
        const row = {
          which,
          sizeLabel: size.label + (opts.ephemeral ? ' (ephemeral)' : ''),
          ephemeral: !!opts.ephemeral,
          bytes: median(runs.map((r) => r.bytes)),
          deltaRss: median(runs.map((r) => r.deltaRss ?? 0)),
          baselineRss: median(runs.map((r) => r.baselineRss ?? 0)),
          elapsedMs: median(runs.map((r) => r.elapsedMs)),
          runs: runs.map((r) => ({ deltaRss: r.deltaRss, elapsedMs: Math.round(r.elapsedMs) })),
        };
        console.log(
          `\nmeasure ${which} (${row.sizeLabel}), median of ${REPEATS}: output ${fmtMB(row.bytes)}, ` +
            `peak-idle ${fmtMB(row.deltaRss)} (idle ${fmtMB(row.baselineRss)}), ${row.elapsedMs.toFixed(0)}ms, ` +
            `${((row.bytes / 1024 ** 2) / (row.elapsedMs / 1000)).toFixed(0)} MB/s\n  runs: ${JSON.stringify(row.runs)}`,
        );
        measurements.push(row);
        return row;
      };

      for (const size of SIZES) {
        for (const which of size.opfsOnly ? ['opfs'] : ['opfs', 'sqljs']) await collect(which, size);
      }
      // The artifact, kept on the record: the same size through the same
      // code in Playwright's ephemeral context.
      const fullSize = SIZES.find((s) => s.label === 'full');
      if (fullSize) await collect('opfs', fullSize, { ephemeral: true });

      console.log('\n| path | profile | output | idle renderer RSS | peak-idle | (peak-idle)/output | wall | MB/s |');
      console.log('|---|---|---|---|---|---|---|---|');
      for (const m of measurements) {
        const ratio = m.deltaRss && m.bytes ? (m.deltaRss / m.bytes).toFixed(2) + 'x' : 'n/a';
        const mbs = ((m.bytes / 1024 ** 2) / (m.elapsedMs / 1000)).toFixed(0);
        console.log(
          `| ${m.which} | ${m.ephemeral ? 'ephemeral' : 'persistent'} | ${fmtMB(m.bytes)} | ${fmtMB(m.baselineRss)} | ` +
            `${fmtMB(m.deltaRss)} | ${ratio} | ${(m.elapsedMs / 1000).toFixed(1)} s | ${mbs} |`,
        );
      }
      console.log(`\n(medians of ${REPEATS} runs each, every run in its own fresh page and profile, wasm warmed before the idle sample)`);

      // The slope: how many bytes of peak memory each extra output byte
      // cost, between the two sizes. This, not any single row, is the
      // claim -- a writer that holds its whole output costs memory in
      // proportion to it, and a writer that streams to storage does not.
      const slopes = {};
      for (const which of ['opfs', 'sqljs']) {
        const half = measurements.find((m) => m.which === which && m.sizeLabel === 'half');
        const full = measurements.find((m) => m.which === which && m.sizeLabel === 'full');
        if (!half?.deltaRss || !full?.deltaRss) continue;
        slopes[which] = (full.deltaRss - half.deltaRss) / (full.bytes - half.bytes);
        console.log(`slope (${which}): ${slopes[which].toFixed(2)} bytes of peak memory per output byte, between ${fmtMB(half.bytes)} and ${fmtMB(full.bytes)}`);
      }
      if (typeof slopes.opfs === 'number' && typeof slopes.sqljs === 'number') {
        check(slopes.opfs < slopes.sqljs, `the OPFS path's memory grows more slowly with output size than sql.js's (${slopes.opfs.toFixed(2)} vs ${slopes.sqljs.toFixed(2)} bytes per output byte)`);
      }

      // And the throughput claim, which was wrong in the other direction.
      const persistentFull = measurements.find((m) => m.which === 'opfs' && m.sizeLabel === 'full');
      const ephemeralFull = measurements.find((m) => m.which === 'opfs' && m.ephemeral);
      if (persistentFull && ephemeralFull) {
        const factor = ephemeralFull.elapsedMs / persistentFull.elapsedMs;
        console.log(`\nthe same code is ${factor.toFixed(1)}x slower in Playwright's ephemeral context than in a real profile`);
        check(factor > 1.5, `the ephemeral context's OPFS is measurably slower, so a throughput measured there is not this writer's (${factor.toFixed(1)}x)`);
      }
    }

    check(HAS_OGRINFO, 'ogrinfo is available, so the GDAL validation above actually ran');
    check(HAS_DUCKDB, 'duckdb is available, so the DuckDB validation above actually ran');
    check(consoleErrors.length === 0, `no console errors (${consoleErrors.join(' | ')})`);
  } finally {
    await browser.close();
    server?.kill();
  }

  if (failures.length) {
    console.error(`\n${failures.length} failure(s)`);
    process.exit(1);
  }
  console.log('\nAll format-gpkg OPFS checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
