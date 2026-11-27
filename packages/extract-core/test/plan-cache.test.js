// The plan cache: what planning a search LEARNS (which files a dataset is made
// of; each file's footer) kept for the next search.
//
// E14 measured why it matters: every estimate() or plan() started from
// nothing, so on Sentinel-2 each search re-fetched 13 listing documents and a
// 7.9 MB footer before reading a single row.
//
// Everything below runs the production planner against real parquet bytes;
// only the network is faked, so requests can be counted.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { createPlanCache } from '../src/plan-cache.js';
import { planRequest, warmParts } from '../src/estimate.js';
import { describeDataset } from '../src/query.js';
import { openParquetFile, readRows } from '../src/parquet-io.js';
import { buildParquet, rangeFetch } from './helpers/fake-parquet-host.js';
import { buildScenes } from './helpers/scenes-fixture.js';
import { indexDocFor } from './helpers/pqidx-fixture.js';

const LISTING = 'https://example.invalid/values.json';
const PART = (year) => `https://example.invalid/year=${year}/data.parquet`;

/** A two-part hive dataset behind one listing document, with every request logged. */
function host({ delayMs = 0 } = {}) {
  const files = new Map([[PART(2024), buildParquet({ groups: 3, rowsPerGroup: 4 })], [PART(2025), buildParquet({ groups: 2, rowsPerGroup: 4 })]]);
  const servers = new Map([...files].map(([url, bytes]) => [url, rangeFetch(bytes)]));
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    const entry = { url: u, method: init.method ?? 'GET', range: init.headers?.get?.('Range') ?? null };
    log.push(entry);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (u === LISTING) return new Response(JSON.stringify([[2024], [2025]]), { status: 200 });
    const server = servers.get(u);
    if (!server) return new Response(null, { status: 404 });
    return server(url, init);
  };
  return {
    fetch,
    log,
    files,
    /** Replace a file's bytes, as a publisher rewriting a "live" part would. */
    replace(url, bytes) {
      files.set(url, bytes);
      servers.set(url, rangeFetch(bytes));
    },
    count: (pred) => log.filter(pred).length,
    listings: () => log.filter((e) => e.url === LISTING).length,
    footerReads: () => log.filter((e) => e.url !== LISTING).length,
    reset: () => log.splice(0),
  };
}

const dataset = {
  spec: 'cng-dataset/1.0',
  id: 'two-years',
  source: {
    kind: 'hive',
    glob: 'https://example.invalid/year=*/data.parquet',
    keys: [{ name: 'year', type: 'int32' }],
    enumeration: { kind: 'values', url: LISTING },
  },
};
const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

test('a second plan with the same cache makes no listing and no footer requests', async () => {
  const h = host();
  const cache = createPlanCache();
  const first = await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.equal(h.listings(), 1);
  assert.ok(h.footerReads() > 0);
  h.reset();
  const second = await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.deepEqual(h.log, [], 'nothing went over the wire');
  assert.equal(second.selectedRowGroupsTotal, first.selectedRowGroupsTotal);
  assert.deepEqual(second.perPart.map((p) => p.part.url), [PART(2024), PART(2025)]);
  assert.deepEqual(cache.stats(), { partListings: 1, footers: 2, hits: 3, misses: 3 });
});

test('without a cache, a second plan repeats every request (unchanged behaviour)', async () => {
  const h = host();
  await planRequest(dataset, null, filter, { fetch: h.fetch });
  const once = h.log.length;
  await planRequest(dataset, null, filter, { fetch: h.fetch });
  assert.equal(h.log.length, once * 2);
  assert.equal(h.listings(), 2);
});

test('the planned request count reflects what a cache saved', async () => {
  const h = host();
  const cache = createPlanCache();
  const first = await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  const second = await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  // 1 listing + 2 footers were paid the first time and not the second.
  assert.equal(first.requests - second.requests, 3);
});

test('two concurrent plans share one listing and one footer read per file', async () => {
  const h = host({ delayMs: 5 });
  const cache = createPlanCache();
  await Promise.all([planRequest(dataset, null, filter, { fetch: h.fetch, cache }), planRequest(dataset, null, filter, { fetch: h.fetch, cache })]);
  const solo = host();
  await planRequest(dataset, null, filter, { fetch: solo.fetch });
  assert.equal(h.log.length, solo.log.length, 'as many requests as ONE uncached plan');
});

