// icebird patch: avro-deflate.
//
// Ported from portolan-browser (ISC, `src/utils/icebirdPatches/avroDeflate.js`,
// PR portolan-sdi/portolan-browser#150) with its comments kept, because the
// defect and the reasoning are the same here. See README.md in this folder.
//
// Upstream: hyparquet-compressors 1.1.3 `gunzip`, which icebird uses to
// decompress Avro `deflate` blocks.
// Issue: https://github.com/hyparam/hyparquet-compressors/issues/4
//
// Defect: `gunzip` throws "offset is out of bounds" on valid raw-deflate
// blocks. Apache Iceberg Go writes such blocks in its manifest files, and so
// does DuckDB's `COPY ... FORMAT iceberg`. A second defect: a manifest list
// can state a `manifest_length` shorter than the real file; icebird passes
// that length on as a read hint, and the truncated file breaks the inflate.
//
// MEASURED, 2026-12-03: without this patch, reading
// data.source.coop/c-loftus/iceberg-geo-test-fixtures fails at the first
// manifest with `RangeError: offset is out of bounds` from
// hyparquet-compressors/src/gzip.js. It is the patch that is load-bearing for
// every table this package has been run against.
//
// Patch: read every `.avro` file in full and ignore the length hint. Inflate
// each block with the platform `DecompressionStream`. Rewrite the file to the
// `null` codec, so icebird never calls `gunzip`.

const AVRO_MAGIC = [0x4f, 0x62, 0x6a, 0x01]; // "Obj" + version 1
const SYNC_LENGTH = 16;

/** @param {Uint8Array} bytes */
export function hasAvroMagic(bytes) {
  return bytes.length >= 4 && AVRO_MAGIC.every((b, i) => bytes[i] === b);
}

/**
 * Read one Avro zig-zag varint.
 * @param {{bytes: Uint8Array, offset: number}} reader
 */
function readLong(reader) {
  let n = 0n;
  let shift = 0n;
  let byte;
  do {
    if (reader.offset >= reader.bytes.length) throw new Error('avro: unexpected end of data');
    byte = reader.bytes[reader.offset++];
    n |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
  } while (byte & 0x80);
  return Number((n >> 1n) ^ -(n & 1n));
}

/** @param {number} value */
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

/**
 * How much one file may inflate to, in total, across every block.
 *
 * A deflate block states its COMPRESSED size and nothing about what it
 * becomes: a few kilobytes of zeros inflate to gigabytes, and the resolver
 * below holds the whole rewritten file in memory. No real Iceberg manifest
 * comes near this (the largest measured here is under 2 MB), so the cap is
 * generous enough to be invisible and small enough to stop a bomb.
 */
export const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

/**
 * Inflate one raw-deflate block with the platform decoder, charging what comes
 * out against a budget SHARED by every block of the file. The chunks are read
 * one at a time rather than through `Response.arrayBuffer()` so that the limit
 * stops the decoder instead of being noticed after it has already allocated.
 * @param {Uint8Array} data
 * @param {{ left: number }} budget
 */
