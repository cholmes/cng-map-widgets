// Reviewer finding 3: an index generated with `--no-uncompressed` (no
// `total_uncompressed_size` for any chunk) must make `est.outputBytes`
// degrade to the SAME "unknown geometry size" model a format falls back to
// when it has no footer-derived figure at all -- not silently model the
// geometry as zero bytes. `est.readBytes` is unaffected either way: it is
// summed `total_compressed_size`, which every index still carries.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { estimate } from '../src/index.js';
import { estimateGeoJsonBytes } from '../src/formats/geojson.js';
import { buildScenes, scenesDataset, SCENES_URL } from './helpers/scenes-fixture.js';
import { indexDocFor, indexedHost, INDEX_URL } from './helpers/pqidx-fixture.js';

const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };
const OUTPUT = { spec: 'cng-output/1.0', format: 'geojson' };

test('an index built without uncompressed sizes gives the "unknown" output-bytes model, not a zero-geometry one', async () => {
  const bytes = buildScenes();
  const doc = await indexDocFor(bytes, { uncompressed: false, href: SCENES_URL });
  const host = indexedHost(bytes, doc);
  const dataset = scenesDataset();
  dataset.source.indexUrl = INDEX_URL;

  const est = await estimate(dataset, null, FILTER, { fetch: host.fetch, output: OUTPUT });
  assert.equal(est.metadataSource, 'index');
  assert.equal(est.readBytes.exact, true, 'readBytes is the column-chunk byte sum, which every index still carries -- unaffected');

  // The schema the plan actually wrote -- `est.columns`, the OUTPUT
  // projection, not the dataset's full declared column list (which also
  // carries the bbox-covering columns, excluded from output by default).
  const schema = est.columns.map((name) => dataset.table.columns.find((c) => c.name === name) ?? { name, type: 'unknown' });
  const expected = estimateGeoJsonBytes(schema, est.rows, { avgGeometryBytes: null, geometryColumn: 'geometry' }); // the "unknown" fallback
  assert.deepEqual(est.outputBytes, expected, 'modelled exactly like a dataset with no footer-derived geometry size at all, not like a zero-byte one');

  // The wrong-before fix would have modelled it using avgGeometryBytes: 0,
  // which is strictly smaller than the honest fallback -- confirm the two
  // really do differ, so this assertion is not accidentally vacuous.
  const wrong = estimateGeoJsonBytes(schema, est.rows, { avgGeometryBytes: 0, geometryColumn: 'geometry' });
  assert.ok(wrong.estimate < expected.estimate, 'sanity: the bug\'s answer really was smaller');
});

test('with uncompressed sizes present (the default), outputBytes uses the real per-row geometry figure', async () => {
  const bytes = buildScenes();
  const doc = await indexDocFor(bytes, { href: SCENES_URL }); // uncompressed: true, default
  const host = indexedHost(bytes, doc);
  const dataset = scenesDataset();
  dataset.source.indexUrl = INDEX_URL;

  const est = await estimate(dataset, null, FILTER, { fetch: host.fetch, output: OUTPUT });
  const schema = est.columns.map((name) => dataset.table.columns.find((c) => c.name === name) ?? { name, type: 'unknown' });
  const unknown = estimateGeoJsonBytes(schema, est.rows, { avgGeometryBytes: null, geometryColumn: 'geometry' });
  assert.notDeepEqual(est.outputBytes, unknown, 'a real figure was available and used -- not the fallback');
});