test('an entry older than maxAgeMs is not used', async () => {
  const h = host();
  let clock = 1_000;
  const cache = createPlanCache({ maxAgeMs: 60_000, now: () => clock });
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  clock += 59_000;
  h.reset();
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.deepEqual(h.log, [], 'still fresh');
  clock += 2_000;
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.equal(h.listings(), 1, 'stale: listed again');
  assert.ok(h.footerReads() > 0, 'stale: footers read again');
});

test('each cached open carries its own signal: aborting one does not abort another', async () => {
  const h = host();
  const cache = createPlanCache();
  await openParquetFile(PART(2024), h.fetch, { cache });
  const stop = new AbortController();
  const a = await openParquetFile(PART(2024), h.fetch, { cache, signal: stop.signal });
  const b = await openParquetFile(PART(2024), h.fetch, { cache });
  assert.notEqual(a.file, b.file, 'each open gets its own buffer');
  assert.equal(a.metadata, b.metadata, 'and the one cached footer');
  stop.abort();
  await assert.rejects(readRows(a, { rowStart: 0, rowEnd: 4, columns: ['id'] }), (e) => e.code === 'CANCELLED');
  const rows = await readRows(b, { rowStart: 0, rowEnd: 4, columns: ['id'] });
  assert.equal(rows.length, 4);
});

test('a caller that aborts while a shared footer read is in flight is cancelled; the read still completes for others', async () => {
  const h = host({ delayMs: 15 });
  const cache = createPlanCache();
  const stop = new AbortController();
  const impatient = openParquetFile(PART(2024), h.fetch, { cache, signal: stop.signal });
  const patient = openParquetFile(PART(2024), h.fetch, { cache });
  stop.abort();
  await assert.rejects(impatient, (e) => e.code === 'CANCELLED');
  const handle = await patient;
  assert.equal(handle.rowGroups.length, 3);
  // ...and it is cached: the next open is free.
  h.reset();
  await openParquetFile(PART(2024), h.fetch, { cache });
  assert.deepEqual(h.log, []);
});

test('a failed footer read is not cached', async () => {
  const h = host();
  const cache = createPlanCache();
  await assert.rejects(openParquetFile('https://example.invalid/missing.parquet', h.fetch, { cache }));
  h.reset();
  await assert.rejects(openParquetFile('https://example.invalid/missing.parquet', h.fetch, { cache }));
  assert.ok(h.log.length > 0, 'it tried again');
  assert.equal(cache.stats().footers, 0);
});

test('evict() and clear() make the next plan read again', async () => {
  const h = host();
  const cache = createPlanCache();
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  cache.evict(PART(2024));
  h.reset();
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.equal(h.listings(), 0);
  assert.ok(h.log.every((e) => e.url === PART(2024)), 'only the evicted file was read');
  assert.ok(h.log.length > 0);
  cache.clear();
  h.reset();
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.equal(h.listings(), 1);
});

// Phase 2 review, I7: a source that lists its own `parts` has no glob and no
// enumeration, so two such datasets had the same cache key -- and the second
// was planned against the first one's files.
test('two datasets that each list their own parts do not share a listing', async () => {
  const h = host();
  const cache = createPlanCache();
  const withParts = (year) => ({ spec: 'cng-dataset/1.0', id: `y${year}`, source: { kind: 'hive', parts: [{ url: PART(year) }] } });
  const a = await planRequest(withParts(2024), null, filter, { fetch: h.fetch, cache });
  const b = await planRequest(withParts(2025), null, filter, { fetch: h.fetch, cache });
  assert.deepEqual(a.perPart.map((p) => p.part.url), [PART(2024)]);
  assert.deepEqual(b.perPart.map((p) => p.part.url), [PART(2025)]);
});

// --- describeDataset: what a search widget asks before its first search -----------

test('describeDataset lists a partitioned dataset once and reads no footer', async () => {
  const h = host();
  const cache = createPlanCache();
  const described = await describeDataset(dataset, { fetch: h.fetch, cache });
  assert.equal(described.parts, 2);
  assert.equal(described.columns, null, 'no footer was read, so the real columns are not known');
  assert.equal(described.dataset.source.kind, 'hive');
  assert.equal(h.listings(), 1);
  assert.equal(h.footerReads(), 0);
  // The listing is now in the cache: a plan does not list again.
  await planRequest(dataset, null, filter, { fetch: h.fetch, cache });
  assert.equal(h.listings(), 1);
});

