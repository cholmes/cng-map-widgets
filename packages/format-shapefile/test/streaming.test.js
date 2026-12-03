// The streaming rewrite's own tests: that the bytes did not change, that
// every spool backend produces the same ones, that the ZIP a stream
// yields is the ZIP the in-memory writer built, and that the two things
// the old writer claimed forced it to buffer (a shape type fixed per
// file, a null-geometry row) do not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShapefileFormat } from '../src/shapefile-writer.js';
import { writeZipStored, zipStoredStream } from '../src/zip.js';
import { writeDbf, dbfFields, dbfHeader, dbfRecord, DBF_EOF } from '../src/dbf.js';
import { assembleShpShx, buildShapeRecordContent, SHAPE_TYPE } from '../src/shp.js';
import { memorySpool, nodeSpool, CHUNK_BYTES } from '../src/spool.js';
import { crc32 } from '../src/crc32.js';

function hasCli(bin, args = ['--version']) {
  try {
    execFileSync(bin, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const HAS_OGRINFO = hasCli('ogrinfo');

function wkbPoint(x, y) {
  const buf = new Uint8Array(21);
  const view = new DataView(buf.buffer);
  buf[0] = 1;
  view.setUint32(1, 1, true);
  view.setFloat64(5, x, true);
  view.setFloat64(13, y, true);
  return buf;
}

function concat(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

async function write(batches, { backend = 'node', schema = [], crs = 'EPSG:4326', options = {} } = {}) {
  const format = createShapefileFormat({ backend });
  const chunks = [];
  const ctx = {
    writer: { write: (buf) => void chunks.push(buf), close: async () => {} },
    schema,
    geometryColumn: 'geometry',
    crs,
    options,
    attribution: [],
  };
  const writer = await format.open(ctx);
  for (const batch of batches) await writer.writeBatch(batch);
  const result = await writer.close();
  return { ...result, zip: concat(chunks), chunks: chunks.length, backend: writer.spoolBackend };
}

const SCHEMA = [{ name: 'name', type: 'string' }, { name: 'pop', type: 'int32' }, { name: 'geometry', type: 'geometry' }];
const BATCH = {
  rows: 3,
  columns: { name: ['a', 'b', 'c'], pop: [1, 2, 3] },
  geometry: [wkbPoint(1, 2), wkbPoint(3, 4), wkbPoint(5, 6)],
};

test('every spool backend writes byte-identical archives', async () => {
  const [node, memory] = await Promise.all([
    write([BATCH], { backend: 'node', schema: SCHEMA }),
    write([BATCH], { backend: 'memory', schema: SCHEMA }),
  ]);
  assert.equal(node.backend, 'node');
  assert.equal(memory.backend, 'memory');
  assert.deepEqual(Buffer.from(node.zip), Buffer.from(memory.zip));
  assert.equal(node.rows, 3);
  assert.equal(node.bytes, node.zip.length);
});

test('batch boundaries do not change the bytes', async () => {
  const whole = await write([BATCH], { schema: SCHEMA });
  const split = await write(
    [
      { rows: 1, columns: { name: ['a'], pop: [1] }, geometry: [wkbPoint(1, 2)] },
      { rows: 2, columns: { name: ['b', 'c'], pop: [2, 3] }, geometry: [wkbPoint(3, 4), wkbPoint(5, 6)] },
    ],
    { schema: SCHEMA },
  );
  assert.deepEqual(Buffer.from(whole.zip), Buffer.from(split.zip));
});

test('the streamed archive is byte-identical to what the in-memory assembly produced', async () => {
  // The pre-rewrite writer, reconstructed from the same building blocks:
  // decode everything, assemble whole .shp/.shx/.dbf buffers, then
  // `writeZipStored`. If the streaming path agrees with this byte for
  // byte, the rewrite is a memory change and nothing else.
  const contents = [[1, 2], [3, 4], [5, 6]].map((xy) => buildShapeRecordContent(SHAPE_TYPE.Point, { type: 'Point', coordinates: xy }));
  const { shp, shx } = assembleShpShx(SHAPE_TYPE.Point, contents, [1, 2, 5, 6]);
  const { bytes: dbf } = writeDbf([{ name: 'name', schemaType: 'string' }, { name: 'pop', schemaType: 'int32' }], [['a', 1], ['b', 2], ['c', 3]]);
  const expected = writeZipStored([
    { name: 'features.shp', data: shp },
    { name: 'features.shx', data: shx },
    { name: 'features.dbf', data: dbf },
    { name: 'features.prj', data: new TextEncoder().encode('GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]') },
    { name: 'features.cpg', data: new TextEncoder().encode('UTF-8') },
  ]);

  const actual = await write([BATCH], { schema: SCHEMA });
  // The .dbf header carries today's date in bytes 1-3 of its own entry,
  // identical in both, so a full comparison is fair.
  assert.deepEqual(Buffer.from(actual.zip), Buffer.from(expected));
});

test('zipStoredStream and writeZipStored agree, chunking and all', async () => {
  const a = new Uint8Array(100_000).fill(7);
  const b = new TextEncoder().encode('tiny');
  const whole = writeZipStored([{ name: 'a.bin', data: a }, { name: 'b.txt', data: b }]);
  const streamed = [];
  for await (const chunk of zipStoredStream([
    { name: 'a.bin', size: a.length, crc: crc32(a), read: async function* () { for (let at = 0; at < a.length; at += 7_000) yield a.subarray(at, Math.min(at + 7_000, a.length)); } },
    { name: 'b.txt', size: b.length, crc: crc32(b), read: () => [b] },
  ])) streamed.push(chunk);
  assert.deepEqual(Buffer.from(concat(streamed)), Buffer.from(whole));
});

test('zipStoredStream refuses an entry that yields the wrong number of bytes', async () => {
  const run = async (yielded, declared) => {
    const out = [];
    for await (const c of zipStoredStream([{ name: 'x', size: declared, crc: 0, read: () => [new Uint8Array(yielded)] }])) out.push(c);
  };
  await assert.rejects(() => run(5, 6), /declared 6 bytes and yielded 5/);
  await assert.rejects(() => run(7, 6), /more than its declared 6 bytes/);
});

test('null geometry before the first real one: the thing the old writer said forced it to buffer', async () => {
  // Rows 1 and 2 are null, row 3 is a Polygon. The streaming writer emits
  // rows 1-2 before it can know the file is a Polygon file -- and that is
  // fine, because a null record is a 4-byte shape-type-0 record whatever
  // the file's type is. ogrinfo is the arbiter.
  const wkbPolygon = (() => {
    const buf = new Uint8Array(1 + 4 + 4 + 4 + 5 * 16);
    const v = new DataView(buf.buffer);
    buf[0] = 1;
    v.setUint32(1, 3, true); // Polygon
    v.setUint32(5, 1, true); // one ring
    v.setUint32(9, 5, true); // five points
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    ring.forEach(([x, y], i) => {
      v.setFloat64(13 + i * 16, x, true);
      v.setFloat64(21 + i * 16, y, true);
    });
    return buf;
  })();

  const schema = [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }];
  const res = await write(
    [{ rows: 3, columns: { id: ['one', 'two', 'three'] }, geometry: [null, null, wkbPolygon] }],
    { schema },
  );
  assert.equal(res.rows, 3);

  const dir = mkdtempSync(join(tmpdir(), 'cng-shp-null-'));
  const path = join(dir, 'features.shp.zip');
  writeFileSync(path, Buffer.from(res.zip));
  if (HAS_OGRINFO) {
    const out = execFileSync('ogrinfo', ['-al', path]).toString();
    assert.match(out, /Feature Count: 3/);
    assert.match(out, /Geometry: Polygon/);
    // The two null rows read back as null geometry, not as empty polygons.
    assert.equal((out.match(/POLYGON/g) ?? []).length, 1);
  }
});

test('an all-null-geometry result still writes a readable Point shapefile', async () => {
  const schema = [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }];
  const res = await write([{ rows: 2, columns: { id: ['a', 'b'] }, geometry: [null, null] }], { schema });
  assert.equal(res.rows, 2);
  const dir = mkdtempSync(join(tmpdir(), 'cng-shp-allnull-'));
  const path = join(dir, 'features.shp.zip');
  writeFileSync(path, Buffer.from(res.zip));
  if (HAS_OGRINFO) {
    const out = execFileSync('ogrinfo', ['-al', path]).toString();
    assert.match(out, /Feature Count: 2/);
  }
});

test('an empty result writes an empty, readable archive', async () => {
  const res = await write([], { schema: [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }] });
  assert.equal(res.rows, 0);
  const dir = mkdtempSync(join(tmpdir(), 'cng-shp-empty-'));
  const path = join(dir, 'features.shp.zip');
  writeFileSync(path, Buffer.from(res.zip));
  if (HAS_OGRINFO) assert.match(execFileSync('ogrinfo', ['-al', path]).toString(), /Feature Count: 0/);
});

test('a big write really is streamed: many ZIP chunks, and the archive still opens', async () => {
  const rows = 40_000;
  const batch = {
    rows,
    columns: { id: Array.from({ length: rows }, (_, i) => `f${i}`) },
    geometry: Array.from({ length: rows }, (_, i) => wkbPoint(i / 1000, -i / 1000)),
  };
  const res = await write([batch], { schema: [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }] });
  assert.equal(res.rows, rows);
  // 40,000 rows at an 81-byte .dbf record is ~3.2 MB of .dbf alone, so
  // the output arrives in more than one chunk by construction. One chunk
  // would mean the whole archive was materialised.
  assert.ok(res.chunks > 3, `expected several chunks, got ${res.chunks}`);
  const dir = mkdtempSync(join(tmpdir(), 'cng-shp-big-'));
  const path = join(dir, 'features.shp.zip');
  writeFileSync(path, Buffer.from(res.zip));
  if (HAS_OGRINFO) assert.match(execFileSync('ogrinfo', ['-al', '-so', path]).toString(), new RegExp(`Feature Count: ${rows}`));
});

