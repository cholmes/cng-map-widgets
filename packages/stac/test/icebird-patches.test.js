import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ICEBIRD_PATCHES,
  MAX_INFLATED_BYTES,
  SHORT_READ_RETRIES,
  avroDeflateToNull,
  avroSafeResolver,
  hasAvroMagic,
  locationPrefix,
  patchedResolver,
  rebasePath,
  rebasedResolver,
  verifiedResolver,
} from '../src/icebird-patches/index.js';

// Three patches that wrap the icebird resolver. The folder is meant to be
// deletable, so each test states the DEFECT it covers: when the upstream fix
// lands, these are what say whether the patch can go.

// --- a tiny Avro object container, built here -------------------------------
// The avro-deflate patch rewrites a `deflate` container to the `null` codec,
// so the test needs a real one. Writing the encoder here rather than
// importing the module's (which is private) means the module's decoder is
// checked against an independent implementation.

const AVRO_MAGIC = Uint8Array.from([0x4f, 0x62, 0x6a, 0x01]);
const SYNC = Uint8Array.from(Array.from({ length: 16 }, (_, i) => i + 1));
const utf8 = new TextEncoder();

/** Avro's zig-zag varint. */
function encodeLong(value) {
  let n = (BigInt(value) << 1n) ^ (value < 0 ? -1n : 0n);
  const out = [];
  while (n > 0x7fn) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function concat(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const SCHEMA_JSON = '{"type":"record","name":"manifest_entry","fields":[{"name":"status","type":"int"}]}';

/**
 * An Avro object container file: `magic`, a metadata map, a sync marker, then
 * one block per payload. `codec` goes in the map, and `compress` says whether
 * the payload bytes are deflated.
 */
async function avroFile({ codec = 'deflate', payloads = [Uint8Array.from([2, 4, 6])], records = 3, magic = AVRO_MAGIC, compress = codec === 'deflate' } = {}) {
  const entries = [
    [utf8.encode('avro.schema'), utf8.encode(SCHEMA_JSON)],
    [utf8.encode('avro.codec'), utf8.encode(codec)],
  ];
  const header = [magic, Uint8Array.from(encodeLong(entries.length))];
  for (const [key, value] of entries) {
    header.push(Uint8Array.from(encodeLong(key.length)), key, Uint8Array.from(encodeLong(value.length)), value);
  }
  header.push(Uint8Array.from([0]), SYNC);

  const blocks = [];
  for (const payload of payloads) {
    const data = compress ? await deflateRaw(payload) : payload;
    blocks.push(Uint8Array.from(encodeLong(records)), Uint8Array.from(encodeLong(data.length)), data, SYNC);
  }
  return concat([...header, ...blocks]);
}

/** Read back what `avroFile` writes: the codec, and each block's records and raw bytes. */
function readAvro(bytes) {
  let at = 4;
  const readLong = () => {
    let n = 0n;
    let shift = 0n;
    let byte;
    do {
      byte = bytes[at++];
      n |= BigInt(byte & 0x7f) << shift;
      shift += 7n;
    } while (byte & 0x80);
    return Number((n >> 1n) ^ -(n & 1n));
  };
  const decoder = new TextDecoder();
  const meta = {};
  let count = readLong();
  while (count !== 0) {
    if (count < 0) {
      count = -count;
      readLong();
    }
    for (let i = 0; i < count; i++) {
      const keyLength = readLong();
      const key = decoder.decode(bytes.subarray(at, at + keyLength));
      at += keyLength;
      const valueLength = readLong();
      meta[key] = bytes.subarray(at, at + valueLength);
      at += valueLength;
    }
    count = readLong();
  }
  const sync = bytes.subarray(at, at + 16);
  at += 16;
  const blocks = [];
  while (at < bytes.length) {
    const records = readLong();
    const size = readLong();
    blocks.push({ records, data: bytes.subarray(at, at + size) });
    at += size + 16;
  }
  return { codec: decoder.decode(meta['avro.codec']), schema: decoder.decode(meta['avro.schema']), sync, blocks };
}

// --- avro-deflate ----------------------------------------------------------
// DEFECT: hyparquet-compressors' `gunzip` throws "offset is out of bounds" on
// the valid raw-deflate blocks that Apache Iceberg Go and DuckDB write, so
// every table from those writers fails at its first manifest.

test('hasAvroMagic: the four-byte Obj\\x01 header, and anything else', () => {
  assert.equal(hasAvroMagic(AVRO_MAGIC), true);
  assert.equal(hasAvroMagic(Uint8Array.from([0x4f, 0x62, 0x6a, 0x02])), false, 'a version this is not written for');
  assert.equal(hasAvroMagic(Uint8Array.from([0x50, 0x41, 0x52, 0x31])), false, 'PAR1: a parquet file');
  assert.equal(hasAvroMagic(Uint8Array.from([0x4f, 0x62])), false, 'too short to tell');
});

test('avroDeflateToNull: a deflate container comes back as a null-codec one, byte for byte the same records', async () => {
  const payload = utf8.encode('one Iceberg manifest entry, as Avro would hold it');
  const file = await avroFile({ codec: 'deflate', payloads: [payload], records: 7 });
  const out = await avroDeflateToNull(file);

  const read = readAvro(out);
  assert.equal(read.codec, 'null', 'so icebird never calls the broken gunzip');
  assert.equal(read.schema, SCHEMA_JSON, 'every other metadata entry is kept verbatim');
  assert.deepEqual([...read.sync], [...SYNC], 'and so is the sync marker the blocks are framed with');
  assert.equal(read.blocks.length, 1);
  assert.equal(read.blocks[0].records, 7, 'the record count is what icebird reads to size the block');
  assert.deepEqual([...read.blocks[0].data], [...payload]);
});

test('avroDeflateToNull: every block of a multi-block file is inflated', async () => {
  const payloads = [utf8.encode('block one'), utf8.encode('block two'), utf8.encode('block three')];
  const out = await avroDeflateToNull(await avroFile({ codec: 'deflate', payloads }));
  const read = readAvro(out);
  assert.equal(read.blocks.length, 3);
  assert.deepEqual(read.blocks.map((b) => new TextDecoder().decode(b.data)), ['block one', 'block two', 'block three']);
});

test('avroDeflateToNull: a container that is already uncompressed is returned untouched', async () => {
  // Identity, not a rewrite: an unnecessary copy of every manifest would be
  // real bytes and real time on a table with hundreds of them.
  const file = await avroFile({ codec: 'null' });
  assert.equal(await avroDeflateToNull(file), file);
});

test('avroDeflateToNull: a codec this patch does not handle is left for icebird', async () => {
  // snappy, zstd, bzip2: hyparquet-compressors handles those, and silently
  // claiming them as `null` would hand icebird compressed bytes.
  const file = await avroFile({ codec: 'snappy', compress: false });
  assert.equal(await avroDeflateToNull(file), file);
});

test('avroDeflateToNull: something that is not Avro passes straight through', async () => {
  const parquet = utf8.encode('PAR1....');
  assert.equal(await avroDeflateToNull(parquet), parquet);
});

test('avroDeflateToNull: a large metadata value does not overflow the stack', async () => {
  // The header is rebuilt by pushing bytes; a spread of a 200 KB schema value
  // would have thrown RangeError, and a real Iceberg manifest's schema is
  // genuinely tens of KB.
  const big = 'x'.repeat(200_000);
  const entries = [
    [utf8.encode('avro.schema'), utf8.encode(big)],
    [utf8.encode('avro.codec'), utf8.encode('deflate')],
  ];
  const header = [AVRO_MAGIC, Uint8Array.from(encodeLong(entries.length))];
  for (const [key, value] of entries) {
    header.push(Uint8Array.from(encodeLong(key.length)), key, Uint8Array.from(encodeLong(value.length)), value);
  }
  header.push(Uint8Array.from([0]), SYNC);
  const data = await deflateRaw(utf8.encode('hello'));
  const file = concat([...header, Uint8Array.from(encodeLong(1)), Uint8Array.from(encodeLong(data.length)), data, SYNC]);

  const read = readAvro(await avroDeflateToNull(file));
  assert.equal(read.codec, 'null');
  assert.equal(read.schema.length, 200_000);
});

// A .avro file is bytes from the network, and nothing proves they came from
// an Iceberg writer. These three cases are what a HOSTILE one can say.

test('avroDeflateToNull: a block header that walks backwards is refused, not looped on', async () => {
  // `records` and `size` are zig-zag varints read out of the file. A negative
  // `size` moves the offset BACKWARD, which is an endless loop appending an
  // endless list of blocks until the tab dies.
  const header = [AVRO_MAGIC, Uint8Array.from(encodeLong(1)),
    Uint8Array.from(encodeLong('avro.codec'.length)), utf8.encode('avro.codec'),
    Uint8Array.from(encodeLong('deflate'.length)), utf8.encode('deflate'),
    Uint8Array.from([0]), SYNC];
  const data = await deflateRaw(utf8.encode('hello'));

  const negativeSize = concat([...header, Uint8Array.from(encodeLong(1)), Uint8Array.from(encodeLong(-8)), data, SYNC]);
  await assert.rejects(() => avroDeflateToNull(negativeSize), /out of range/);

  const negativeRecords = concat([...header, Uint8Array.from(encodeLong(-3)), Uint8Array.from(encodeLong(data.length)), data, SYNC]);
  await assert.rejects(() => avroDeflateToNull(negativeRecords), /out of range/);

  const overshoots = concat([...header, Uint8Array.from(encodeLong(1)), Uint8Array.from(encodeLong(data.length + 4096)), data, SYNC]);
  await assert.rejects(() => avroDeflateToNull(overshoots), /out of range/);
});

test('avroDeflateToNull: a deflate bomb is stopped at the inflated-bytes limit', async () => {
  // A few KB of zeros inflate to hundreds of MB, and the whole rewritten file
  // is held in memory. No real manifest comes anywhere near the cap.
  const bomb = await deflateRaw(new Uint8Array(MAX_INFLATED_BYTES + 1024 * 1024));
  assert.ok(bomb.length < 1024 * 1024, 'the point: the compressed form is tiny');
  const file = await avroFile({ codec: 'deflate', payloads: [bomb], compress: false });
  await assert.rejects(
    () => avroDeflateToNull(file),
    (err) => /limit/.test(err.message) && err.message.includes(String(MAX_INFLATED_BYTES)),
  );
});

test('avroSafeResolver: an .avro path is read in full, and the length hint is ignored', async () => {
  // SECOND DEFECT: a manifest list can state a `manifest_length` shorter than
  // the real file, and icebird passes it on as a read hint. A truncated file
  // breaks the inflate far from the cause.
  const file = await avroFile({ codec: 'deflate', payloads: [utf8.encode('entry')] });
  const asked = [];
  const base = {
    reader(path, byteLength) {
      asked.push({ path, byteLength });
      return Promise.resolve({
        byteLength: file.length,
        slice: (start, end) => Promise.resolve(file.buffer.slice(start, end ?? file.length)),
      });
    },
  };
  const source = await avroSafeResolver(base).reader('https://h/t/metadata/snap-1.avro', 12);
  assert.deepEqual(asked, [{ path: 'https://h/t/metadata/snap-1.avro', byteLength: undefined }], 'the wrong hint is not passed on');

  const bytes = new Uint8Array(await source.slice(0, source.byteLength));
  assert.equal(readAvro(bytes).codec, 'null');
  assert.notEqual(source.byteLength, file.length, 'the rewritten file is its own length, which icebird must be told');
});

test('avroSafeResolver: a parquet path is handed to the resolver below, hint and all', async () => {
  // Data files are the big reads; running them through a whole-file rewrite
  // would undo every byte this package saves.
  const inner = { byteLength: 999, slice: () => Promise.resolve(new ArrayBuffer(0)) };
  const asked = [];
  const base = {
    reader(path, byteLength) {
      asked.push({ path, byteLength });
      return Promise.resolve(inner);
    },
  };
  const source = await avroSafeResolver(base).reader('https://h/t/data/part-0.parquet', 485175);
  assert.equal(source, inner, 'the same object, not a wrapper');
  assert.deepEqual(asked, [{ path: 'https://h/t/data/part-0.parquet', byteLength: 485175 }]);
});

test('avroSafeResolver: an .avro path with a query string is still rewritten', async () => {
  const file = await avroFile({ codec: 'deflate' });
  const base = {
    reader: () => Promise.resolve({ byteLength: file.length, slice: (s, e) => Promise.resolve(file.buffer.slice(s, e ?? file.length)) }),
  };
  const source = await avroSafeResolver(base).reader('https://h/t/metadata/m0.avro?versionId=3');
  const bytes = new Uint8Array(await source.slice(0, source.byteLength));
  assert.equal(readAvro(bytes).codec, 'null');
});

test('avroSafeResolver: a slice of the rewritten file is the right window', async () => {
  const file = await avroFile({ codec: 'deflate' });
  const base = {
    reader: () => Promise.resolve({ byteLength: file.length, slice: (s, e) => Promise.resolve(file.buffer.slice(s, e ?? file.length)) }),
  };
  const source = await avroSafeResolver(base).reader('https://h/t/metadata/m0.avro');
  const whole = new Uint8Array(await source.slice(0, source.byteLength));
  const middle = new Uint8Array(await source.slice(4, 12));
  assert.deepEqual([...middle], [...whole.subarray(4, 12)]);
});

// --- rebase-location -------------------------------------------------------
// DEFECT: icebird turns an `s3://` path into an Amazon S3 host, which is
// wrong for every other S3-compatible store.

test('rebasePath: a path under the table location moves to the URL the table was read from', () => {
  const target = { from: 's3://bucket/warehouse/t', to: 'https://data.source.coop/org/repo/t' };
  assert.equal(rebasePath('s3://bucket/warehouse/t/data/part-0.parquet', target), 'https://data.source.coop/org/repo/t/data/part-0.parquet');
  assert.equal(rebasePath('s3://bucket/warehouse/t', target), 'https://data.source.coop/org/repo/t', 'the location itself');
});

test('rebasePath: the match stops at a path boundary', () => {
  // `s3://bucket/t-archive/x` is not under `s3://bucket/t`, and rewriting it
  // would read a different table's files and report them as this one's.
  const target = { from: 's3://bucket/t', to: 'https://h/t' };
  assert.equal(rebasePath('s3://bucket/t-archive/x.parquet', target), 's3://bucket/t-archive/x.parquet');
  assert.equal(rebasePath('s3://bucket/table/x.parquet', target), 's3://bucket/table/x.parquet');
});

test('rebasePath: a path outside the location, and a target with no prefix yet, pass through', () => {
  assert.equal(rebasePath('s3://other/x', { from: 's3://bucket/t', to: 'https://h/t' }), 's3://other/x');
  // Before the metadata is read, `from` is null: nothing can be mapped, and
  // the metadata read itself must not be rewritten.
  assert.equal(rebasePath('https://h/t/metadata/v1.metadata.json', { from: null, to: 'https://h/t' }), 'https://h/t/metadata/v1.metadata.json');
});

test('locationPrefix: an http(s) location needs no mapping at all', () => {
  // The live fixtures publish https locations, which is why this patch is a
  // no-op against them -- and must stay one.
  assert.equal(locationPrefix({ location: 'https://data.source.coop/org/repo/t' }), null);
  assert.equal(locationPrefix({ location: 'HTTP://h/t' }), null);
});

test('locationPrefix: a non-http location is the prefix to replace, without its trailing slashes', () => {
  assert.equal(locationPrefix({ location: 's3://bucket/warehouse/t' }), 's3://bucket/warehouse/t');
  assert.equal(locationPrefix({ location: 's3://bucket/warehouse/t//' }), 's3://bucket/warehouse/t');
  assert.equal(locationPrefix({ location: 'file:///Users/me/tables/t' }), 'file:///Users/me/tables/t');
});

test('locationPrefix: metadata with no usable location gives null', () => {
  assert.equal(locationPrefix({}), null);
  assert.equal(locationPrefix({ location: 42 }), null);
  assert.equal(locationPrefix(null), null);
});

test('rebasedResolver: the rebased path reaches the resolver below, with its length hint', () => {
  const asked = [];
  const base = { reader: (path, byteLength) => asked.push({ path, byteLength }) };
  const target = { from: 's3://bucket/t', to: 'https://h/t' };
  rebasedResolver(base, target).reader('s3://bucket/t/data/a.parquet', 1234);
  assert.deepEqual(asked, [{ path: 'https://h/t/data/a.parquet', byteLength: 1234 }]);
});

// --- short-reads -----------------------------------------------------------
// DEFECT: a range request can answer 206 with the right headers and fewer
// bytes than the range holds, when a network hop cuts the body short.
// hyparquet does not check, and fails far from the cause.

/** A source whose slices come back short for the first `shortTimes` tries. */
function flakySource(bytes, shortTimes) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    byteLength: bytes.length,
    slice(start, end) {
      calls += 1;
      const stop = end ?? bytes.length;
      const cut = calls <= shortTimes ? Math.floor((stop - start) / 2) : stop - start;
      return Promise.resolve(bytes.buffer.slice(start, start + cut));
    },
  };
}