test('describeDataset reads the one footer of a single-file dataset and reports its real columns', async () => {
  const h = host();
  const cache = createPlanCache();
  const single = { spec: 'cng-dataset/1.0', id: 'one', source: { kind: 'parquet', url: PART(2024) } };
  const described = await describeDataset(single, { fetch: h.fetch, cache });
  assert.equal(described.parts, 1);
  assert.deepEqual(described.columns, [
    { name: 'id', struct: false },
    { name: 'n', struct: false },
    { name: 'cat', struct: false },
    { name: 'geometry', struct: false },
  ]);
  assert.equal(described.table.geometryColumn, 'geometry');
  // ...and that footer is the one a plan then uses.
  h.reset();
  await planRequest(single, null, filter, { fetch: h.fetch, cache });
  assert.deepEqual(h.log, []);
});

test('describeDataset with schema: false never reads a footer', async () => {
  const h = host();
  const single = { spec: 'cng-dataset/1.0', id: 'one', source: { kind: 'parquet', url: PART(2024) } };
  const described = await describeDataset(single, { fetch: h.fetch, cache: createPlanCache(), schema: false });
  assert.equal(described.columns, null);
  assert.deepEqual(h.log, []);
});

// --- imagery-first-load fix: resolveDataset followed by enumeration must
// not fetch the SAME collection document twice, even with no cache and no
// caller-supplied `collectionDocument` (recipe 7's cold search used to pay
// for the collection three times over: the page's own fetch, this one, and
// `enumeratePartitions`'s `stac-items` enumeration re-fetching the same URL
// to read its `links`). ---

test('describeDataset on an unresolved portolan-collection/stac-items source fetches the collection exactly once', async () => {
  const collectionUrl = 'https://example.invalid/collection.json';
  const itemUrl = (year) => `https://example.invalid/year=${year}/${year}.json`;
  const files = new Map([[PART(2024), buildParquet({ groups: 3, rowsPerGroup: 4 })], [PART(2025), buildParquet({ groups: 2, rowsPerGroup: 4 })]]);
  const servers = new Map([...files].map(([url, bytes]) => [url, rangeFetch(bytes)]));
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    log.push(u);
    if (u === collectionUrl) {
      return {
        ok: true,
        json: async () => ({
          id: 'two-years',
          'partition:scheme': 'hive',
          'partition:glob': './year=*/*.parquet',
          'partition:keys': [{ name: 'year', type: 'int32' }],
          assets: {},
          links: [{ rel: 'item', href: './year=2024/2024.json' }, { rel: 'item', href: './year=2025/2025.json' }],
        }),
      };
    }
    if (u === itemUrl(2024) || u === itemUrl(2025)) return { ok: true, json: async () => ({ assets: { data: { href: './data.parquet', roles: ['data'] } } }) };
    const server = servers.get(u);
    if (!server) return new Response(null, { status: 404 });
    return server(url, init);
  };
  const portolanDataset = { spec: 'cng-dataset/1.0', id: 'two-years', source: { kind: 'portolan-collection', url: collectionUrl } };

  const described = await describeDataset(portolanDataset, { fetch });
  assert.equal(log.filter((u) => u === collectionUrl).length, 1, 'fetched once, not once by resolveDataset and again by enumeration');
  assert.equal(described.parts, 2);
  assert.equal(described.dataset.source.kind, 'hive');

  // Same fix, through `planRequest` (what `estimate()`/`queryRows` use).
  log.splice(0);
  const plan = await planRequest(portolanDataset, null, filter, { fetch });
  assert.equal(log.filter((u) => u === collectionUrl).length, 1);
  assert.equal(plan.selectedParts.length, 2);
});

// --- warmParts: the footer of the window the first search will use ---------------
//
// `warm()` on a search panel already lists a partitioned dataset's parts
// ahead of time; it never reads a footer, because blindly opening every
// part's (Sentinel-2: 12) is worse than the thing it is meant to save. Once
// the panel knows its date window, though, a FOOTER can be prefetched too --
// for just the one or two parts that window selects -- so the first real
// search finds both the listing AND the footer already cached.