async function inflateRaw(data, budget) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const bodyReader = stream.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await bodyReader.read();
      if (done) break;
      budget.left -= value.length;
      if (budget.left < 0) {
        throw new Error(`avro: deflate blocks inflate to more than the ${MAX_INFLATED_BYTES}-byte limit for one file`);
      }
      chunks.push(value);
      length += value.length;
    }
  } finally {
    bodyReader.cancel().catch(() => {});
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * Rewrite an Avro object container file from the `deflate` codec to the `null`
 * codec. Returns the input unchanged when it is not Avro or uses another codec.
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export async function avroDeflateToNull(bytes) {
  if (!hasAvroMagic(bytes)) return bytes;
  const reader = { bytes, offset: 4 };
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  // Header metadata map: blocks of (count, [key, value]...) ending with a zero count.
  /** @type {Array<[Uint8Array, Uint8Array]>} */
  const entries = [];
  let codec = 'null';
  let count = readLong(reader);
  while (count !== 0) {
    if (count < 0) {
      count = -count;
      readLong(reader); // block size in bytes, not needed
    }
    for (let i = 0; i < count; i++) {
      const keyLength = readLong(reader);
      const key = bytes.subarray(reader.offset, reader.offset + keyLength);
      reader.offset += keyLength;
      const valueLength = readLong(reader);
      const value = bytes.subarray(reader.offset, reader.offset + valueLength);
      reader.offset += valueLength;
      if (decoder.decode(key) === 'avro.codec') codec = decoder.decode(value);
      entries.push([key, value]);
    }
    count = readLong(reader);
  }
  if (codec !== 'deflate') return bytes;
  const sync = bytes.subarray(reader.offset, reader.offset + SYNC_LENGTH);
  reader.offset += SYNC_LENGTH;

  /** @type {number[]} */
  const header = [...AVRO_MAGIC, ...encodeLong(entries.length)];
  for (const [key, rawValue] of entries) {
    const value = decoder.decode(key) === 'avro.codec' ? encoder.encode('null') : rawValue;
    // Spread would overflow the stack on a large key or schema value, so push
    // in a loop for both -- a manifest's `avro.schema` value runs to tens of
    // kilobytes, and nothing stops a key being as long.
    header.push(...encodeLong(key.length));
    for (let i = 0; i < key.length; i++) header.push(key[i]);
    header.push(...encodeLong(value.length));
    for (let i = 0; i < value.length; i++) header.push(value[i]);
  }
  header.push(0); // end of metadata map

  // Read every block's bounds first, then inflate them together.
  /** @type {Array<{records: number, data: Uint8Array}>} */
  const blocks = [];
  while (reader.offset < bytes.length) {
    const records = readLong(reader);
    const size = readLong(reader);
    // Both are zig-zag varints read out of the file itself, so a hostile or
    // truncated .avro can state anything. A negative `size` walks the offset
    // BACKWARD, which is an endless loop appending endless blocks; a negative
    // `records` is simply not a count; and a size past the end of the buffer
    // means the block is not there to inflate.
    if (records < 0 || size < 0 || reader.offset + size + SYNC_LENGTH > bytes.length) {
      throw new Error(`avro: block header out of range (records ${records}, size ${size}) at offset ${reader.offset}`);
    }
    blocks.push({ records, data: bytes.subarray(reader.offset, reader.offset + size) });
    reader.offset += size + SYNC_LENGTH;
  }
  const budget = { left: MAX_INFLATED_BYTES };
  const inflated = await Promise.all(blocks.map((block) => inflateRaw(block.data, budget)));

  /** @type {Uint8Array[]} */
  const parts = [Uint8Array.from(header), sync];
  blocks.forEach((block, i) => {
    parts.push(Uint8Array.from([...encodeLong(block.records), ...encodeLong(inflated[i].length)]), inflated[i], sync);
  });

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let position = 0;
  for (const part of parts) {
    out.set(part, position);
    position += part.length;
  }
  return out;
}

/**
 * Wrap an icebird resolver so Avro files arrive with the `null` codec. Only
 * `.avro` paths are fetched in full and rewritten; every other path passes
 * through.
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 */
export function avroSafeResolver(base) {
  return {
    ...base,
    async reader(path, byteLength) {
      if (!/\.avro(\?|$)/i.test(path)) return base.reader(path, byteLength);
      // Ignore the length hint: a manifest list can state a manifest_length
      // that differs from the real file size, and a short hint truncates the
      // file and breaks the inflate step.
      const source = await base.reader(path);
      const raw = new Uint8Array(await source.slice(0, source.byteLength));
      const rewritten = await avroDeflateToNull(raw);
      return {
        byteLength: rewritten.length,
        slice: (start, end) => rewritten.buffer.slice(rewritten.byteOffset + start, rewritten.byteOffset + (end ?? rewritten.length)),
      };
    },
  };
}
