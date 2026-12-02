// Reviewer finding 5: `loadIndexPlan` (parquet-io.js) never compared the
// index's own declared `file.href` against the part it was actually
// fetched for. An index published for one file, pointed at (by mistake, or
// by a stale `indexNaming`/`indexes` map entry) a DIFFERENT file's part
// URL, was used anyway -- the offsets it carries are simply wrong for that
// file, and nothing caught it before a row was read.
//
// Fixed: when `file.href` is an ABSOLUTE URL and differs from the part
// being opened, the index is refused before any row read, the same
// `index-unusable` note (`reason: 'invalid'`) any other malformed index
// gets, and the footer is read instead. A RELATIVE href is left unchecked
// (§6.2: it is relative to the index DOCUMENT's own URL, not the part's,
// and resolving it correctly needs more context than this one comparison
// -- out of scope for this fix).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { openParquetFile } from '../src/parquet-io.js';
import { buildScenes, scenesHost, SCENES_URL } from './helpers/scenes-fixture.js';
import { indexDocFor } from './helpers/pqidx-fixture.js';

const OTHER_URL = 'https://example.invalid/not-scenes.parquet';
const INDEX_URL = 'https://index.invalid/mismatch.pqidx.json';

/** `scenesHost` plus an index document served at `INDEX_URL` with an arbitrary `file.href`. */
function hostWithIndex(bytes, indexDoc) {
  const parquet = scenesHost(bytes);
  const fetch = async (url, init = {}) => {
    if (String(url) === INDEX_URL) return new Response(JSON.stringify(indexDoc), { status: 200 });
    return parquet.fetch(url, init);
  };
  return { fetch, parquet };
}

test('an absolute file.href that disagrees with the part URL is refused, before any row read', async () => {
  const bytes = buildScenes();
  // Built FOR `OTHER_URL`, but handed to openParquetFile for SCENES_URL.
  const doc = await indexDocFor(bytes, { href: OTHER_URL });
  const host = hostWithIndex(bytes, doc);

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL, indexColumns: ['id', 'n'] });
  assert.equal(handle.fromIndex, false, 'the mismatched index was not used');
  assert.ok(handle.indexNote, 'a note was raised');
  assert.equal(handle.indexNote.code, 'index-unusable');
  assert.equal(handle.indexNote.reason, 'invalid');
  assert.equal(handle.indexNote.indexUrl, INDEX_URL);
  assert.equal(handle.rowGroups.length, 4, 'the real footer was read instead, and plans correctly');
});

test('a matching absolute file.href is used exactly as before', async () => {
  const bytes = buildScenes();
  const doc = await indexDocFor(bytes, { href: SCENES_URL });
  const host = hostWithIndex(bytes, doc);

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL, indexColumns: ['id', 'n'] });
  assert.equal(handle.fromIndex, true);
  assert.equal(handle.indexNote, null);
});

test('a RELATIVE file.href is left unchecked (out of scope for this comparison)', async () => {
  const bytes = buildScenes();
  const doc = await indexDocFor(bytes, { href: 'scenes.parquet' }); // relative, no scheme
  const host = hostWithIndex(bytes, doc);

  const handle = await openParquetFile(SCENES_URL, host.fetch, { index: INDEX_URL, indexColumns: ['id', 'n'] });
  assert.equal(handle.fromIndex, true, 'a relative href is not compared, so the index is still used');
  assert.equal(handle.indexNote, null);
});
