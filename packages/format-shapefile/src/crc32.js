// @cngeo/format-shapefile -- CRC-32 (IEEE, the one ZIP uses), in three
// pieces instead of one.
//
// WHY `crc32Combine`. A ZIP local file header carries its entry's CRC and
// size *before* the entry's bytes. This package's streaming writer learns
// the .shp/.shx/.dbf headers only at `close()` -- a file length, a
// bounding box, a record count -- while the bodies have long since been
// spooled out of memory. Holding the body back to CRC it with the header
// in one pass is precisely the buffering this rewrite removed, and
// reading the spool twice (once to CRC, once to emit) doubles the I/O on
// a multi-hundred-megabyte file.
//
// zlib's `crc32_combine` solves it exactly: CRC-32 is linear over GF(2),
// so the CRC of `header ++ body` is computable from the CRC of each and
// the body's length. The body's CRC accumulates as it is spooled
// (`crc32Update`), the header's is taken at `close()`, and this combines
// them -- one pass over the data, a conventional ZIP with correct local
// headers and no data descriptors, which is the most widely readable
// shape there is.

const GF2_DIM = 32;

/** The standard 256-entry CRC-32 table, built once.
 *
 *  Every byte of every component file passes through `crc32Update`, so its
 *  speed is the streaming writer's speed. The bit-at-a-time loop this
 *  replaced ran at 28.5 MB/s, measured on 64 MiB -- about 14 seconds of
 *  pure CRC on the 400 MiB download the memory harness writes, on a
 *  browser's main thread, where the OPFS spool also runs. The table does
 *  the same arithmetic a byte at a time at 296.2 MB/s (10.4x, same
 *  machine, same buffer), for 1 KiB of memory. `Int32Array` because the
 *  values are used with `^`, which is an int32 operation anyway. */
const TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** @param {Uint8Array} bytes @param {number} [seed] running state from a previous call (NOT a finished CRC) */
export function crc32Update(bytes, seed = 0xffffffff) {
  let crc = seed | 0;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ TABLE[(crc ^ bytes[i]) & 0xff];
  return crc >>> 0;
}

/** Finish a running state into the CRC a ZIP header carries. @param {number} state */
export function crc32Final(state) {
  return (state ^ 0xffffffff) >>> 0;
}

/** @param {Uint8Array} bytes @returns {number} */
export function crc32(bytes) {
  return crc32Final(crc32Update(bytes));
}

/** @param {number[]} mat @param {number} vec */
function gf2MatrixTimes(mat, vec) {
  let sum = 0;
  let i = 0;
  let v = vec >>> 0;
  while (v) {
    if (v & 1) sum ^= mat[i];
    v >>>= 1;
    i += 1;
  }
  return sum >>> 0;
}

/** @param {number[]} square @param {number[]} mat */
function gf2MatrixSquare(square, mat) {
  for (let n = 0; n < GF2_DIM; n++) square[n] = gf2MatrixTimes(mat, mat[n]);
}

/**
 * `crc32(a ++ b)` from `crc32(a)`, `crc32(b)` and `b.length` -- zlib's
 * `crc32_combine`, transcribed. `lenB` is a byte count, so it is taken as
 * an ordinary (possibly > 2^31) number rather than an int32.
 *
 * @param {number} crcA @param {number} crcB @param {number} lenB
 * @returns {number}
 */
export function crc32Combine(crcA, crcB, lenB) {
  if (!(lenB > 0)) return crcA >>> 0;

  const even = new Array(GF2_DIM).fill(0);
  const odd = new Array(GF2_DIM).fill(0);

  odd[0] = 0xedb88320; // the CRC-32 polynomial: one zero bit's operator
  let row = 1;
  for (let n = 1; n < GF2_DIM; n++) {
    odd[n] = row;
    row = (row << 1) >>> 0;
  }

  gf2MatrixSquare(even, odd); // two zero bits
  gf2MatrixSquare(odd, even); // four zero bits

  let crc = crcA >>> 0;
  let len = lenB;
  for (;;) {
    gf2MatrixSquare(even, odd);
    if (len % 2) crc = gf2MatrixTimes(even, crc);
    len = Math.floor(len / 2);
    if (len === 0) break;
    gf2MatrixSquare(odd, even);
    if (len % 2) crc = gf2MatrixTimes(odd, crc);
    len = Math.floor(len / 2);
    if (len === 0) break;
  }

  return (crc ^ (crcB >>> 0)) >>> 0;
}
