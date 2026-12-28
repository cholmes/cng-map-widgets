// Planning from a published index (design doc §16 step 6): the coverage
// check against the real projection, the two new warnings, and
// `est.metadataSource`.
//
// The first test is the one that matters most: the format's hard rule 4,
// "an index never changes an answer, only its cost". Everything an
// `Estimate` says, and every row a query returns in the order it returns
// them, has to be identical between the two paths.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { buildArea } from '@cngeo/spec';
import { estimate } from '../src/estimate.js';
import { queryRows } from '../src/query.js';
import { createPlanCache } from '../src/plan-cache.js';
import { buildScenes } from './helpers/scenes-fixture.js';
import { indexDocFor } from './helpers/pqidx-fixture.js';
import { rangeFetch } from './helpers/fake-parquet-host.js';

const COLUMNS = ['id', 'n', 'big', 'datetime', 'xmin', 'ymin', 'xmax', 'ymax', 'geometry'];
const PART = (year) => `https://example.invalid/year=${year}/data.parquet`;
const IDX = (year) => `https://index.invalid/year=${year}.pqidx.json`;
const areaOf = (w, e) =>
  buildArea({ name: 'test', geometry: { type: 'Polygon', coordinates: [[[w, -1], [e, -1], [e, 2], [w, 2], [w, -1]]] }, source: 'draw', features: [] });

/**
 * Two parts, each with a published index. `columns`/`stats` shape what the
 * indexes cover; `indexStatus` makes one 404.
 */
async function host({ columns, stats, indexStatus = 200, years = [2024, 2025] } = {}) {
  const files = new Map(years.map((year, i) => [PART(year), buildScenes({ groups: i === 0 ? 4 : 2 })]));
  const docs = new Map();
  for (const year of years) {
    docs.set(IDX(year), await indexDocFor(files.get(PART(year)), { href: PART(year), ...(columns ? { columns } : {}), ...(stats ? { stats } : {}) }));
  }
  const servers = new Map([...files].map(([url, bytes]) => [url, rangeFetch(bytes)]));
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    log.push(u);
    if (docs.has(u)) return new Response(indexStatus === 200 ? JSON.stringify(docs.get(u)) : null, { status: indexStatus });
    const server = servers.get(u);
    if (!server) return new Response(null, { status: 404 });
    return server(url, init);
  };
  return {
    fetch,
    log,
    docs,
    indexRequests: () => log.filter((u) => u.startsWith('https://index.invalid/')).length,
    parquetRequests: () => log.filter((u) => u.includes('example.invalid')).length,
    reset: () => log.splice(0),
    /** @param {{ indexed?: boolean }} [opts] */
    dataset: ({ indexed = true } = {}) => ({
      spec: 'cng-dataset/1.0',
      id: 'indexed-years',
      source: {
        kind: 'parquet-set',
        parts: years.map((year) => ({ url: PART(year), ...(indexed ? { indexUrl: IDX(year) } : {}) })),
      },
      table: {
        geometryColumn: 'geometry',
        geometryEncoding: 'WKB',
        crs: 'OGC:CRS84',
        bbox: { kind: 'columns', xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' },
        timeColumn: 'datetime',
        columns: COLUMNS.map((name) => ({ name, type: 'unknown' })),
      },
      attribution: [{ text: 'Test scenes', license: 'CC0-1.0', shareAlike: false }],
    }),
  };
}

const FILTER = {
  spec: 'cng-filter/1.0',
  spatial: { mode: 'intersects' },
  time: { start: '2025-06-01T00:00:00Z', end: '2025-06-20T00:00:00Z', closed: '[)' },
  columns: { include: ['id', 'n', 'datetime'], includeBbox: true },
};

test('hard rule 4: the estimate and the rows are IDENTICAL either way; only the requests differ', async () => {
  const area = areaOf(-5, 25);
  const indexed = await host();
  const plain = await host();

  const viaIndex = await estimate(indexed.dataset(), area, FILTER, { fetch: indexed.fetch });
  const viaFooter = await estimate(plain.dataset({ indexed: false }), area, FILTER, { fetch: plain.fetch });

  assert.deepEqual(viaIndex.prune, viaFooter.prune, 'every pruning stage, with its basis');
  assert.deepEqual(viaIndex.rows, viaFooter.rows);
  assert.deepEqual(viaIndex.readBytes, viaFooter.readBytes);
  assert.equal(viaIndex.readBytes.exact, true, 'the index carries `uncompressed`, so readBytes stays exact');
  assert.deepEqual(viaIndex.rowGroups, viaFooter.rowGroups);
  assert.deepEqual(viaIndex.files, viaFooter.files);
  assert.deepEqual(viaIndex.columns, viaFooter.columns);
  assert.deepEqual(viaIndex.warnings, viaFooter.warnings, 'and not one extra warning when the index simply worked');
  assert.equal(viaIndex.requests, viaFooter.requests, 'request DEPTH is unchanged: one metadata request per part either way');

  assert.equal(viaIndex.metadataSource, 'index');
  assert.equal(viaFooter.metadataSource, 'footer');
  assert.equal(indexed.parquetRequests(), 0, 'the index path touched neither parquet file');
  assert.ok(plain.parquetRequests() > 0);

  // And the rows themselves, in the order they are delivered.
  const rowsVia = async (h, dataset) => (await queryRows(dataset, area, { ...FILTER, limit: 100 }, { fetch: h.fetch })).rows;
  assert.deepEqual(await rowsVia(indexed, indexed.dataset()), await rowsVia(plain, plain.dataset({ indexed: false })));
});

