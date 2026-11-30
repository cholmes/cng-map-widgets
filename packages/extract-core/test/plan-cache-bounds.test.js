// What the plan cache is allowed to KEEP, and what a caller can throw away.
//
// Three pre-release findings, all of them about the cache growing or holding
// the wrong thing:
//
//   * it was unbounded. `footers` and `partListings` had an age but no size:
//     an entry nobody asks for again was never freed, and one decoded
//     Sentinel-2 footer is ~8 MB. A long-lived page that searched many
//     collections kept every one of them.
//   * `evict(url)` could only drop a FOOTER, so `queryRows`' re-plan on a
//     rewritten file planned again from the same kept part listing.
//   * `partListingKey` was `{kind, glob, enumeration, keys}`, so two
//     different datasets with no glob and no enumeration shared one key --
//     one dataset's file list answered for the other's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { createPlanCache, partListingKey, PLAN_CACHE_MAX_ENTRIES } from '../src/plan-cache.js';
import { listParts } from '../src/estimate.js';
import { openParquetFile } from '../src/parquet-io.js';
import { queryRows } from '../src/query.js';
import { buildParquet, rangeFetch } from './helpers/fake-parquet-host.js';

/** A load that counts its calls and resolves to `value`. */
function counted(value) {
  const fn = async () => {
    fn.calls += 1;
    return value;
  };
  fn.calls = 0;
  return fn;
}

// --- a bounded cache -------------------------------------------------------

test('footers are bounded by maxEntries, least recently used first', async () => {
  const cache = createPlanCache({ maxEntries: 2 });
  await cache.footer('a', counted('A'));
  await cache.footer('b', counted('B'));
  await cache.footer('c', counted('C'));
  assert.equal(cache.stats().footers, 2, 'the third insert dropped one');
  const reloadA = counted('A2');
  assert.equal(await cache.footer('a', reloadA), 'A2');
  assert.equal(reloadA.calls, 1, 'the oldest entry was the one evicted');
  const reloadC = counted('C2');
  assert.equal(await cache.footer('c', reloadC), 'C');
  assert.equal(reloadC.calls, 0, 'the newest entry is still there');
});

test('a hit counts as use: it is not the next thing evicted', async () => {
  const cache = createPlanCache({ maxEntries: 2 });
  await cache.footer('a', counted('A'));
  await cache.footer('b', counted('B'));
  await cache.footer('a', counted('A-again')); // a hit; `a` is now the newest
  await cache.footer('c', counted('C'));
  const reloadA = counted('A2');
  assert.equal(await cache.footer('a', reloadA), 'A');
  assert.equal(reloadA.calls, 0, 'the recently used entry survived');
  const reloadB = counted('B2');
  assert.equal(await cache.footer('b', reloadB), 'B2');
  assert.equal(reloadB.calls, 1, 'the least recently used one went');
});

test('an in-flight load is never evicted', async () => {
  const cache = createPlanCache({ maxEntries: 1 });
  let release;
  let calls = 0;
  const slow = () => {
    calls += 1;
    return new Promise((resolve) => {
      release = () => resolve('A');
    });
  };
  const pendingA = cache.footer('a', slow);
  await cache.footer('b', counted('B')); // would evict `a` if that were allowed
  release();
  assert.equal(await pendingA, 'A');
  assert.equal(await cache.footer('a', counted('A2')), 'A', 'the load that was still running is still the answer');
  assert.equal(calls, 1, 'and it was only ever started once');
});

test('part listings are bounded the same way', async () => {
  const cache = createPlanCache({ maxEntries: 1 });
  await cache.parts('k1', counted(['p1']));
  await cache.parts('k2', counted(['p2']));
  assert.equal(cache.stats().partListings, 1);
});

test('an expired entry is dropped on insert, not left to be counted', async () => {
  let clock = 0;
  const cache = createPlanCache({ maxAgeMs: 100, maxEntries: 10, now: () => clock });
  await cache.footer('a', counted('A'));
  assert.equal(cache.stats().footers, 1);
  clock = 1000;
  await cache.footer('b', counted('B'));
  assert.equal(cache.stats().footers, 1, 'only the fresh entry is held');
});

test('the default bound is a stated number, not Infinity', async () => {
  assert.equal(PLAN_CACHE_MAX_ENTRIES, 64);
  const cache = createPlanCache();
  for (let i = 0; i < PLAN_CACHE_MAX_ENTRIES + 5; i++) await cache.footer(`u${i}`, counted(i));
  assert.equal(cache.stats().footers, PLAN_CACHE_MAX_ENTRIES);
});

// --- requestTimeoutMs reaches the footer read ------------------------------

