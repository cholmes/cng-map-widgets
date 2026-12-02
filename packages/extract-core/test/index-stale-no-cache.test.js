// Reviewer finding 4: a stale published index, with NO plan cache.
//
// `queryRows`'s one re-plan (query.js) exists to recover from a kept
// footer or a kept index plan that no longer describes the file -- but
// without a `cache`, the retry's `engine.plan()` call rebuilds the plan
// from scratch, which means re-fetching the SAME index document and
// re-deriving the SAME (now wrong) byte offsets. The first read failed at
// those offsets; the retry fails at the identical offsets, for the
// identical reason. `createPlanCache`'s `distrustIndex`/`indexTrusted`
// mechanism is what makes the retry skip the index on a SECOND attempt
// when a cache exists (it is set the moment the first read trips
// `sizeCheckedFetch`'s staleness check) -- but that state lives on the
// cache, so there is nothing to carry the "don't use that index again"
// signal across two independent, cache-less `queryRows()` calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { queryRows } from '../src/query.js';
import { buildScenes, scenesDataset, SCENES_URL } from './helpers/scenes-fixture.js';
import { indexDocFor, indexedHost } from './helpers/pqidx-fixture.js';

const ALL = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

test('a stale index with no plan cache still recovers: the retry falls back to the footer', async () => {
  const original = buildScenes({ groups: 4 });
  const doc = await indexDocFor(original, { href: SCENES_URL });
  const host = indexedHost(original, doc);

  const dataset = scenesDataset();
  dataset.source.indexUrl = 'https://index.invalid/scenes.pqidx.json';

  // First call: the index is fresh, reads succeed through it.
  const first = await queryRows(dataset, null, ALL, { fetch: host.fetch });
  assert.equal(first.rows.length, 12);
  assert.equal(first.plan.metadataSource, 'index');

  // The file is rewritten -- same URL, a different (shorter) file -- but
  // the PUBLISHED INDEX still describes the old one: exactly a publisher
  // who regenerated the parquet without regenerating its sidecar yet.
  host.parquet.replace(buildScenes({ groups: 2, tag: 'new-' }));

  // No cache anywhere in this call: the one place `index-stale` state
  // could have been remembered across calls does not exist.
  const second = await queryRows(dataset, null, ALL, { fetch: host.fetch });
  assert.equal(second.rows.length, 6, 're-planned once, by itself, off the real (new) file');
  assert.ok(second.rows.every((r) => r.id.startsWith('new-')));
  assert.equal(second.plan.metadataSource, 'footer', 'the retry fell back to the footer, not the same stale index plan');
});