test('verifiedResolver: a full-length read is returned as it is, and not read twice', async () => {
  const bytes = new Uint8Array(64);
  const source = flakySource(bytes, 0);
  const wrapped = await verifiedResolver({ reader: () => Promise.resolve(source) }).reader('https://h/t/data/a.parquet');
  const buffer = await wrapped.slice(0, 32);
  assert.equal(buffer.byteLength, 32);
  assert.equal(source.calls, 1);
});

test('verifiedResolver: a short read is tried again, and the retry\'s bytes are used', async () => {
  const bytes = new Uint8Array(64);
  const source = flakySource(bytes, 1);
  const wrapped = await verifiedResolver({ reader: () => Promise.resolve(source) }).reader('https://h/t/data/a.parquet');
  const buffer = await wrapped.slice(0, 40);
  assert.equal(buffer.byteLength, 40);
  assert.equal(source.calls, 2);
});

test('verifiedResolver: a read that stays short fails naming the file and the range', async () => {
  // The point of the patch: the error arrives AT the cause, instead of
  // "Invalid typed array length" from inside a parquet parser.
  const bytes = new Uint8Array(64);
  const source = flakySource(bytes, 99);
  const wrapped = await verifiedResolver({ reader: () => Promise.resolve(source) }).reader('https://h/t/data/a.parquet');
  await assert.rejects(
    () => wrapped.slice(8, 48),
    (err) => {
      assert.match(err.message, /Short read from https:\/\/h\/t\/data\/a\.parquet/);
      assert.match(err.message, /asked for 40 bytes at 8 and got 20/);
      return true;
    },
  );
  assert.equal(source.calls, SHORT_READ_RETRIES + 1, 'the first try plus its retries, and no more');
});

