#!/usr/bin/env node
// The OPFS spool, in a real browser. `npm test` covers the node and heap
// backends; the browser one is the backend that actually matters to a
// user, and no Node runtime has `navigator.storage.getDirectory()`.
//
// Drives the REAL `download()` for `format: 'shapefile'` through the real
// `shapefileFormatDescriptor` (so the real capability probe runs), into a
// real `fileSystemSink` over an OPFS handle -- the same commit semantics
// a save-picker handle has. Then it pulls the committed archive back out
// of OPFS and validates it with `ogrinfo` on this machine, so the claim
// is "GDAL reads it", not "the bytes look plausible".
//
// Also asserts the two things a spool can get wrong that a unit test on
// a fake cannot: that the spool directory is empty again afterwards
// (including after an abort), and that peak JS memory does not grow with
// the output.
//
// Usage: node packages/format-shapefile/test/browser/opfs-spool.verify.mjs [port]
//        (starts its own `serve.py` when no port is given)
//        --rows N   how many rows the big run writes (default 60,000)

import { chromium } from 'playwright';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const rowsFlag = args.indexOf('--rows');
const BIG_ROWS = rowsFlag === -1 ? 60_000 : Number(args[rowsFlag + 1]);

const failures = [];
function check(cond, msg) {
  if (!cond) {
    failures.push(msg);
    console.error('FAIL:', msg);
  } else {
    console.log('ok:', msg);
  }
}