test('requestTimeoutMs bounds the footer read through a plan cache too', async () => {
  const bytes = buildParquet({ groups: 2, rowsPerGroup: 4 });
  const base = rangeFetch(bytes);
  const slow = async (url, init) => {
    await new Promise((r) => setTimeout(r, 300));
    return base(url, init);
  };
  const started = performance.now();
  await assert.rejects(
    openParquetFile('https://example.invalid/slow.parquet', slow, { cache: createPlanCache(), requestTimeoutMs: 50 }),
    (err) => err.code === 'NETWORK',
  );
  assert.ok(performance.now() - started < 250, 'it gave up on its own limit, not on the load timeout');
});

// --- evicting a part listing ----------------------------------------------

test('evictParts drops one listing, and only that one', async () => {
  const cache = createPlanCache();
  await cache.parts('k1', counted(['p1']));
  await cache.parts('k2', counted(['p2']));
  cache.evictParts('k1');
  const reload1 = counted(['p1-again']);
  assert.deepEqual(await cache.parts('k1', reload1), ['p1-again']);
  assert.equal(reload1.calls, 1);
  const reload2 = counted(['p2-again']);
  assert.deepEqual(await cache.parts('k2', reload2), ['p2']);
  assert.equal(reload2.calls, 0);
});

test("a query that re-plans a rewritten file also drops the listing it was planned from", async () => {
  const PART = 'https://example.invalid/year=2024/data.parquet';
  const LISTING = 'https://example.invalid/values.json';
  let current = buildParquet({ groups: 2, rowsPerGroup: 4 });
  let server = rangeFetch(current);
  const log = [];
  const fetchImpl = async (url, init = {}) => {
    log.push(String(url));
    if (String(url) === LISTING) return new Response(JSON.stringify([[2024]]), { status: 200 });
    if (String(url) !== PART) return new Response(null, { status: 404 });
    return server(url, init);
  };
  const dataset = {
    spec: 'cng-dataset/1.0',
    id: 'one-year',
    source: {
      kind: 'hive',
      glob: 'https://example.invalid/year=*/data.parquet',
      keys: [{ name: 'year' }],
      enumeration: { kind: 'values', url: LISTING },
    },
    table: { geometryColumn: 'geometry', geometryEncoding: 'WKB', crs: 'OGC:CRS84', bbox: { kind: 'none' } },
    attribution: [],
  };
  const filter = { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' } };
  const cache = createPlanCache();
  await queryRows(dataset, null, filter, { fetch: fetchImpl, cache });

  // The publisher rewrites the file; the next query notices and re-plans --
  // and the re-plan must start from a fresh file list, not the kept one: a
  // rewritten part is exactly when a dataset's set of parts may have changed
  // too.
  current = buildParquet({ groups: 3, rowsPerGroup: 4 });
  server = rangeFetch(current);
  log.length = 0;
  const again = await queryRows(dataset, null, filter, { fetch: fetchImpl, cache });
  assert.equal(again.rows.length, 12);
  assert.ok(log.includes(LISTING), 'the re-plan asked for the part listing again');
});

// --- a part listing key that identifies its dataset -----------------------

test('partListingKey tells two sources with different urls apart', () => {
  const a = { kind: 'stac-geoparquet', url: 'https://example.invalid/a/collection.json' };
  const b = { kind: 'stac-geoparquet', url: 'https://example.invalid/b/collection.json' };
  assert.notEqual(partListingKey(a), partListingKey(b));
  assert.equal(partListingKey(a), partListingKey({ ...a }));
  const set1 = { kind: 'parquet-set', urls: ['https://example.invalid/1.parquet'] };
  const set2 = { kind: 'parquet-set', urls: ['https://example.invalid/2.parquet'] };
  assert.notEqual(partListingKey(set1), partListingKey(set2));
});

test('a source with nothing to identify it is not cached at all', async () => {
  assert.equal(partListingKey({ kind: 'hive' }), null);
  let asked = 0;
  const cache = { parts: () => { asked += 1; return Promise.resolve({ parts: [], requests: 0 }); }, footer: () => Promise.reject(new Error('no')), evict() {}, evictParts() {}, clear() {}, stats: () => ({}) };
  // Such a source cannot in fact be enumerated (there is no glob to fill, so
  // `enumeratePartitions` fails); what matters here is that the cache was
  // never asked, so no other dataset can be handed this one's answer.
  await assert.rejects(listParts({ kind: 'hive' }, { fetch: async () => new Response(null, { status: 404 }), cache }));
  assert.equal(asked, 0, 'an unidentifiable listing must not be shared with another dataset');
});