test('abort and a mid-write refusal both clean up the temp directory', async () => {
  const before = readdirSync(tmpdir()).filter((n) => n.startsWith('cng-shp-spool-')).length;

  const format = createShapefileFormat({ backend: 'node' });
  const writer = await format.open({ writer: { write() {} }, schema: [{ name: 'geometry', type: 'geometry' }], geometryColumn: 'geometry', crs: 'EPSG:4326', options: {}, attribution: [] });
  await writer.writeBatch({ rows: 1, columns: {}, geometry: [wkbPoint(0, 0)] });
  await writer.abort();

  // And the hard refusal path: mixing families mid-batch.
  const two = createShapefileFormat({ backend: 'node' });
  const w2 = await two.open({ writer: { write() {} }, schema: [{ name: 'geometry', type: 'geometry' }], geometryColumn: 'geometry', crs: 'EPSG:4326', options: {}, attribution: [] });
  const polygon = new Uint8Array(1 + 4 + 4 + 4 + 5 * 16);
  {
    const v = new DataView(polygon.buffer);
    polygon[0] = 1;
    v.setUint32(1, 3, true);
    v.setUint32(5, 1, true);
    v.setUint32(9, 5, true);
  }
  await assert.rejects(() => w2.writeBatch({ rows: 2, columns: {}, geometry: [wkbPoint(0, 0), polygon] }), /one shape type per file/);
  await w2.abort();

  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('cng-shp-spool-')).length;
  assert.equal(after, before, 'no spool directory left behind');
});