function warmHost() {
  const collectionUrl = 'https://example.invalid/warm/collection.json';
  const itemUrl = (year) => `https://example.invalid/warm/year=${year}/${year}.json`;
  // The item's `data` asset href (`./data.parquet`) resolves against the
  // ITEM's own URL (`enumerateStacItems`), i.e. into the same `year=YYYY/`
  // directory as the item document itself -- not the top-level `PART(year)`
  // other tests in this file use.
  const partUrl = (year) => `https://example.invalid/warm/year=${year}/data.parquet`;
  const files = new Map([[partUrl(2024), buildParquet({ groups: 3, rowsPerGroup: 4 })], [partUrl(2025), buildParquet({ groups: 2, rowsPerGroup: 4 })]]);
  const servers = new Map([...files].map(([url, bytes]) => [url, rangeFetch(bytes)]));
  const log = [];
  const itemJson = (year) => ({
    bbox: [-10, -10, 10, 10],
    properties: { start_datetime: `${year}-01-01T00:00:00Z`, end_datetime: `${year}-12-31T23:59:59Z` },
    assets: { data: { href: './data.parquet', roles: ['data'] } },
  });
  const fetch = async (url, init = {}) => {
    const u = String(url);
    log.push(u);
    if (u === collectionUrl) {
      return {
        ok: true,
        json: async () => ({
          id: 'warm-years',
          'partition:scheme': 'hive',
          'partition:glob': './year=*/*.parquet',
          'partition:keys': [{ name: 'year', type: 'int32' }],
          assets: {},
          links: [{ rel: 'item', href: './year=2024/2024.json' }, { rel: 'item', href: './year=2025/2025.json' }],
        }),
      };
    }
    if (u === itemUrl(2024)) return { ok: true, json: async () => itemJson(2024) };
    if (u === itemUrl(2025)) return { ok: true, json: async () => itemJson(2025) };
    const server = servers.get(u);
    if (!server) return new Response(null, { status: 404 });
    return server(url, init);
  };
  return {
    fetch,
    log,
    dataset: { spec: 'cng-dataset/1.0', id: 'warm-years', source: { kind: 'portolan-collection', url: collectionUrl } },
    collectionUrl,
    itemUrl,
    partUrl,
    reset: () => log.splice(0),
  };
}

test('warmParts: with a time window, opens only the footer(s) it selects -- not every part', async () => {
  const h = warmHost();
  const cache = createPlanCache();
  // As `ImagerySearch` does: `warm()`'s own `describeDataset` resolves the
  // dataset and lists its parts once, and everything after it (including
  // `warmParts` itself) is handed the RESOLVED descriptor, never the
  // original `portolan-collection` one.
  const described = await describeDataset(h.dataset, { fetch: h.fetch, cache });
  h.reset();

  const window2025 = { start: '2025-02-01T00:00:00Z', end: '2025-03-01T00:00:00Z' };
  const result = await warmParts(described.dataset, { time: window2025 }, { fetch: h.fetch, cache });
  assert.equal(result.parts, 2);
  assert.equal(result.warmed, 1, 'only the 2025 part overlaps the window');
  assert.equal(h.log.filter((u) => u === h.collectionUrl || u === h.itemUrl(2024) || u === h.itemUrl(2025)).length, 0, 'the listing was already cached from warm()');
  assert.ok(h.log.length > 0, 'some request opened a part footer');
  assert.ok(h.log.every((u) => u === h.partUrl(2025)), '2024 was never touched');

  // The real plan over the SAME window, with the same resolved dataset,
  // finds everything already cached.
  h.reset();
  const plan = await planRequest(described.dataset, null, { ...filter, time: window2025 }, { fetch: h.fetch, cache });
  assert.equal(plan.selectedParts.length, 1);
  assert.deepEqual(h.log, [], 'listing and the one footer were already cached; the real plan costs nothing further');
});

test('warmParts: with no window, it lists the parts but opens no footer at all', async () => {
  const h = warmHost();
  const cache = createPlanCache();
  const result = await warmParts(h.dataset, undefined, { fetch: h.fetch, cache });
  assert.equal(result.parts, 2);
  assert.equal(result.warmed, 0);
  assert.deepEqual(h.log.slice().sort(), [h.collectionUrl, h.itemUrl(2024), h.itemUrl(2025)].sort(), 'only the listing -- no part footer was opened "blindly"');
});

