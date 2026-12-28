// Measures, rather than reasons about, what a large Shapefile download
// costs in memory -- the claim `capabilities.memoryFactor` makes, and the
// one `npm test` cannot make for itself (it needs hundreds of megabytes
// and tens of seconds).
//
//   node packages/format-shapefile/test/memory.verify.mjs            # ~400 MB output
//   node packages/format-shapefile/test/memory.verify.mjs --mb 1200  # bigger
//   node packages/format-shapefile/test/memory.verify.mjs --backend node
//
// It writes through the real `createShapefileFormat()` into a sink that
// counts bytes and drops them (so the SINK's memory is not measured --
// `memoryFactor` is about the format's own buffers, see
// extract-core/src/ceiling.js), samples RSS and heap throughout, and
// validates the result with `ogrinfo` where it is installed.
//
// Exit code is non-zero if the spool path's peak heap grows with the
// output, which is the whole point of the rewrite.

import { createShapefileFormat, SPOOL_CAPABILITIES, MEMORY_CAPABILITIES } from '../src/shapefile-writer.js';
import { runTool } from './helpers/run-tool.js';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const TARGET_MB = Number(flag('mb', 400));
const BACKENDS = flag('backend', null) ? [flag('backend', null)] : ['node', 'memory'];
const KEEP = args.includes('--keep');

const MIB = 1024 ** 2;

/** A polygon with `points` vertices, as WKB. ~16 bytes a vertex, which is
 *  what makes a few hundred megabytes reachable in a few hundred thousand
 *  rows rather than tens of millions. */
function wkbPolygon(cx, cy, points) {
  const n = points + 1; // closed ring
  const buf = new Uint8Array(1 + 4 + 4 + 4 + n * 16);
  const v = new DataView(buf.buffer);
  buf[0] = 1;
  v.setUint32(1, 3, true);
  v.setUint32(5, 1, true);
  v.setUint32(9, n, true);
  for (let i = 0; i < n; i++) {
    const t = (i % points) / points * Math.PI * 2;
    v.setFloat64(13 + i * 16, cx + 0.01 * Math.cos(t), true);
    v.setFloat64(21 + i * 16, cy + 0.01 * Math.sin(t), true);
  }
  return buf;
}

const VERTICES = 60;
const SCHEMA = [
  { name: 'id', type: 'int32' },
  { name: 'label', type: 'string' },
  { name: 'score', type: 'float64' },
  { name: 'geometry', type: 'geometry' },
];
// .shp record: 8 + 4 + 32 + 8 + (61 * 16) = 1028 B. .dbf record: 1 + 18 +
// 80 + 32 = 131 B. .shx: 8 B.
const BYTES_PER_ROW = 8 + 4 + 32 + 8 + (VERTICES + 1) * 16 + 131 + 8;
const ROWS = Math.max(1, Math.round((TARGET_MB * MIB) / BYTES_PER_ROW));
const BATCH_ROWS = 2_000;

function batchAt(start, rows) {
  const geometry = new Array(rows);
  const id = new Array(rows);
  const label = new Array(rows);
  const score = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const n = start + i;
    geometry[i] = wkbPolygon((n % 3600) / 10 - 180, ((n / 3600) % 1700) / 10 - 85, VERTICES);
    id[i] = n;
    label[i] = `feature-${n}`;
    score[i] = (n % 1000) / 1000;
  }
  return { rows, columns: { id, label, score }, geometry };
}

// `heapUsed` alone is the wrong meter here and measuring it alone is how
// a first draft of this script "proved" that holding 400 MB of
// Uint8Arrays costs 47 MiB: a typed array's backing store is EXTERNAL to
// V8's heap, counted under `arrayBuffers`, which is exactly where a
// memory spool's bytes sit. `held` below is heapUsed + arrayBuffers, and
// `rss` is the process's own resident size, as a cross-check that nothing
// hides outside both.
class Peak {
  constructor() {
    const m = process.memoryUsage();
    this.baseRss = m.rss;
    this.baseHeld = m.heapUsed + m.arrayBuffers;
    this.rss = 0;
    this.held = 0;
    this.timer = setInterval(() => this.sample(), 25);
    this.timer.unref?.();
  }
  sample() {
    const m = process.memoryUsage();
    if (m.rss - this.baseRss > this.rss) this.rss = m.rss - this.baseRss;
    const held = m.heapUsed + m.arrayBuffers - this.baseHeld;
    if (held > this.held) this.held = held;
  }
  stop() {
    this.sample();
    clearInterval(this.timer);
    return { rss: this.rss, held: this.held };
  }
}