test('verifiedResolver: an open-ended slice is measured against the file length', async () => {
  const bytes = new Uint8Array(64);
  const source = flakySource(bytes, 0);
  const wrapped = await verifiedResolver({ reader: () => Promise.resolve(source) }).reader('https://h/t/m.avro');
  assert.equal((await wrapped.slice(16)).byteLength, 48);
});

// --- the wrapping order ----------------------------------------------------

test('patchedResolver: the patches wrap innermost-first, and the rebase target is the caller\'s to fill in', () => {
  assert.deepEqual(
    ICEBIRD_PATCHES.map((p) => p.name),
    ['rebase-location', 'short-reads', 'avro-deflate'],
    'rebase must be innermost (the others see the paths icebird asks for); avro-deflate outermost (it reads whole files through the rest)',
  );
  const { resolver, rebase } = patchedResolver({ reader: () => {} }, 'https://h/t');
  assert.deepEqual(rebase, { from: null, to: 'https://h/t' });
  assert.equal(typeof resolver.reader, 'function');
});

test('patchedResolver: every patch is applied, in order', () => {
  // A fake patch set proves the fold rather than the three real patches, so
  // removing one of them cannot quietly stop the others being applied.
  const order = [];
  const patches = ['inner', 'middle', 'outer'].map((name) => ({
    name,
    wrap: (base) => ({ reader: (path) => base.reader(`${path}|${name}`) }),
  }));
  const { resolver } = patchedResolver({ reader: (path) => order.push(path) }, 'https://h/t', patches);
  resolver.reader('p');
  assert.deepEqual(order, ['p|outer|middle|inner']);
});