test('warmParts: a part whose footer fails to open is not fatal, and does not poison a later search', async () => {
  const h = warmHost();
  const cache = createPlanCache();
  const flaky = async (url, init) => {
    if (String(url) === h.partUrl(2025)) return new Response(null, { status: 500 });
    return h.fetch(url, init);
  };
  const window2025 = { start: '2025-02-01T00:00:00Z', end: '2025-03-01T00:00:00Z' };
  const result = await warmParts(h.dataset, { time: window2025 }, { fetch: flaky, cache });
  assert.equal(result.warmed, 1, 'the attempt still counts -- warmParts does not know or care that it failed');
  // A real search right after, with the real fetch, still works: the failed
  // footer load was not kept (plan-cache.js never keeps a rejected load).
  const plan = await planRequest(h.dataset, null, { ...filter, time: window2025 }, { fetch: h.fetch, cache });
  assert.equal(plan.selectedParts.length, 1);
  assert.equal(plan.perPart[0].handle.rowGroups.length, 2);
});

// --- a published index in the cache (design doc §9.3, §16 step 5) ----------------
//
// The cached value gains `coverage`: null for a real footer, the index's
// `coverage` block for a plan built from one. That is what lets a caller
// whose projection exceeds a kept index's coverage be upgraded to the
// footer -- synchronously, with no index fetch -- and leaves the FOOTER
// cached so the next such caller pays nothing.

/** Two parquet parts, each with its own published index served from another host. */
async function indexHost({ columns } = {}) {
  const files = new Map([
    [PART(2024), buildScenes({ groups: 3 })],
    [PART(2025), buildScenes({ groups: 2 })],
  ]);
  const indexUrl = (year) => `https://index.invalid/year=${year}.pqidx.json`;
  const docs = new Map();
  for (const [url, bytes] of files) {
    const year = /year=(\d+)/.exec(url)[1];
    docs.set(indexUrl(year), await indexDocFor(bytes, { href: url, ...(columns ? { columns } : {}) }));
  }
  const servers = new Map([...files].map(([url, bytes]) => [url, rangeFetch(bytes)]));
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    log.push(u);
    if (docs.has(u)) return new Response(JSON.stringify(docs.get(u)), { status: 200 });
    const server = servers.get(u);
    if (!server) return new Response(null, { status: 404 });
    return server(url, init);
  };
  return {
    fetch,
    log,
    indexUrl,
    parts: [
      { url: PART(2024), indexUrl: indexUrl(2024), interval: ['2024-01-01T00:00:00Z', '2024-12-31T00:00:00Z'] },
      { url: PART(2025), indexUrl: indexUrl(2025), interval: ['2025-01-01T00:00:00Z', '2025-12-31T00:00:00Z'] },
    ],
    indexRequests: () => log.filter((u) => u.startsWith('https://index.invalid/')).length,
    parquetRequests: () => log.filter((u) => u.includes('example.invalid')).length,
    reset: () => log.splice(0),
  };
}

test('two concurrent callers of one part share a single index load', async () => {
  const h = await indexHost();
  const cache = createPlanCache();
  const open = () => openParquetFile(PART(2024), h.fetch, { cache, index: h.indexUrl(2024), indexColumns: ['id', 'geometry'] });
  const [a, b] = await Promise.all([open(), open()]);
  assert.equal(a.fromIndex, true);
  assert.equal(b.fromIndex, true);
  assert.equal(h.indexRequests(), 1, 'one document, not one each');
  assert.equal(h.parquetRequests(), 0, 'and no footer read at all');
  assert.ok(a.fromCache === false || b.fromCache === false, 'exactly one of them paid for it');
});

test("a caller whose projection exceeds a cached index's coverage gets the footer, and the footer is what stays cached", async () => {
  // An index over three columns only -- a search sidecar, not the whole file.
  const h = await indexHost({ columns: ['id', 'n', 'datetime'] });
  const cache = createPlanCache();

  const narrow = await openParquetFile(PART(2024), h.fetch, { cache, index: h.indexUrl(2024), indexColumns: ['id', 'datetime'] });
  assert.equal(narrow.fromIndex, true);
  assert.equal(h.parquetRequests(), 0);
  h.reset();

  // A download of everything: the kept plan cannot answer it.
  const wide = await openParquetFile(PART(2024), h.fetch, { cache, index: h.indexUrl(2024), indexColumns: ['id', 'geometry'] });
  assert.equal(wide.fromIndex, false, 'the footer was read instead');
  assert.deepEqual(wide.indexNote, { code: 'index-partial', indexUrl: h.indexUrl(2024), missing: ['geometry'] });
  assert.ok(h.parquetRequests() > 0, 'it paid for a footer');
  assert.equal(h.indexRequests(), 0, 'and did NOT re-fetch the index: the kept coverage answered synchronously');
  h.reset();

  // The next caller, wide or narrow, now finds the footer.
  const again = await openParquetFile(PART(2024), h.fetch, { cache, index: h.indexUrl(2024), indexColumns: ['id', 'geometry'] });
  assert.equal(again.fromCache, true);
  assert.equal(again.fromIndex, false);
  const narrowAgain = await openParquetFile(PART(2024), h.fetch, { cache, index: h.indexUrl(2024), indexColumns: ['id'] });
  assert.equal(narrowAgain.fromIndex, false, 'the footer answers everything, so it is not downgraded back to the index');
  assert.deepEqual(h.log, [], 'nothing went over the wire for either');
});

