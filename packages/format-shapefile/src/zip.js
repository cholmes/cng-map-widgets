// @cngeo/format-shapefile -- minimal STORED-only (uncompressed) ZIP
// writer, in two flavours over one set of record builders.
//
// WHY A ZIP AT ALL. A Shapefile is five sibling files
// (.shp/.shx/.dbf/.prj/.cpg), and extract-core's Sink is one
// WritableStream for one file, so this package bundles them into a single
// `.shp.zip` -- the container GDAL/ogr2ogr and QGIS open directly (no
// manual unzip step), the same choice the terrio-js probe in
// experiments/e10-heavy-formats/RESULTS.md independently made. Pulling in
// `jszip` (measured: 37KB gzip) for five files with no compression needed
// would be the one dependency this package otherwise has zero reason to
// carry.
//
// `writeZipStored` builds the whole archive in memory, which is fine for
// the five small buffers it was written for and is still used by callers
// that have them. `zipStoredStream` is the streaming form the format
// plugin uses: it takes each entry's size and CRC up front (which is why
// crc32.js has `crc32Combine`) and yields chunks, so a 500 MB .shp passes
// through without ever being one 500 MB array.
//
// STORED, not deflated, in both: the .shp body is float64 coordinates,
// which deflate barely touches, and the CRC-up-front trick above has no
// equivalent for a compressed size nobody can predict.

import { crc32 } from './crc32.js';

/** No ZIP64 here: every size/offset field below is 32-bit. A Shapefile
 *  component past 4 GiB is unreadable anyway (the .shx stores byte
 *  offsets as signed int32 *words*), so this is refused rather than
 *  silently truncated. */
const ZIP32_MAX = 0xffffffff;

function u16(view, offset, value) { view.setUint16(offset, value, true); }
function u32(view, offset, value) { view.setUint32(offset, value, true); }

/** @param {{ name: Uint8Array, crc: number, size: number }} e */
function localHeader(e) {
  const buf = new Uint8Array(30 + e.name.length);
  const v = new DataView(buf.buffer);
  u32(v, 0, 0x04034b50);
  u16(v, 4, 20); // version needed
  u16(v, 6, 0); // flags: no data descriptor -- sizes and CRC are known here
  u16(v, 8, 0); // method: stored
  u16(v, 10, 0); // mod time
  u16(v, 12, 0x21); // mod date (a fixed, valid DOS date: 1980-01-01)
  u32(v, 14, e.crc);
  u32(v, 18, e.size);
  u32(v, 22, e.size);
  u16(v, 26, e.name.length);
  u16(v, 28, 0); // extra field length
  buf.set(e.name, 30);
  return buf;
}

/** @param {{ name: Uint8Array, crc: number, size: number, offset: number }} e */
function centralHeader(e) {
  const buf = new Uint8Array(46 + e.name.length);
  const v = new DataView(buf.buffer);
  u32(v, 0, 0x02014b50);
  u16(v, 4, 20); // version made by
  u16(v, 6, 20); // version needed
  u16(v, 8, 0); // flags
  u16(v, 10, 0); // method
  u16(v, 12, 0); // mod time
  u16(v, 14, 0x21); // mod date
  u32(v, 16, e.crc);
  u32(v, 20, e.size);
  u32(v, 24, e.size);
  u16(v, 28, e.name.length);
  u16(v, 30, 0); // extra length
  u16(v, 32, 0); // comment length
  u16(v, 34, 0); // disk number start
  u16(v, 36, 0); // internal attrs
  u32(v, 38, 0); // external attrs
  u32(v, 42, e.offset);
  buf.set(e.name, 46);
  return buf;
}

/** @param {number} count @param {number} size @param {number} start */
function endOfCentralDirectory(count, size, start) {
  const buf = new Uint8Array(22);
  const v = new DataView(buf.buffer);
  u32(v, 0, 0x06054b50);
  u16(v, 4, 0); // disk number
  u16(v, 6, 0); // disk with central dir
  u16(v, 8, count);
  u16(v, 10, count);
  u32(v, 12, size);
  u32(v, 16, start);
  u16(v, 20, 0); // comment length
  return buf;
}

/** @param {string} name @param {number} size */
function refuseOversize(name, size) {
  if (size > ZIP32_MAX) {
    throw new Error(
      `@cngeo/format-shapefile: "${name}" is ${size} bytes, past the 4 GiB a 32-bit ZIP entry (and a Shapefile's own int32 word offsets) can address.`,
    );
  }
}

/**
 * @param {{ name: string, data: Uint8Array }[]} files
 * @returns {Uint8Array} a valid ZIP archive, STORED (uncompressed) entries
 */
export function writeZipStored(files) {
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    refuseOversize(file.name, file.data.length);
    const e = { name: encoder.encode(file.name), crc: crc32(file.data), size: file.data.length, offset };
    const local = localHeader(e);
    parts.push(local, file.data);
    central.push(e);
    offset += local.length + file.data.length;
  }

  const centralDirStart = offset;
  for (const e of central) {
    const header = centralHeader(e);
    parts.push(header);
    offset += header.length;
  }
  parts.push(endOfCentralDirectory(central.length, offset - centralDirStart, centralDirStart));

  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/**
 * The same archive, yielded in chunks instead of returned whole.
 *
 * Each entry states its total `size` and `crc` BEFORE its bytes are read
 * -- that is the whole point, since a STORED ZIP's local header carries
 * both and this writer never rewinds. `read()` is called once and must
 * yield exactly `size` bytes; a mismatch corrupts the archive and is
 * therefore checked, not trusted.
 *
 * @param {readonly { name: string, size: number, crc: number, read: () => AsyncIterable<Uint8Array>|Iterable<Uint8Array> }[]} entries
 * @returns {AsyncGenerator<Uint8Array>}
 */
export async function* zipStoredStream(entries) {
  const encoder = new TextEncoder();
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    refuseOversize(entry.name, entry.size);
    const e = { name: encoder.encode(entry.name), crc: entry.crc >>> 0, size: entry.size, offset };
    const local = localHeader(e);
    yield local;
    offset += local.length;

    let written = 0;
    for await (const chunk of entry.read()) {
      if (chunk.length === 0) continue;
      written += chunk.length;
      if (written > entry.size) {
        throw new Error(`@cngeo/format-shapefile: ZIP entry "${entry.name}" yielded more than its declared ${entry.size} bytes.`);
      }
      yield chunk;
    }
    if (written !== entry.size) {
      throw new Error(`@cngeo/format-shapefile: ZIP entry "${entry.name}" declared ${entry.size} bytes and yielded ${written}.`);
    }
    offset += written;
    central.push(e);
  }

  const centralDirStart = offset;
  for (const e of central) {
    const header = centralHeader(e);
    yield header;
    offset += header.length;
  }
  yield endOfCentralDirectory(central.length, offset - centralDirStart, centralDirStart);
}
