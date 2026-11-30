// The three things the OPFS writer has to know about an `opfs-sahpool`
// pool file to read a finished database back out in chunks (src/sah-file.js).
// These are the functions that decide whether the chunked path runs at all
// -- a wrong answer here is what makes it fall back to a whole-file
// `exportFile()` copy -- and they are pure, so they are tested directly
// rather than through a browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SAH_HEADER_OFFSET_DATA, sahHeaderName, isSqliteHeader, sqliteDbSize } from '../src/sah-file.js';

const SQLITE_MAGIC = 'SQLite format 3\0';

/** A pool file header + a database header, as sahpool lays them out. */
function poolFile({ name = '/features.gpkg', pageSize = 4096, pageCount = 3, magic = SQLITE_MAGIC } = {}) {
  const bytes = new Uint8Array(SAH_HEADER_OFFSET_DATA + 100);
  bytes.set(new TextEncoder().encode(name), 0);
  const db = bytes.subarray(SAH_HEADER_OFFSET_DATA);
  db.set(new TextEncoder().encode(magic).subarray(0, 16), 0);
  if (magic === SQLITE_MAGIC) db[15] = 0; // the trailing NUL the encoder drops
  const raw = pageSize === 65536 ? 1 : pageSize;
  db[16] = (raw >> 8) & 0xff;
  db[17] = raw & 0xff;
  db[28] = (pageCount >>> 24) & 0xff;
  db[29] = (pageCount >>> 16) & 0xff;
  db[30] = (pageCount >>> 8) & 0xff;
  db[31] = pageCount & 0xff;
  return bytes;
}

test('the data offset is sahpool’s 4096-byte sector header', () => {
  assert.equal(SAH_HEADER_OFFSET_DATA, 4096);
});

test('sahHeaderName reads the NUL-padded client file name', () => {
  assert.equal(sahHeaderName(poolFile({ name: '/features.gpkg' })), '/features.gpkg');
  assert.equal(sahHeaderName(poolFile({ name: '/a-very-long-layer-name.gpkg' })), '/a-very-long-layer-name.gpkg');
});

test('sahHeaderName returns the empty string for an unused pool slot', () => {
  // An unused slot's header is all zeroes -- which is exactly how the
  // writer tells "not my database" from "no database at all".
  assert.equal(sahHeaderName(new Uint8Array(SAH_HEADER_OFFSET_DATA)), '');
});

test('sahHeaderName does not read past the 512-byte name field', () => {
  const bytes = new Uint8Array(1024).fill(65); // 'A', no NUL anywhere
  assert.equal(sahHeaderName(bytes).length, 512);
});

test('isSqliteHeader accepts the real magic and rejects near misses', () => {
  const file = poolFile();
  assert.equal(isSqliteHeader(file.subarray(SAH_HEADER_OFFSET_DATA)), true);
  assert.equal(isSqliteHeader(poolFile({ magic: 'SQLite format 4\0' }).subarray(SAH_HEADER_OFFSET_DATA)), false);
  // The pool header itself must never be mistaken for a database.
  assert.equal(isSqliteHeader(file), false);
  assert.equal(isSqliteHeader(new Uint8Array(4)), false);
});

test('sqliteDbSize multiplies the page size by the page count', () => {
  assert.equal(sqliteDbSize(poolFile({ pageSize: 4096, pageCount: 3 }).subarray(SAH_HEADER_OFFSET_DATA)), 12288);
  assert.equal(sqliteDbSize(poolFile({ pageSize: 512, pageCount: 7 }).subarray(SAH_HEADER_OFFSET_DATA)), 3584);
});

test('sqliteDbSize reads a page size of 1 as 65536, per the SQLite file format', () => {
  assert.equal(sqliteDbSize(poolFile({ pageSize: 65536, pageCount: 2 }).subarray(SAH_HEADER_OFFSET_DATA)), 131072);
});

test('sqliteDbSize handles a page count that needs all 32 bits unsigned', () => {
  // 2^31 pages of 512 bytes: the shift-based decode must not go negative.
  const size = sqliteDbSize(poolFile({ pageSize: 512, pageCount: 2 ** 31 }).subarray(SAH_HEADER_OFFSET_DATA));
  assert.equal(size, 512 * 2 ** 31);
});

test('sqliteDbSize returns 0 -- "do not know" -- rather than guessing', () => {
  assert.equal(sqliteDbSize(new Uint8Array(16)), 0, 'too short');
  assert.equal(sqliteDbSize(poolFile({ magic: 'not a database!\0' }).subarray(SAH_HEADER_OFFSET_DATA)), 0, 'not SQLite');
  assert.equal(sqliteDbSize(poolFile({ pageCount: 0 }).subarray(SAH_HEADER_OFFSET_DATA)), 0, 'no pages');
});
