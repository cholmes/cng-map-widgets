// Reviewer finding 2a: a `data`-role, plainly-parquet asset that
// `partsFromStacItem` passes over (because another asset of the same item
// already qualified as the slice -- FIRMS' `aggregate-r5`/`aggregate-r8`
// beside `data`) must not be silently dropped. It travels the same note
// channel a published index's `index-unusable`/`index-partial` notes do
// (partitions.js -> estimate.js's `planRequest` -> `finalizeEstimate`) and
// comes out the other end as a flat `data-asset-skipped` warning on the
// `Estimate` itself -- end to end, through a real `estimate()` call, not
// just the part-listing unit this is adjacent to in stac-items-data-assets.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { estimate } from '../src/estimate.js';
import { buildScenes } from './helpers/scenes-fixture.js';
import { rangeFetch } from './helpers/fake-parquet-host.js';

const COLLECTION_URL = 'https://example.invalid/detections/collection.json';
const ITEM_URL = 'https://example.invalid/detections/year=2000/2000.json';
const DATA_URL = 'https://example.invalid/detections/year=2000/detections.parquet';

function host(bytes) {
  const serveData = rangeFetch(bytes);
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    log.push(u);
    if (u === COLLECTION_URL) {
      return new Response(JSON.stringify({ links: [{ rel: 'item', href: './year=2000/2000.json' }] }), { status: 200 });
    }
    if (u === ITEM_URL) {
      return new Response(
        JSON.stringify({
          bbox: [-10, -10, 10, 10],
          properties: { start_datetime: '2000-11-01T00:00:00Z', end_datetime: '2000-12-31T23:59:59Z' },
          assets: {
            data: { href: './detections.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] },
            'aggregate-r5': { href: './detections-r5.parquet', type: 'application/vnd.apache.parquet', roles: ['data', 'aggregate'] },
            'aggregate-r8': { href: './detections-r8.parquet', type: 'application/vnd.apache.parquet', roles: ['data', 'aggregate'] },
            pmtiles: { href: './detections.pmtiles', type: 'application/vnd.pmtiles', roles: ['visual', 'tiles'] },
          },
        }),
        { status: 200 },
      );
    }
    if (u === DATA_URL) return serveData(url, init);
    return new Response(null, { status: 404 });
  };
  return { fetch, log };
}

const dataset = () => ({
  spec: 'cng-dataset/1.0',
  id: 'detections',
  source: {
    kind: 'hive',
    glob: 'https://example.invalid/detections/year=*/*.parquet',
    keys: [{ name: 'year', type: 'int32' }],
    enumeration: { kind: 'stac-items', collectionUrl: COLLECTION_URL },
  },
  attribution: [{ text: 'Test detections', license: 'CC0-1.0', shareAlike: false }],
});

const FILTER = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

test('a data-role asset passed over for another of the same item raises data-asset-skipped on the estimate', async () => {
  const h = host(buildScenes());
  const est = await estimate(dataset(), null, FILTER, { fetch: h.fetch });

  const warning = est.warnings.find((w) => w.code === 'data-asset-skipped');
  assert.ok(warning, 'the estimate discloses what was passed over');
  assert.deepEqual(warning.assets.sort(), ['aggregate-r5', 'aggregate-r8']);
  assert.equal(warning.url, ITEM_URL);
  assert.equal(typeof warning.message, 'string');
  // Never one of the real data rows: this is a different table, not a part.
  assert.ok(!h.log.includes('https://example.invalid/detections/year=2000/detections-r5.parquet'));
  assert.ok(!h.log.includes('https://example.invalid/detections/year=2000/detections-r8.parquet'));
});

test('one part, no skipped assets: no data-asset-skipped warning at all', async () => {
  const bytes = buildScenes();
  const serveData = rangeFetch(bytes);
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === COLLECTION_URL) return new Response(JSON.stringify({ links: [{ rel: 'item', href: './year=2000/2000.json' }] }), { status: 200 });
    if (u === ITEM_URL) {
      return new Response(
        JSON.stringify({
          bbox: [-10, -10, 10, 10],
          properties: { start_datetime: '2000-11-01T00:00:00Z', end_datetime: '2000-12-31T23:59:59Z' },
          assets: { data: { href: './detections.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] } },
        }),
        { status: 200 },
      );
    }
    if (u === DATA_URL) return serveData(url, init);
    return new Response(null, { status: 404 });
  };
  const est = await estimate(dataset(), null, FILTER, { fetch });
  assert.equal(est.warnings.find((w) => w.code === 'data-asset-skipped'), undefined);
});