test('no index declared: not one new request, and no new warning', async () => {
  const h = await host();
  const area = areaOf(-5, 25);
  const est = await estimate(h.dataset({ indexed: false }), area, FILTER, { fetch: h.fetch });
  assert.equal(h.indexRequests(), 0, 'nothing speculative, ever');
  assert.deepEqual(est.warnings.filter((w) => w.code.startsWith('index-')), []);
  assert.equal(est.metadataSource, 'footer');
});

test('index-partial: a projection the index does not cover reads the footer and names the columns', async () => {
  // A search sidecar: no geometry, no covering columns.
  const h = await host({ columns: ['id', 'n', 'datetime'] });
  const area = areaOf(-5, 25);
  const est = await estimate(h.dataset(), area, FILTER, { fetch: h.fetch });

  const warning = est.warnings.find((w) => w.code === 'index-partial');
  assert.ok(warning, 'the estimate says the index could not be used');
  assert.equal(warning.indexUrl, IDX(2024));
  assert.deepEqual(warning.missing.sort(), ['geometry', 'xmax', 'xmin', 'ymax', 'ymin']);
  assert.equal(typeof warning.message, 'string');
  assert.equal(est.metadataSource, 'footer');
  assert.ok(h.parquetRequests() > 0, 'the footer was read instead');
});

test('index-unusable: an index that 404s reads the footer and says why', async () => {
  const h = await host({ indexStatus: 404 });
  const area = areaOf(-5, 25);
  const est = await estimate(h.dataset(), area, FILTER, { fetch: h.fetch });
  const warning = est.warnings.find((w) => w.code === 'index-unusable');
  assert.ok(warning);
  assert.equal(warning.reason, 'fetch-failed');
  assert.equal(warning.indexUrl, IDX(2024));
  assert.equal(est.metadataSource, 'footer');
});

// Reviewer finding 14: the dedupe key is `code + indexUrl`, so it collapses
// a REPEATED note from the SAME index URL, never two DIFFERENT parts' own
// (different) indexes into one warning. Both years' indexes 404 here, each
// with its own URL -- the estimate must say so twice, not summarize it as one.
test('index-unusable is reported ONCE PER INDEX, not collapsed across a plan\'s several parts', async () => {
  const h = await host({ indexStatus: 404 });
  const est = await estimate(h.dataset(), null, FILTER, { fetch: h.fetch });
  const unusable = est.warnings.filter((w) => w.code === 'index-unusable');
  assert.deepEqual(unusable.map((w) => w.indexUrl).sort(), [IDX(2024), IDX(2025)].sort(), 'one warning per part\'s own index URL');
});

test("metadataSource is 'mixed' when some parts have an index and some do not", async () => {
  const h = await host();
  const dataset = h.dataset();
  dataset.source.parts[1] = { url: PART(2025) }; // no index for the second
  const est = await estimate(dataset, null, { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } }, { fetch: h.fetch });
  assert.equal(est.files.selected, 2);
  assert.equal(est.metadataSource, 'mixed');
});

test('D3: a where/time filter on a column the index carries no statistics for uses the index and prunes LESS -- it does not read the footer', async () => {
  // Statistics for `n` only: `datetime` has none, so the time filter cannot
  // prune a single row group from this index.
  const h = await host({ stats: ['n'] });
  const est = await estimate(h.dataset(), null, { ...FILTER, where: [{ col: 'n', op: '>=', value: 100 }] }, { fetch: h.fetch });

  assert.equal(est.metadataSource, 'index', 'the publisher chose not to carry that statistic; that is not a reason to read 7.9 MB');
  assert.equal(h.parquetRequests(), 0);
  const timeStage = est.prune.find((s) => s.stage === 'row-group-stats');
  assert.equal(timeStage.before, timeStage.after, 'the time filter pruned nothing: there were no statistics to prune by');
  const whereStage = est.prune.find((s) => s.stage === 'row-group-where');
  assert.ok(whereStage.after < whereStage.before, 'the statistic the publisher DID carry still prunes');
});

test('a cached index plan is shared by estimate() and the query that follows it', async () => {
  const h = await host();
  const cache = createPlanCache();
  const area = areaOf(-5, 25);
  await estimate(h.dataset(), area, FILTER, { fetch: h.fetch, cache });
  assert.equal(h.indexRequests(), 2);
  h.reset();
  const result = await queryRows(h.dataset(), area, { ...FILTER, limit: 100 }, { fetch: h.fetch, cache });
  assert.ok(result.rows.length > 0);
  assert.equal(h.indexRequests(), 0, 'the plan was already in the cache');
  assert.ok(
    h.log.every((u) => u.includes('example.invalid')),
    'and everything the query did ask for was a row read',
  );
});