/** @param {'node'|'memory'} backend */
async function run(backend, { toDisk }) {
  global.gc?.();
  await new Promise((r) => setTimeout(r, 50));

  const dir = await mkdtemp(join(tmpdir(), 'cng-shp-measure-'));
  const path = join(dir, 'features.shp.zip');
  const file = toDisk ? createWriteStream(path) : null;
  let bytes = 0;

  const format = createShapefileFormat({ backend });
  const peak = new Peak();
  const started = Date.now();

  const writer = await format.open({
    writer: {
      async write(chunk) {
        bytes += chunk.byteLength;
        if (file && !file.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))) {
          await new Promise((r) => file.once('drain', r));
        }
      },
      close: async () => {},
    },
    schema: SCHEMA,
    geometryColumn: 'geometry',
    crs: 'EPSG:4326',
    options: {},
    attribution: [],
  });

  for (let start = 0; start < ROWS; start += BATCH_ROWS) {
    await writer.writeBatch(batchAt(start, Math.min(BATCH_ROWS, ROWS - start)));
    peak.sample();
  }
  const result = await writer.close();
  const measured = peak.stop();
  const seconds = (Date.now() - started) / 1000;
  if (file) await new Promise((r) => file.end(r));

  let ogr = null;
  if (toDisk) {
    try {
      // `runTool`, so a GDAL failure here says what GDAL said rather than
      // just "Command failed".
      const out = runTool('ogrinfo', ['-al', '-so', path]);
      ogr = {
        features: Number(out.match(/Feature Count: (\d+)/)?.[1] ?? -1),
        geometry: out.match(/Geometry: (\w+)/)?.[1] ?? null,
        size: (await stat(path)).size,
      };
    } catch (err) {
      ogr = { error: err.message.split('\n')[0] };
    }
    if (!KEEP) await rm(dir, { recursive: true, force: true });
  } else {
    await rm(dir, { recursive: true, force: true });
  }

  return { backend, bytes, rows: result.rows, seconds, ...measured, ogr, path: KEEP ? path : null };
}

const fmt = (n) => `${(n / MIB).toFixed(1)} MiB`;

// One backend per process. RSS never shrinks back after a 400 MB run, so
// measuring two backends in one process makes the second look free --
// which is the other way this script could lie.
const only = flag('one', null);
if (only) {
  const r = await run(only, { toDisk: args.includes('--to-disk') });
  process.stdout.write(`\n__RESULT__${JSON.stringify(r)}\n`);
  process.exit(0);
}

const { execFile } = await import('node:child_process');
const { promisify } = await import('node:util');
const execFileAsync = promisify(execFile);

console.log(`${ROWS.toLocaleString()} rows x ${VERTICES}-vertex polygons -> ~${TARGET_MB} MB of .shp.zip`);
console.log('one child process per backend; "held" = V8 heapUsed + arrayBuffers (a typed array\'s bytes are external to the heap)\n');

const results = [];
let failed = false;
for (const backend of BACKENDS) {
  // Only the first backend writes the archive to disk and validates it;
  // every backend produces identical bytes (asserted in
  // streaming.test.js) and the disk write would otherwise distort the
  // comparison.
  const argv = [process.argv[1], '--one', backend, '--mb', String(TARGET_MB)];
  if (backend === BACKENDS[0]) argv.push('--to-disk');
  if (KEEP) argv.push('--keep');
  const { stdout } = await execFileAsync(process.execPath, ['--expose-gc', ...argv], { maxBuffer: 1 << 22 });
  const r = JSON.parse(stdout.split('__RESULT__')[1]);
  results.push(r);
  console.log(
    `${backend.padEnd(7)} output ${fmt(r.bytes).padStart(10)}  peak held ${fmt(r.held).padStart(10)}  peak rss ${fmt(r.rss).padStart(10)}  held/output ${(r.held / r.bytes).toFixed(3)}  ${r.seconds.toFixed(1)}s`,
  );
  if (r.ogr) {
    console.log(`        ogrinfo: ${JSON.stringify(r.ogr)}`);
    if (r.ogr.error || r.ogr.features !== r.rows) failed = true;
  }
}

console.log('');
const spool = results.find((r) => r.backend === 'node');
if (spool) {
  // The declared factor is 0: peak memory must not SCALE with the output.
  // Two gates, because one is not enough on its own:
  //
  //  - an absolute ceiling, which is not a fraction of the output. It is
  //    256 MiB and not the 128 MiB a first version of this used, because
  //    128 sits inside the measurement's own noise: peak held is
  //    dominated by how much garbage V8 lets accumulate between
  //    collections, which tracks allocation THROUGHPUT rather than
  //    retention. Measured on one machine, same build, five runs: 68.1
  //    MiB at 100 MB of output, 61.0 at 200, 66.2 and 135.8 on two runs
  //    at 400, 140.0 at 800, 80.9 at 900. A 128 MiB gate therefore failed
  //    at two of the sizes this repo's own docs quote, on a writer that
  //    is behaving exactly as claimed.
  //
  //  - the ratio, once the output is big enough for the fixed costs (a 1
  //    MiB spool buffer, one 2,000-row batch, V8's slack) to be a small
  //    part of it. This is the gate that actually discriminates: the heap
  //    backend measures 1.1x and fails it by a factor of two, while the
  //    spool path's ratio FALLS as the output grows, which is what
  //    "does not scale with the output" means.
  const allowance = 256 * MIB;
  const ratio = spool.held / spool.bytes;
  const ratioGate = spool.bytes > 256 * MIB ? 0.5 : null;
  const ok = spool.held < allowance && (ratioGate === null || ratio < ratioGate);
  console.log(
    `spool path declares memoryFactor ${SPOOL_CAPABILITIES.memoryFactor}: peak held ${fmt(spool.held)} vs ${fmt(allowance)} allowance` +
      (ratioGate === null ? ' (too small to judge the ratio)' : `, held/output ${ratio.toFixed(3)} vs ${ratioGate}`) +
      ` -- ${ok ? 'PASS' : 'FAIL'}`,
  );
  if (!ok) failed = true;
  if (ratioGate === null) console.log(`        (run with --mb 600 or more for the ratio gate, which is the one that tells a spool from a heap)`);
}
const heap = results.find((r) => r.backend === 'memory');
if (heap) {
  const factor = heap.held / heap.bytes;
  const ok = factor <= MEMORY_CAPABILITIES.memoryFactor;
  console.log(`heap fallback declares memoryFactor ${MEMORY_CAPABILITIES.memoryFactor}: measured ${factor.toFixed(3)} -- ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
