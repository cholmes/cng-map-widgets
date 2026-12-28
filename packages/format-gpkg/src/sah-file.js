// @cngeo/format-gpkg -- reading a finished database back OUT of an
// `opfs-sahpool` pool file, in chunks.
//
// Why this file exists at all. `installOpfsSAHPoolVfs()`'s pool utility
// offers exactly one way to get a database's bytes: `exportFile(name)`,
// which returns the whole file as one `Uint8Array`. That is precisely the
// copy GitHub issue #3 is about removing -- a 2 GB GeoPackage would
// materialize 2 GB in the worker's heap on the last line of an otherwise
// flat-memory write. So the OPFS writer instead reads the underlying OPFS
// file directly, `File.slice()` by `File.slice()`, and posts each slice to
// the sink.
//
// Doing that means knowing two things about the SAHPool on-disk layout,
// neither of which is public API:
//
//   1. each pool file begins with a 4096-byte header (`SECTOR_SIZE` /
//      `HEADER_OFFSET_DATA` in sqlite-wasm's sahpool implementation) and
//      the database's own first byte is at offset 4096;
//   2. the header's first 512 bytes are the client-visible file name as
//      NUL-padded UTF-8 (`HEADER_MAX_PATH_SIZE`), which is how a specific
//      database is found among the pool's opaque, randomly-named files.
//
// Both are *verified at runtime* rather than trusted: a candidate file is
// accepted only if its name header matches the database this writer
// created AND the 16 bytes at offset 4096 are SQLite's own magic string.
// If no file passes, the writer falls back to `exportFile()` (correct, one
// whole-file copy, today's memory profile) rather than failing -- see
// opfs-writer.js. The SQLite file header fields read here (page size at
// offset 16, page count at offset 28, the change counter at 24 and the
// version-valid-for number at 92, all big-endian) are part of the published
// SQLite file format, not an implementation detail -- including its rule
// that the page count is only trustworthy when those last two agree, which
// is what keeps a chunked read from silently truncating.
//
// EVERY function in this module is deliberately self-contained -- no
// imports, no module-scope references -- because opfs-worker-source.js
// stringifies them (`Function.prototype.toString`) into the worker's blob
// source. A reference to anything outside a function body would resolve
// in this module and be `undefined` in the worker. The payoff is that
// these helpers are ordinary testable code (test/gpkg-sah-file.test.js)
// instead of text inside a template literal.

/** Offset of a SAHPool file's first database byte (`HEADER_OFFSET_DATA`). */
export const SAH_HEADER_OFFSET_DATA = 4096;

/** Bytes of a SAHPool header reserved for the client-visible file name. */
export const SAH_HEADER_MAX_PATH_SIZE = 512;

/**
 * The client-visible file name a SAHPool header carries, or `''` for an
 * unused pool slot. `bytes` must cover at least the first 512 bytes of
 * the pool file.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function sahHeaderName(bytes) {
  const max = Math.min(512, bytes.length);
  let end = 0;
  while (end < max && bytes[end] !== 0) end++;
  if (end === 0) return '';
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/**
 * True if `bytes` begins with SQLite's file-header magic
 * (`"SQLite format 3\0"`).
 * @param {Uint8Array} bytes
 */
export function isSqliteHeader(bytes) {
  const magic = [83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0];
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
  return true;
}

/** How many bytes of a database `sqliteDbSize` needs: through the
 *  version-valid-for number at offset 92. A caller that reads less cannot
 *  check the in-header size's validity and will always get 0. */
export const SQLITE_HEADER_BYTES = 96;

/**
 * The database's length in bytes, from its own file header: page size
 * (offset 16, big-endian uint16, where 1 means 65536) times page count
 * (offset 28, big-endian uint32).
 *
 * Returns 0 -- "don't know", which the caller treats as a reason to use
 * the pool file's own size instead -- when the header is too short, is not
 * SQLite's, carries a page count of 0, or **declares a size the file
 * format calls invalid**. That last condition is the file format's own,
 * quoted: "The in-header database size is only valid if it is non-zero and
 * if the 4-byte change counter at offset 24 exactly matches the
 * version-valid-for number at offset 92." A legacy writer (or a database
 * modified by one) leaves the two disagreeing and the page count stale, and
 * trusting it there means slicing fewer bytes than the database has -- a
 * silently truncated GeoPackage, reported as a success. Both numbers are
 * compared UNSIGNED, because either may have its high bit set.
 *
 * @param {Uint8Array} bytes - at least `SQLITE_HEADER_BYTES` of the database.
 */
export function sqliteDbSize(bytes) {
  if (bytes.length < 96 || !isSqliteHeader(bytes)) return 0;
  const u32 = (at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  if (u32(24) !== u32(92)) return 0;
  const rawPageSize = (bytes[16] << 8) | bytes[17];
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  const pageCount = u32(28);
  if (pageSize < 512 || pageCount === 0) return 0;
  return pageSize * pageCount;
}
