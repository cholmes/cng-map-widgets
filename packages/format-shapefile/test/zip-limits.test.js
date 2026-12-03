// The ZIP32 limits, and what happens AT them.
//
// src/zip.js writes no ZIP64 records: every size and offset it emits is a
// 32-bit little-endian field. It checked each ENTRY against 0xffffffff and
// nothing else -- but a STORED archive's central directory also stores
// each entry's local-header OFFSET, and the end-of-central-directory
// record stores the directory's start and size, in the same 32 bits. Two
// entries of 2.3 GiB each are individually legal and put both of those
// past 0xffffffff, where `DataView.setUint32` wraps silently rather than
// throwing.
//
// Measured before the fix, with two 2.3 GiB entries: the archive streamed
// all 4.60 GiB, and the EOCD reported cdStart=644,245,178 where the truth
// was 4,939,212,432 -- 4.60 GiB of download that no unzipper can open,
// with no error raised. Reachable through `acceptCeiling()`, which is a
// documented override of the 2 GiB declared `maxOutputBytes`.
//
// These tests never materialise those bytes: the refusal is computed from
// the DECLARED sizes, before the first local header is yielded, so a
// `read()` that would throw if called proves the refusal came first.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeZipStored, zipStoredStream, ZIP32_MAX } from '../src/zip.js';
import { isCngError } from '@cngeo/spec';

const GiB = 1024 ** 3;

/** An entry whose `read()` must never be called. */
function declared(name, size) {
  return {
    name,
    size,
    crc: 0,
    read() {
      throw new Error(`read() was called for "${name}" -- the refusal did not come first`);
    },
  };
}

async function drain(entries) {
  const out = [];
  for await (const chunk of zipStoredStream(entries)) out.push(chunk);
  return out;
}

test('ZIP32_MAX is the 32-bit field limit every size and offset shares', () => {
  assert.equal(ZIP32_MAX, 0xffffffff);
});

test('a single entry past 4 GiB is refused, with a code', async () => {
  await assert.rejects(
    () => drain([declared('features.shp', ZIP32_MAX + 1)]),
    (err) => {
      assert.ok(isCngError(err), 'a coded CngError, not a bare Error');
      assert.equal(err.code, 'FORMAT_CAPABILITY');
      assert.match(err.message, /features\.shp/);
      return true;
    },
  );
});

test("two legal entries whose COMBINED size overflows a 32-bit offset are refused, not silently mis-written", async () => {
  // Each 2.3 GiB entry passes the per-entry check; together they put the
  // second local header at 2,469,606,237 (fine) and the central directory
  // at 4,939,212,432 (not fine).
  const size = Math.floor(2.3 * GiB);
  await assert.rejects(
    () => drain([declared('features.shp', size), declared('features.dbf', size)]),
    (err) => {
      assert.ok(isCngError(err));
      assert.equal(err.code, 'FORMAT_CAPABILITY');
      assert.match(err.message, /4 GiB|ZIP64|32-bit/);
      // The context names the real total so a UI can say how far over it is.
      assert.ok(err.context.totalBytes > ZIP32_MAX, `totalBytes ${err.context.totalBytes}`);
      return true;
    },
  );
});

test('the refusal happens before any byte is yielded', async () => {
  const size = Math.floor(2.3 * GiB);
  const gen = zipStoredStream([declared('a.shp', size), declared('b.dbf', size)]);
  await assert.rejects(() => gen.next(), /FORMAT_CAPABILITY|ZIP64|4 GiB|32-bit/);
});

test('an archive that fits is not refused, and still streams', async () => {
  const body = new Uint8Array(1000).fill(9);
  const chunks = await drain([
    { name: 'a.bin', size: body.length, crc: 0x9f9f9f9f, read: () => [body] },
    { name: 'b.bin', size: body.length, crc: 0x9f9f9f9f, read: () => [body] },
  ]);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  // 2 x (30 + 5 + 1000) local + 2 x (46 + 5) central + 22 EOCD
  assert.equal(total, 2 * (30 + 5 + 1000) + 2 * (46 + 5) + 22);
});

test('writeZipStored refuses the same layout rather than returning a wrapped archive', () => {
  // The whole-buffer form cannot reach a 4 GiB total in a test (the bytes
  // have to exist), so this checks the one case it can: a declared entry
  // over the per-entry limit, with the same coded error.
  assert.throws(
    () => writeZipStored([{ name: 'x.bin', data: { length: ZIP32_MAX + 1 } }]),
    (err) => isCngError(err) && err.code === 'FORMAT_CAPABILITY',
  );
});