function hasCli(bin, cliArgs = ['--version']) {
  try {
    execFileSync(bin, cliArgs, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const HAS_OGRINFO = hasCli('ogrinfo');

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startServer(port) {
  const proc = spawn('python3', [path.join(repoRoot, 'serve.py'), String(port)], { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/package.json`)).ok) return proc;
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
<title>shapefile OPFS spool harness</title>
<script type="importmap">
{ "imports": { "@cngeo/spec": "/packages/spec/src/index.js", "@cngeo/extract-core": "/packages/extract-core/src/index.js" } }
</script>
<body><div id="ready">loading</div></body>
<script type="module">
import { download, registerLazyFormat, effectiveCeiling } from '@cngeo/extract-core';
import { fileSystemSink } from '/packages/extract-core/src/sinks.js';
import { boundedExact } from '/packages/extract-core/src/bounded.js';
import { defaultCeiling } from '/packages/extract-core/src/ceiling.js';
import { shapefileFormatDescriptor, probeShapefilePath, sweepOpfsSpools, SPOOL_DIR, SPOOL_SWEEP_MIN_AGE_MS, MEMORY_CAPABILITIES, SPOOL_CAPABILITIES } from '/packages/format-shapefile/src/index.js';

registerLazyFormat(shapefileFormatDescriptor);

const DATASET = { spec: 'cng-dataset/1.0', source: { kind: 'parquet', url: 'https://example.test/d.parquet' } };
const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };
const PLAN = {
  geometryColumn: 'geometry',
  table: { crs: 'OGC:CRS84', columns: [{ name: 'id', type: 'string' }, { name: 'n', type: 'int32' }, { name: 'geometry', type: 'geometry' }] },
  resolved: { attribution: [] },
  outputColumns: ['id', 'n', 'geometry'],
  // The real planner always supplies these; suggestedFormatsFor() in
  // download.js reads them off the ENGINE plan, so a fake engine owes
  // them too.
  rows: boundedExact(3),
  readBytes: boundedExact(0),
  selectedParts: [{ url: 'https://example.test/d.parquet' }],
};

function polygonWkb(cx, cy, points) {
  const n = points + 1;
  const buf = new ArrayBuffer(1 + 4 + 4 + 4 + n * 16);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint32(1, 3, true);
  view.setUint32(5, 1, true);
  view.setUint32(9, n, true);
  for (let i = 0; i < n; i++) {
    const t = (i % points) / points * Math.PI * 2;
    view.setFloat64(13 + i * 16, cx + 0.01 * Math.cos(t), true);
    view.setFloat64(21 + i * 16, cy + 0.01 * Math.sin(t), true);
  }
  return new Uint8Array(buf);
}

function estimate(overrides = {}) {
  return {
    requestDigest: 'verify', rows: boundedExact(3), readBytes: boundedExact(0), outputBytes: boundedExact(0),
    files: { total: 1, selected: 1 }, rowGroups: { total: 1, selected: 1 }, requests: 1, prune: [],
    columns: PLAN.outputColumns, warnings: [], ceiling: { exceeded: false, limits: defaultCeiling(), breaches: [] },
    elapsedMs: 0, ...overrides,
  };
}

/** An engine that hands over \`rows\` rows in batches of \`batchRows\`, with a
 *  \`peak\` sampler run between batches. */
function fakeEngine({ rows, batchRows = 2000, vertices = 40, onBatchDone } = {}) {
  return {
    id: 'fake',
    capabilities: ['bbox', 'intersects'],
    async plan(dataset, area, filter) { return { dataset, area, filter, plan: PLAN }; },
    async run(enginePlan, onBatch, ctx) {
      let done = 0;
      while (done < rows) {
        const count = Math.min(batchRows, rows - done);
        const id = new Array(count), n = new Array(count), geometry = new Array(count);
        for (let i = 0; i < count; i++) {
          const k = done + i;
          id[i] = 'f' + k;
          n[i] = k;
          geometry[i] = polygonWkb((k % 3600) / 10 - 180, ((k / 3600) % 1700) / 10 - 85, vertices);
        }
        await onBatch({ rows: count, columns: { id, n }, geometry });
        done += count;
        await ctx.onProgress({ phase: 'reading', rowGroupsDone: 1, rowGroupsTotal: 1, rowsMatched: done, bytesRead: 0 });
        onBatchDone?.();
      }
      return { rows: done, readBytes: 0, requests: 1 };
    },
  };
}

async function opfsRoot() { return navigator.storage.getDirectory(); }
async function opfsHandle(name) { return (await opfsRoot()).getFileHandle(name, { create: true }); }

async function spoolDirEntries() {
  try {
    const dir = await (await opfsRoot()).getDirectoryHandle(SPOOL_DIR);
    const names = [];
    for await (const key of dir.keys()) names.push(key);
    return names;
  } catch {
    return [];
  }
}

async function clearOpfs() {
  const root = await opfsRoot();
  for await (const key of root.keys()) {
    try { await root.removeEntry(key, { recursive: true }); } catch { /* best effort */ }
  }
}

async function runDownload({ rows, filename, vertices = 40, sample = false }) {
  const handle = await opfsHandle(filename);
  const sink = await fileSystemSink({ handle });
  let peak = 0;
  const measure = () => {
    const used = performance.memory?.usedJSHeapSize ?? 0;
    if (used > peak) peak = used;
  };
  if (sample) measure();
  const h = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format: 'shapefile', filename }, {
    engine: fakeEngine({ rows, vertices, onBatchDone: sample ? measure : undefined }),
    sink,
    estimateOverride: estimate(),
  });
  const result = await h.result;
  if (sample) measure();
  const file = await (await opfsHandle(filename)).getFile();
  return {
    rows: result.rows,
    bytes: result.bytes,
    warnings: result.warnings ?? [],
    size: file.size,
    magic: [...new Uint8Array(await file.slice(0, 4).arrayBuffer())],
    spoolLeftovers: await spoolDirEntries(),
    peakJsHeap: peak,
  };
}

window.__probe = async () => {
  const decided = await probeShapefilePath({ force: true });
  return {
    decided,
    descriptor: {
      streaming: shapefileFormatDescriptor.streaming,
      memoryFactor: shapefileFormatDescriptor.capabilities.memoryFactor,
      maxOutputBytes: shapefileFormatDescriptor.capabilities.maxOutputBytes,
      path: shapefileFormatDescriptor.path,
      backend: shapefileFormatDescriptor.backend,
    },
    // The number the user's bug report was about, recomputed for the path
    // this browser actually gets.
    ceiling: {
      filesystem: effectiveCeiling({ format: shapefileFormatDescriptor, sink: { kind: 'filesystem' } }).outputBytes,
      memory: effectiveCeiling({ format: shapefileFormatDescriptor, sink: { kind: 'memory' } }).outputBytes,
      blob: effectiveCeiling({ format: shapefileFormatDescriptor, sink: { kind: 'blob' } }).outputBytes,
      unprobedMemoryFactor: MEMORY_CAPABILITIES.memoryFactor,
      spoolMemoryFactor: SPOOL_CAPABILITIES.memoryFactor,
    },
  };
};

window.__small = async () => {
  await clearOpfs();
  await probeShapefilePath({ force: true });
  const out = await runDownload({ rows: 500, filename: 'small.shp.zip' });
  // Hand the archive back as base64, for ogrinfo on the Node side.
  const file = await (await opfsHandle('small.shp.zip')).getFile();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { ...out, base64: btoa(binary) };
};

window.__big = async (rows) => {
  await clearOpfs();
  await probeShapefilePath({ force: true });
  return runDownload({ rows, filename: 'big.shp.zip', vertices: 60, sample: true });
};

/** A cancelled run must leave no spool behind. */
window.__cancelled = async () => {
  await clearOpfs();
  await probeShapefilePath({ force: true });
  const filename = 'cancelled.shp.zip';
  const sink = await fileSystemSink({ handle: await opfsHandle(filename) });
  let h;
  const engine = fakeEngine({ rows: 40_000, batchRows: 1_000, onBatchDone: () => { h?.cancel?.('verify cancel'); } });
  h = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format: 'shapefile', filename }, { engine, sink, estimateOverride: estimate() });
  let code = null;
  try { await h.result; } catch (err) { code = err?.code ?? String(err); }
  // Give the abort path a turn of the event loop to finish its cleanup.
  await new Promise((r) => setTimeout(r, 250));
  return { code, state: h.state, spoolLeftovers: await spoolDirEntries() };
};

/** The 2 GiB format cap must refuse up front, with suggestions. */
window.__capRefusal = async () => {
  await clearOpfs();
  await probeShapefilePath({ force: true });
  const filename = 'toobig.shp.zip';
  const sink = await fileSystemSink({ handle: await opfsHandle(filename) });
  const h = download(DATASET, null, FILTER, { spec: 'cng-output/1.0', format: 'shapefile', filename }, {
    engine: fakeEngine({ rows: 3 }), sink,
    estimateOverride: estimate({ ceiling: { exceeded: true, limits: { ...defaultCeiling(), outputBytes: 2 * 1024 ** 3 }, breaches: ['outputBytes'] } }),
  });
  try {
    await h.result;
    return { refused: false };
  } catch (err) {
    return { refused: true, code: err?.code ?? null, message: String(err?.message ?? err).slice(0, 300), breaches: err?.context?.breaches ?? null };
  } finally {
    await h.cancel?.('verify teardown').catch?.(() => {});
  }
};

// The sweep's two interlocks, against real OPFS rather than the unit
// tests' fake -- which is the point: the claim that a live spool cannot be
// removed is a claim about a browser's storage layer, and only a browser
// can confirm it.
window.__sweep = async () => {
  await clearOpfs();
  const dir = await (await opfsRoot()).getDirectoryHandle(SPOOL_DIR, { create: true });
  // No template literals in here: this whole harness is itself a template
  // literal in the .mjs file, so an interpolation would be evaluated in
  // Node rather than in the page.
  const nameFor = (ageMs, body) => (Date.now() - ageMs).toString(36) + '-abc123-' + body;

  // 1. A real write lock: a file with an open writable cannot be removed.
  const lockedName = nameFor(SPOOL_SWEEP_MIN_AGE_MS + 3600_000, 'body.shp');
  const lockedHandle = await dir.getFileHandle(lockedName, { create: true });
  const heldWritable = await lockedHandle.createWritable();
  await heldWritable.write(new Uint8Array([1, 2, 3]));
  let removeThrew = null;
  try {
    await dir.removeEntry(lockedName);
  } catch (err) {
    removeThrew = err?.name ?? String(err);
  }

  // 2. Age: an old spool goes, a fresh one stays, a foreign name is left.
  const staleName = nameFor(SPOOL_SWEEP_MIN_AGE_MS + 60_000, 'body.dbf');
  const freshName = nameFor(60_000, 'body.shx');
  const foreignName = nameFor(SPOOL_SWEEP_MIN_AGE_MS + 60_000, 'notours.bin');
  for (const name of [staleName, freshName, foreignName]) {
    const h = await dir.getFileHandle(name, { create: true });
    const w = await h.createWritable();
    await w.write(new Uint8Array([7]));
    await w.close();
  }

  // 3. Chromium's own .crswap swap file. createWritable() writes into a
  // sibling named <file>.crswap and renames it over the target at
  // close() -- so an interrupted page leaves one behind holding every
  // byte it had written, and it is the larger of the two leaks. The live
  // writable above has already created one (asserted through
  // beforeSweep); an ABANDONED one has no lock on it, which a page reload
  // produces and one evaluate() cannot, so the orphaned state is written
  // here directly.
  const beforeSweep = await spoolDirEntries();
  const orphanName = nameFor(SPOOL_SWEEP_MIN_AGE_MS + 60_000, 'body.shp.crswap');
  {
    const h = await dir.getFileHandle(orphanName, { create: true });
    const w = await h.createWritable();
    await w.write(new Uint8Array(1024));
    await w.close();
  }

  const swept = await sweepOpfsSpools({ force: true });
  const after = await spoolDirEntries();
  await heldWritable.abort().catch(() => {});
  return { removeThrew, swept, beforeSweep, after, lockedName, staleName, freshName, foreignName, orphanName };
};

document.getElementById('ready').textContent = 'ready';
</script>
`;

async function main() {
  const givenPort = positional[0];
  const port = givenPort ? Number(givenPort) : await freePort();
  const server = givenPort ? null : await startServer(port);

  const browser = await chromium.launch({ args: ['--js-flags=--expose-gc'] });
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  await page.route('**/shapefile-opfs-harness.html', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS_HTML }),
  );

  try {
    await page.goto(`http://localhost:${port}/shapefile-opfs-harness.html`);
    await page.waitForSelector('#ready:has-text("ready")', { timeout: 20000 });

    const probe = await page.evaluate(() => window.__probe());
    console.log('\n--- probe ---\n' + JSON.stringify(probe, null, 2));
    check(probe.decided.path === 'spool', `headless Chromium spools (path=${probe.decided.path}, backend=${probe.decided.backend}, reason=${probe.decided.reason})`);
    check(probe.descriptor.streaming === true, 'the probe makes the descriptor streaming');
    check(probe.descriptor.memoryFactor === 0, `memoryFactor is 0 after the probe (got ${probe.descriptor.memoryFactor})`);
    check(probe.ceiling.filesystem === 2 * 1024 ** 3, `the filesystem-sink ceiling is Shapefile's own 2 GiB (got ${probe.ceiling.filesystem})`);
    check(probe.ceiling.memory === 2 * 1024 ** 3, `the memory-sink ceiling is 2 GiB too (got ${probe.ceiling.memory})`);
    check(probe.ceiling.blob === 256 * 1024 ** 2, `a blob sink still caps at 256 MiB (got ${probe.ceiling.blob})`);

    const small = await page.evaluate(() => window.__small());
    const { base64, ...smallSummary } = small;
    console.log('\n--- 500 rows ---\n' + JSON.stringify(smallSummary, null, 2));
    check(small.rows === 500, `500 rows written (got ${small.rows})`);
    check(small.size === small.bytes, `the committed file is the reported size (${small.size} vs ${small.bytes})`);
    check(String.fromCharCode(...small.magic) === 'PK\u0003\u0004', `the committed bytes are a ZIP (got ${JSON.stringify(small.magic)})`);
    check(small.spoolLeftovers.length === 0, `the OPFS spool directory is empty afterwards (got ${JSON.stringify(small.spoolLeftovers)})`);

    if (HAS_OGRINFO) {
      const dir = mkdtempSync(path.join(tmpdir(), 'cng-shp-opfs-'));
      const file = path.join(dir, 'features.shp.zip');
      writeFileSync(file, Buffer.from(base64, 'base64'));
      const out = execFileSync('ogrinfo', ['-al', '-so', file], { maxBuffer: 1 << 24 }).toString();
      console.log(out.split('\n').filter((l) => /Feature Count|Geometry|Layer name|^[A-Za-z]+: /.test(l)).join('\n'));
      check(/Feature Count: 500/.test(out), 'ogrinfo reads 500 features out of the OPFS-spooled archive');
      check(/Geometry: Polygon/.test(out), 'ogrinfo reads it as a Polygon layer');
      const csv = execFileSync('ogrinfo', ['-al', '-q', '-where', "N = 499", file], { maxBuffer: 1 << 24 }).toString();
      check(/f499/.test(csv), 'the last row round-trips its attributes (f499)');
    } else {
      console.log('(ogrinfo not installed -- the GDAL read-back checks did not run)');
      failures.push('ogrinfo not installed: the GDAL validation of the OPFS archive did not run');
    }

    const big = await Promise.race([
      page.evaluate((rows) => window.__big(rows), BIG_ROWS),
      new Promise((_, rej) => setTimeout(() => rej(new Error('the big run did not finish within 180s')), 180_000)),
    ]);
    console.log('\n--- ' + BIG_ROWS.toLocaleString() + ' rows ---\n' + JSON.stringify(big, null, 2));
    check(big.rows === BIG_ROWS, `${BIG_ROWS} rows written (got ${big.rows})`);
    check(big.size === big.bytes, `the big file is the reported size (${big.size} vs ${big.bytes})`);
    check(big.spoolLeftovers.length === 0, `no spool left behind after the big run (got ${JSON.stringify(big.spoolLeftovers)})`);
    if (big.peakJsHeap > 0) {
      const ratio = big.peakJsHeap / big.size;
      console.log(`peak usedJSHeapSize ${(big.peakJsHeap / 1024 ** 2).toFixed(1)} MiB for ${(big.size / 1024 ** 2).toFixed(1)} MiB of output (${ratio.toFixed(2)}x)`);
      // Indicative, not the authority: `performance.memory` is coarse and
      // Chrome-only. The authoritative measurement is
      // test/memory.verify.mjs, in Node, where RSS and arrayBuffers are
      // both visible.
      check(ratio < 1, `peak JS heap stayed under 1x the output (${ratio.toFixed(2)}x)`);
    } else {
      console.log('(performance.memory unavailable -- see test/memory.verify.mjs for the authoritative numbers)');
    }

    const cancelled = await page.evaluate(() => window.__cancelled());
    console.log('\n--- cancelled ---\n' + JSON.stringify(cancelled, null, 2));
    check(cancelled.state === 'cancelled', `a cancelled run reaches the cancelled state (got ${cancelled.state})`);
    check(cancelled.spoolLeftovers.length === 0, `a cancelled run leaves no spool behind (got ${JSON.stringify(cancelled.spoolLeftovers)})`);

    const cap = await page.evaluate(() => window.__capRefusal());
    console.log('\n--- 2 GiB cap ---\n' + JSON.stringify(cap, null, 2));
    check(cap.refused && cap.code === 'CEILING_EXCEEDED', `an outputBytes breach still rejects with CEILING_EXCEEDED (${JSON.stringify(cap)})`);

    const sweep = await page.evaluate(() => window.__sweep());
    console.log('\n--- sweep ---\n' + JSON.stringify(sweep, null, 2));
    check(
      sweep.removeThrew === 'NoModificationAllowedError',
      `real OPFS refuses to remove a file with an open writable, which is interlock 2 (got ${JSON.stringify(sweep.removeThrew)})`,
    );
    check(
      sweep.beforeSweep.some((n) => n.endsWith('.crswap')),
      `Chromium's createWritable() really does leave a .crswap sibling, which is what the sweep has to collect (dir was ${JSON.stringify(sweep.beforeSweep)})`,
    );
    check(sweep.swept.removed === 2, `the sweep removed the stale spool AND the orphaned .crswap (got ${JSON.stringify(sweep.swept)})`);
    check(!sweep.after.includes(sweep.orphanName), 'an abandoned .crswap was collected, not skipped as a foreign name');
    check(sweep.after.includes(sweep.lockedName), 'a spool a download still holds open survived the sweep');
    check(sweep.after.includes(sweep.freshName), 'a spool younger than the age floor survived the sweep');
    check(sweep.after.includes(sweep.foreignName), 'a name this module did not write was left alone');
    check(!sweep.after.includes(sweep.staleName), 'the stale spool was collected');

    check(consoleErrors.length === 0, `no console errors (${consoleErrors.join(' | ')})`);
  } finally {
    await browser.close();
    server?.kill();
  }

  if (failures.length) {
    console.error(`\n${failures.length} failure(s)`);
    process.exit(1);
  }
  console.log('\nAll shapefile OPFS spool checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
