// Review (S1): a zone-less date-time in a query -- '2025-06-06T00:00:00',
// what <input type="datetime-local"> produces -- must be read as UTC, not in
// the machine's own zone: stored row and collection times are UTC, and a
// catalog must not give a different answer to a reader in Los Angeles than
// to one in London.
//
// Node honours `process.env.TZ` for every `Date`/`Date.parse` the process
// makes, but only from the moment it is set -- so this is set at the very
// top of the file, before any import (`node --test` runs each test file in
// its own process, so this cannot leak into any other file).
process.env.TZ = 'America/Los_Angeles';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import MiniSearch from 'minisearch';
import { ImagerySearch } from '../src/imagery-search.js';
import { CatalogIndex } from '../src/catalog-index.js';
import { setMinisearchModules } from '../src/minisearch-loader.js';
import { itemsHost, naipProfile, naipItems, NAIP_URL } from './helpers/fake-items.js';
import { buildIndex, INDEX_URL } from './helpers/fake-index.js';

setMinisearchModules({ MiniSearch });

test('TZ is really honoured and really not UTC, or the rest of this file proves nothing', () => {
  assert.equal(process.env.TZ, 'America/Los_Angeles');
  assert.equal(new Date('2025-06-06T00:00:00').getTime(), Date.UTC(2025, 5, 6, 7, 0, 0), 'PDT is UTC-7 in June');
});

test('ImagerySearch.search: a zone-less time.start/time.end is read as UTC, not the reader\'s zone', async () => {
  // NAIP's scenes are instants on days 1, 6, 11, … of June 2025, each exactly
  // at UTC midnight. A 2-minute window either side of day 6's instant finds
  // it only if the zone-less bounds are read as UTC: misread as America/Los_Angeles
  // (UTC-7 in June), both bounds shift 7 hours later and miss it entirely.
  const host = itemsHost({ [NAIP_URL]: naipItems() });
  const search = new ImagerySearch(naipProfile(), { fetch: host.fetch });
  const { scenes } = await search.search({ time: { start: '2025-06-05T23:59:00', end: '2025-06-06T00:01:00' } });
  assert.deepEqual(scenes.map((s) => s.id), ['naip-1']);
});

test('CatalogIndex.search: a zone-less time.start/time.end is read as UTC, not the reader\'s zone', async () => {
  // The fixture's "census" collection spans 2019-01-01T00:00:00Z ..
  // 2019-12-31T00:00:00Z. A window ending just after that UTC instant finds
  // it only when read as UTC; misread as America/Los_Angeles, both bounds
  // shift 7 hours later and the window no longer reaches census's end.
  const host = itemsHost({ [INDEX_URL]: buildIndex() });
  const index = new CatalogIndex(INDEX_URL, { fetch: host.fetch });
  await index.load();
  const r = await index.search({ time: { start: '2019-12-30T23:59:00', end: '2019-12-31T00:01:00' }, limit: 100 });
  const ids = r.results.map((e) => e.id);
  assert.ok(ids.includes('census'), ids.join(','));
});