test('a sink that fails mid-stream leaves no spool behind, and the error reaches the caller', async () => {
  const before = readdirSync(tmpdir()).filter((n) => n.startsWith('cng-shp-spool-')).length;

  // 40,000 rows, so `close()` is well into streaming the ZIP by the time
  // the sink gives up -- the window where the spools are open, the
  // archive is half written, and `dispose()` has not run yet.
  const rows = 40_000;
  let chunks = 0;
  const format = createShapefileFormat({ backend: 'node' });
  const writer = await format.open({
    writer: {
      async write() {
        chunks += 1;
        if (chunks === 3) throw Object.assign(new Error('disk went away'), { code: 'SINK_WRITE_FAILED' });
      },
      close: async () => {},
    },
    schema: [{ name: 'id', type: 'string' }, { name: 'geometry', type: 'geometry' }],
    geometryColumn: 'geometry',
    crs: 'EPSG:4326',
    options: {},
    attribution: [],
  });
  await writer.writeBatch({
    rows,
    columns: { id: Array.from({ length: rows }, (_, i) => `f${i}`) },
    geometry: Array.from({ length: rows }, (_, i) => wkbPoint(i / 1000, 0)),
  });
  await assert.rejects(() => writer.close(), /disk went away/);
  // `close()`'s own `finally` disposes, so `abort()` afterwards (which
  // `download()` does) is a no-op rather than a double free.
  await writer.abort();

  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('cng-shp-spool-')).length;
  assert.equal(after, before, 'a failed sink must not leak the spool');
});

