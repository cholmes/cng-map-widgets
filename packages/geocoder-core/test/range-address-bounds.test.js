import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Geocoder, DEFAULT_RANGE_MAX_CANDIDATE_GROUPS } from '../src/index.js';
import { setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

// `rankByBounds`' most significant tier is `minLevel` ASCENDING (shallower
// wins), which is the right heuristic for place names -- a country beats a
// hamlet -- and exactly backwards for addresses, which are the DEEPEST level
// an address gazetteer publishes (St. Louis: level 3 of 0-3). On a catalog
// whose footer carries `level` statistics, a short address query whose
// candidate groups exceed `DEFAULT_RANGE_MAX_CANDIDATE_GROUPS` therefore had
// its address groups ranked last and then dropped by
// `selectCandidateGroups`' rule (b) -- a systematically missing answer in
// plain search, on the one query shape the whole address feature exists for.
//
// The fix: `_searchRangeRowsFirstWave` passes no bounds at all when the
// query parses as an address (`parseAddressQuery`, the same leading-house-
// number gate the cold-start wait uses). These pin both halves: the address
// query keeps its group, a place query keeps the tier.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(() => clearHyparquetModules());

const BBOX = { xmin: 0, ymin: 0, xmax: 1, ymax: 1 };
const GROUP_COUNT = DEFAULT_RANGE_MAX_CANDIDATE_GROUPS + 6; // forces truncation

/**
 * `GROUP_COUNT` row groups whose [min, max] all overlap the prefix `stem`
 * but none of which CONTAINS `stem` itself (every bound sorts after it), so
 * `selectCandidateGroups` finds no exact-match group and rule (b) has to
 * rank and truncate. Group 0 -- first in name order, so name order alone
 * always keeps it -- holds the one row at `deepLevel`; every other group is
 * at level 0.
 */
function makeFixture(stem, deepLevel = 3) {
  const groups = [];
  const rowsByStart = {};
  const rowGroups = [];
  for (let i = 0; i < GROUP_COUNT; i++) {
    const rowStart = i * 10;
    const key = `${stem} ${String(i).padStart(3, '0')}`;
    groups.push({ rowStart, rowEnd: rowStart + 1, min: key, max: `${key}z` });
    const level = i === 0 ? deepLevel : 0;
    rowsByStart[rowStart] = [{ name: key, name_norm: key, level, country: `C${i}`, feature_id: `F${i}`, source: 'test-source', bbox: BBOX }];
    rowGroups.push({ columns: [{ meta_data: { path_in_schema: ['level'], statistics: { min_value: level } } }] });
  }
  const handle = { groups, file: {}, metadata: { row_groups: rowGroups }, featureIdColumn: 'feature_id', defaultSource: undefined };
  return { handle, rowsByStart };
}

function makeGeocoder(handle, rowsByStart, reads) {
  setHyparquetModules({
    hyparquet: {
      parquetReadObjects: async ({ rowStart }) => {
        reads.push(rowStart);
        await Promise.resolve();
        return rowsByStart[rowStart] ?? [];
      },
    },
    compressors: {},
  });
  return new Geocoder({
    indexUrl: 'https://example.test/index.json',
    loadStrategy: 'range',
    limit: 50,
    fuzzy: false,
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-source',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: GROUP_COUNT,
        levels: [0, 1, 2, 3],
        index: { url: './index.parquet', size: 999_999_999 },
        range_encoding: { max_span: 12 },
        boundaries: [],
        attribution: [],
      }),
      openRangeIndex: async () => handle,
      loadFullIndex: async () => ({ rows: [], nameNorms: [] }),
    },
  });
}

test('search(): an address-shaped query does not let the level tier drop its address row groups under truncation', async () => {
  const stem = '2108 blair ave';
  const { handle, rowsByStart } = makeFixture(stem);
  const reads = [];
  const geocoder = makeGeocoder(handle, rowsByStart, reads);
  await geocoder.load();

  const results = await geocoder.search(stem);
  await delay(30); // let the background completion wave finish every group it was given

  assert.ok(reads.includes(0), 'the level-3 address group must still be read for an address query');
  assert.equal(reads.length, DEFAULT_RANGE_MAX_CANDIDATE_GROUPS, 'the cap itself is unchanged: still capped, just not ranked by level');
  assert.ok(results.length > 0);
});

test('search(): a place-shaped query keeps the level tier -- a deep group is still ranked last and truncated away', async () => {
  const stem = 'blair avenue';
  const { handle, rowsByStart } = makeFixture(stem);
  const reads = [];
  const geocoder = makeGeocoder(handle, rowsByStart, reads);
  await geocoder.load();

  await geocoder.search(stem);
  await delay(30);

  assert.equal(reads.includes(0), false, 'the level-3 group is the worst-bounded candidate, so the tier drops it');
  assert.equal(reads.length, DEFAULT_RANGE_MAX_CANDIDATE_GROUPS);
});