test('a caller that did not ask for an index is never handed a cached index plan', async () => {
  const h = await indexHost({ columns: ['id', 'n', 'datetime'] });
  const cache = createPlanCache();
  await openParquetFile(PART(2024), h.fetch, { cache, index: h.indexUrl(2024), indexColumns: ['id'] });
  h.reset();
  // It has told us nothing about what it will read; a plan over a pruned
  // schema would make hyparquet refuse the read rather than degrade.
  const plain = await openParquetFile(PART(2024), h.fetch, { cache });
  assert.equal(plain.fromIndex, false);
  assert.equal(plain.indexNote, null, 'and it is not told about an index it never asked for');
  assert.ok(h.parquetRequests() > 0);
});

test('evict() and maxAgeMs treat an index-built entry exactly like a footer', async () => {
  const h = await indexHost();
  let clock = 1_000;
  const cache = createPlanCache({ now: () => clock });
  const open = () => openParquetFile(PART(2025), h.fetch, { cache, index: h.indexUrl(2025), indexColumns: ['id'] });
  await open();
  assert.equal(h.indexRequests(), 1);
  await open();
  assert.equal(h.indexRequests(), 1, 'kept');
  cache.evict(PART(2025));
  await open();
  assert.equal(h.indexRequests(), 2, 'evict() made it read again -- and the index is still trusted');
  clock += 600_001;
  await open();
  assert.equal(h.indexRequests(), 3, 'and an entry older than maxAgeMs is not used');
});

test('warmParts warms the INDEX the first search will use, not the footer it will not', async () => {
  const h = await indexHost();
  const cache = createPlanCache();
  const dataset = {
    spec: 'cng-dataset/1.0',
    id: 'indexed-years',
    source: { kind: 'parquet-set', parts: h.parts },
    table: {
      geometryColumn: 'geometry',
      geometryEncoding: 'WKB',
      crs: 'OGC:CRS84',
      bbox: { kind: 'none' },
      timeColumn: 'datetime',
      columns: ['id', 'n', 'big', 'datetime', 'xmin', 'ymin', 'xmax', 'ymax', 'geometry'].map((name) => ({ name, type: 'unknown' })),
    },
  };
  const window2025 = { start: '2025-02-01T00:00:00Z', end: '2025-03-01T00:00:00Z' };

  const warmed = await warmParts(dataset, { time: window2025 }, { fetch: h.fetch, cache, columns: ['id', 'datetime'] });
  assert.equal(warmed.warmed, 1);
  assert.equal(h.indexRequests(), 1, 'the one part the window selects, by its index');
  assert.equal(h.parquetRequests(), 0, 'nothing was read from the parquet file');
  h.reset();

  // Opening it again with the same projection the warm used finds it kept.
  const handle = await openParquetFile(PART(2025), h.fetch, { cache, index: h.indexUrl(2025), indexColumns: ['id', 'datetime', 'geometry'] });
  assert.equal(handle.fromIndex, true);
  assert.equal(handle.fromCache, true);
  assert.deepEqual(h.log, []);
});

test('warmParts with no `columns` warms footers, exactly as it did before indexes existed', async () => {
  const h = await indexHost();
  const cache = createPlanCache();
  const dataset = { spec: 'cng-dataset/1.0', id: 'indexed-years', source: { kind: 'parquet-set', parts: h.parts } };
  const window2025 = { start: '2025-02-01T00:00:00Z', end: '2025-03-01T00:00:00Z' };
  await warmParts(dataset, { time: window2025 }, { fetch: h.fetch, cache });
  assert.equal(h.indexRequests(), 0);
  assert.ok(h.parquetRequests() > 0);
});