test('spools: append, seal, read back, dispose -- on both Node backends', async () => {
  for (const make of [async () => memorySpool(), () => nodeSpool('t.bin')]) {
    const spool = await make();
    const a = new Uint8Array(CHUNK_BYTES + 17).fill(3); // forces a flush
    const b = new TextEncoder().encode('tail');
    await spool.append(a);
    await spool.append(b);
    assert.equal(spool.size, a.length + b.length);
    await spool.seal();
    assert.equal(spool.crc, crc32(concat([a, b])));
    const out = [];
    for await (const chunk of spool.read()) out.push(chunk);
    assert.deepEqual(Buffer.from(concat(out)), Buffer.from(concat([a, b])));
    await assert.rejects(() => spool.append(b), /append after seal/);
    await spool.dispose();
  }
});

test('spools: read before seal is a programming error, not silent truncation', async () => {
  const spool = memorySpool();
  await spool.append(new Uint8Array([1]));
  assert.throws(() => spool.read(), /before seal/);
  await spool.dispose();
});

test('the .dbf pieces reassemble into exactly what writeDbf produces', () => {
  const columns = [{ name: 'name', schemaType: 'string' }, { name: 'n', schemaType: 'int32' }];
  const rows = [['a', 1], ['bb', 22]];
  const { bytes: whole } = writeDbf(columns, rows);
  const { fields } = dbfFields(columns);
  const parts = [dbfHeader(fields, rows.length), ...rows.map((r) => dbfRecord(fields, r, [])), new Uint8Array([DBF_EOF])];
  assert.deepEqual(Buffer.from(concat(parts)), Buffer.from(whole));
});


test('the probe picks a temp file in Node, and says why OPFS is not on the table', async () => {
  const { probeSpoolBackend, probeOpfs, probeNodeFs } = await import('../src/spool.js');
  assert.deepEqual(await probeNodeFs({ force: true }), { ok: true, reason: null });
  assert.deepEqual(await probeOpfs({ force: true }), { ok: false, reason: 'no-opfs' });
  assert.deepEqual(await probeSpoolBackend({ force: true }), { backend: 'node', reason: null });
});

test('probeShapefilePath updates the descriptor in place, and load() follows it', async () => {
  const { shapefileFormatDescriptor, probeShapefilePath, SPOOL_CAPABILITIES } = await import('../src/index.js');
  const decided = await probeShapefilePath({ force: true });
  assert.equal(decided.path, 'spool');
  assert.equal(decided.backend, 'node');
  assert.equal(shapefileFormatDescriptor.streaming, true);
  assert.equal(shapefileFormatDescriptor.capabilities, SPOOL_CAPABILITIES);
  assert.equal(shapefileFormatDescriptor.capabilities.memoryFactor, 0);
  assert.equal(shapefileFormatDescriptor.capabilities.maxOutputBytes, 2 * 1024 ** 3);

  const plugin = await shapefileFormatDescriptor.load();
  assert.equal(plugin.streaming, true);
  assert.equal(plugin.capabilities.memoryFactor, 0);
  // The descriptor's estimateBytes and the plugin's are the same function,
  // so the two can never disagree about a size.
  assert.equal(plugin.estimateBytes, shapefileFormatDescriptor.estimateBytes);
});
