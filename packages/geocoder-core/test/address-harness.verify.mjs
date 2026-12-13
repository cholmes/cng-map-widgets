// Address matching, measured against a live published gazetteer.
//
//   node packages/geocoder-core/test/address-harness.verify.mjs
//   node packages/geocoder-core/test/address-harness.verify.mjs --collection <url>
//   node packages/geocoder-core/test/address-harness.verify.mjs --cases 200 --workers 4
//
// **Why this is a `*.verify.mjs` and not a `*.test.js`.** It issues about
// 1,600 real searches against object storage, reads tens of megabytes of
// row groups and takes minutes. `npm test` is what CI runs, and a red
// badge there would report source.coop's uptime rather than this code
// (CONTRIBUTING.md, "Verifying"). The *behaviours* each fix produces are
// pinned offline by `address.test.js`, `address-search.test.js` and
// `address-ladder.test.js`; this script is the measurement those tests
// exist to protect, and it is the only thing that can tell you the actual
// hit rate.
//
// **The categories, and what "success" means in each.** They are the
// 1,600-case audit this work was commissioned from, regenerated live from
// the gazetteer itself rather than committed as a 300 KB fixture of
// somebody's street addresses:
//
//   a_exact   An address string exactly as the index publishes it.
//             Success: the expected `feature_id` is in the top 4.
//   b_perturb The same addresses, spelled how a person would type them --
//             suffix dropped or spelled out, case flattened, "Saint" for
//             "St", a directional expanded, the comma gone.
//             Success: the expected `feature_id` is in the top 4.
//   c_range   A house number that falls strictly INSIDE a published
//             parcel range row, and is therefore not a row of its own.
//             Success: some returned result's own name begins with that
//             exact number -- i.e. the client actually resolved a point
//             for the number asked for, not merely "something on that
//             street". This is the strict reading on purpose: returning
//             the range row itself, or a neighbour two doors down, is not
//             an answer to the question.
//   d_second  Addresses from the index's SECOND source (St. Louis: the
//             USDOT National Address Database, beside the city's own
//             parcel file), to catch a fix that only works on one
//             publisher's formatting.
//             Success: the expected `feature_id` is in the top 4.
//   e_collo   Hand-written colloquial queries a real person types at a
//             St. Louis map. No ground truth exists for these, so
//             success is "anything came back" -- a deliberately weak bar.
//             **Read the printed answers, not just the percentage**: the
//             relaxation rung is designed to return something, and this
//             category cannot distinguish a good answer from a plausible
//             one. Results it answered are marked `SUGGESTION` where the
//             client itself says so.
//
// Acceptance: a blended hit rate of 90% or better, which is also the exit
// code (non-zero below it).

import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { Geocoder, setHyparquetModules, readRangeGroup } from '../src/index.js';

setHyparquetModules({ hyparquet, compressors });

const DEFAULT_COLLECTION =
  'https://data.source.coop/tge-labs/st-louis-open-data-mirror/government/stlouis-gazetteer/collection.json';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const COLLECTION = arg('collection', DEFAULT_COLLECTION);
const SCALE = Number(arg('cases', 0)) || 0; // 0 = the full 1,600-case shape
const WORKERS = Number(arg('workers', 6));
const VERBOSE = process.argv.includes('--verbose');

const SIZES = SCALE
  ? { a: Math.round(SCALE * 0.31), b: Math.round(SCALE * 0.31), c: Math.round(SCALE * 0.19), d: Math.round(SCALE * 0.13) }
  : { a: 500, b: 500, c: 300, d: 200 };

// Category E. Hand-written, St. Louis specific -- the one part of this
// harness that cannot be generated, because what a person calls a place is
// not in the data.
const COLLOQUIAL = [
  '4100 delmar', '4100 Delmar', 'delmar and skinker', '12th and market', '12th and Market St',
  'MLK Dr', 'MLK Drive St Louis', 'Martin Luther King Dr', '1900 S 12th St', '1900 south 12th street',
  'union station', 'busch stadium', 'the arch', 'forest park', 'cwe', 'the loop', 'soulard', 'the hill',
  'city hall stl', 'delmar loop', 'wash u', 'slu', 'grand center', '1 cardinal way', 'citygarden',
  'ballpark village', 'gateway arch', 'tower grove park', '63108', '63116 zip', 'downtown st louis',
  'lafayette square', 'cherokee street', 'cherokee st antique row', 'ted drewes', 'crown candy',
  'kingshighway and chippewa', 'grand and chippewa', 'kingshighway blvd', 'kingshighway and forest park',
  'manchester rd and kingshighway', '100 n broadway', '100 broadway', 'n broadway st louis', 's grand blvd',
  'grand blvd south', 'natural bridge ave', 'natural bridge and vandeventer', 'jefferson ave st louis',
  'gravois ave', 'gravois and jefferson', 'chouteau ave', 'lindell blvd', 'lindell and skinker',
  'skinker blvd', 'hampton ave', 'hampton and chippewa', 'chippewa st', 'watson rd', 'big bend blvd',
  'manchester rd', 'olive st', 'olive blvd', 'page ave', 'page and skinker', 'forest park ave',
  'vandeventer ave', 'tucker blvd', '14th and olive', 'washington ave st louis', '1 washington ave',
  '400 washington ave', 'market st and tucker', 'compton ave', 'jefferson barracks', 'ivory theatre',
  'fabulous fox theatre', 'fox theatre st louis', 'powell hall', 'saint louis zoo', 'st louis zoo',
  'the muny', 'missouri botanical garden', 'botanical garden st louis', 'anheuser busch brewery',
  'hi pointe', 'dogtown', 'south grand', 'the grove', 'midtown st louis', 'benton park', 'carondelet',
  'shaw neighborhood', 'tower grove east', 'tower grove south', 'compton heights', 'central west end',
  'skinker debaliviere', 'penrose', 'walnut park',
];

// ---------------------------------------------------------------- cases

/** The perturbations a person applies without thinking, one per address. */
const PERTURBERS = [
  ['strip_suffix', (n) => {
    const m = /^(\d+\s+[A-Za-z0-9.'\- ]+?)\s+(Ave|St|Dr|Rd|Ln|Ct|Blvd|Pl|Pkwy|Ter|Cir|Way|Trl|Sq|Plaza)\.?,/i.exec(n);
    return m ? m[1].trim() : null;
  }],
  ['period_suffix', (n) => {
    const m = /^(\d+\s+[A-Za-z0-9.'\- ]+?\s+)(Ave|St|Dr|Rd|Ln|Ct|Blvd|Pl|Pkwy|Ter|Cir|Way|Trl|Sq)(,)/i.exec(n);
    return m ? `${m[1]}${m[2]}.` : null;
  }],
  ['upper_case', (n) => (/^([^,]+),/.exec(n)?.[1] ?? '').toUpperCase() || null],
  ['lower_no_punct', (n) => (/^([^,]+),/.exec(n)?.[1] ?? '').toLowerCase().replace(/\./g, '') || null],
  ['saint_variant', (n) => {
    const street = /^([^,]+),/.exec(n)?.[1];
    if (!street) return null;
    if (/\bSt\s+[A-Z]/.test(street)) return street.replace(/\bSt\s+/, 'Saint ');
    if (/\bSaint\b/i.test(street)) return street.replace(/\bSaint\s+/i, 'St ');
    return null;
  }],
  ['spelled_suffix', (n) => {
    const street = /^([^,]+),/.exec(n)?.[1];
    if (!street) return null;
    const long = { Ave: 'Avenue', St: 'Street', Dr: 'Drive', Rd: 'Road', Ln: 'Lane', Ct: 'Court', Blvd: 'Boulevard', Pl: 'Place', Ter: 'Terrace', Cir: 'Circle', Trl: 'Trail', Pkwy: 'Parkway' };
    for (const [short, full] of Object.entries(long)) {
      const re = new RegExp(`\\b${short}$`);
      if (re.test(street)) return street.replace(re, full);
    }
    return null;
  }],
  ['directional_expand', (n) => {
    const street = /^([^,]+),/.exec(n)?.[1];
    if (!street) return null;
    const dir = { N: 'North', S: 'South', E: 'East', W: 'West' };
    const toks = street.split(' ');
    const i = toks.findIndex((t) => dir[t]);
    if (i === -1) return null;
    toks[i] = dir[toks[i]];
    return toks.join(' ');
  }],
  ['no_comma', (n) => {
    const m = /^([^,]+),\s*([^,]+),/.exec(n);
    return m ? `${m[1]} ${m[2]}` : null;
  }],
];

/**
 * Build the case list by sampling the live index. Row groups are picked
 * evenly across the whole file, so the sample spans the alphabet and the
 * number line rather than one neighbourhood of it.
 */
async function buildCases(geocoder) {
  const handle = geocoder._range ?? null;
  if (!handle) throw new Error('this harness needs the range path; the index is too small to exercise it');
  const total = handle.groups.length;
  const picks = [];
  for (let i = 0; i < 24; i++) picks.push(Math.floor((i + 0.5) * total / 24));

  const exact = [];
  const ranges = [];
  /** @type {Map<string, object[]>} */
  const bySource = new Map();
  for (const g of picks) {
    for (const row of await readRangeGroup(handle, g)) {
      if (row.class !== 'address' || typeof row.name !== 'string') continue;
      if (/^\d+-\d+\s/.test(row.name_norm ?? '')) {
        ranges.push(row);
        continue;
      }
      if (!/^\d+\s/.test(row.name_norm ?? '')) continue;
      exact.push(row);
      const key = row.source ?? 'unknown';
      if (!bySource.has(key)) bySource.set(key, []);
      bySource.get(key).push(row);
    }
  }
  if (exact.length === 0) throw new Error('no address rows found in the sampled row groups');

  // The two largest sources, so category D really is a different
  // publisher's formatting rather than a reshuffle of category A.
  const sources = [...bySource.entries()].sort((a, b) => b[1].length - a[1].length);
  const primary = sources[0]?.[1] ?? exact;
  const secondary = sources[1]?.[1] ?? [];

  const cases = [];
  const take = (arr, n) => {
    // Evenly spaced, not the first n: the first n of a sorted sample is
    // one row group's worth of one letter.
    const out = [];
    for (let i = 0; i < n && arr.length > 0; i++) out.push(arr[Math.floor((i * arr.length) / n)]);
    return out;
  };

  take(primary, SIZES.a).forEach((row, i) =>
    cases.push({ id: `a${i}`, category: 'a_exact', query: row.name, expectedFeatureId: row.feature_id }));

  let bi = 0;
  const bSource = take(primary, SIZES.b);
  for (let i = 0; i < bSource.length; i++) {
    const row = bSource[i];
    for (let k = 0; k < PERTURBERS.length; k++) {
      const [label, fn] = PERTURBERS[(i + k) % PERTURBERS.length];
      const q = fn(row.name);
      if (q && q.trim() && q.trim() !== row.name) {
        cases.push({ id: `b${bi++}`, category: 'b_perturb', perturbation: label, query: q.trim(), expectedFeatureId: row.feature_id });
        break;
      }
    }
  }

  let ci = 0;
  for (const row of take(ranges, SIZES.c * 3)) {
    if (ci >= SIZES.c) break;
    const m = /^(\d+)-(\d+)\s+(.+?)(,|$)/.exec(row.name);
    if (!m) continue;
    const low = Number(m[1]);
    const high = Number(m[2]);
    if (high - low < 4) continue; // need a number strictly inside, of the right parity
    const step = low % 2 === high % 2 ? 2 : 1;
    const mid = low + step * Math.max(1, Math.floor((high - low) / step / 2));
    if (mid <= low || mid >= high) continue;
    cases.push({ id: `c${ci++}`, category: 'c_range', query: `${mid} ${m[3]}`, rangeRowName: row.name, rangeLow: low, rangeHigh: high });
  }

  take(secondary, SIZES.d).forEach((row, i) =>
    cases.push({ id: `d${i}`, category: 'd_second', query: row.name, expectedFeatureId: row.feature_id }));

  COLLOQUIAL.slice(0, SCALE ? Math.round(SCALE * 0.06) : 100).forEach((q, i) =>
    cases.push({ id: `e${i}`, category: 'e_collo', query: q }));

  return { cases, sources: sources.map(([name, rows]) => `${name} (${rows.length} sampled)`) };
}

// ----------------------------------------------------------------- run

function scoreCase(c, hits) {
  if (c.expectedFeatureId) return hits.some((h) => h.featureId === c.expectedFeatureId);
  if (c.category === 'c_range') {
    const n = /^(\d+)/.exec(c.query)?.[1];
    return hits.some((h) => /^(\d+)/.exec(h.name)?.[1] === n);
  }
  return hits.length > 0;
}

const probe = new Geocoder({ indexUrl: COLLECTION, limit: 4, addresses: true });
const info = await probe.load();
console.log(`gazetteer: ${info.source}  rows=${info.rows}  levels=[${info.levels}]  strategy=${info.strategy}`);
const { cases, sources } = await buildCases(probe);
console.log(`sampled sources: ${sources.join(', ')}`);
console.log(`cases: ${cases.length}\n`);

const results = [];
let cursor = 0;
let done = 0;

async function worker() {
  // One Geocoder per worker: `search()` supersedes its own previous call
  // by design (a superseded search resolves `[]`), so concurrent searches
  // on ONE instance would cancel each other and measure nothing.
  const g = new Geocoder({ indexUrl: COLLECTION, limit: 4, addresses: true });
  await g.load();
  for (;;) {
    const i = cursor++;
    if (i >= cases.length) return;
    const c = cases[i];
    const t0 = Date.now();
    let hits = [];
    let error = null;
    try {
      hits = await g.search(c.query);
    } catch (err) {
      error = String(err?.message ?? err);
    }
    results.push({
      ...c,
      success: scoreCase(c, hits),
      ms: Date.now() - t0,
      top: hits[0] ?? null,
      error,
    });
    if (++done % 100 === 0) process.stderr.write(`  ${done}/${cases.length}\n`);
  }
}

await Promise.all(Array.from({ length: WORKERS }, worker));

const byCat = new Map();
for (const r of results) {
  if (!byCat.has(r.category)) byCat.set(r.category, []);
  byCat.get(r.category).push(r);
}

console.log('\n| category | hit rate | p50 | p90 |');
console.log('|---|---|---|---|');
let ok = 0;
for (const [cat, rows] of [...byCat].sort()) {
  const n = rows.filter((r) => r.success).length;
  ok += n;
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`| ${cat} | ${n}/${rows.length} = ${(100 * n / rows.length).toFixed(1)}% | ${ms[ms.length >> 1]} ms | ${ms[Math.floor(ms.length * 0.9)]} ms |`);
}
const blended = (100 * ok) / results.length;
console.log(`| **blended** | **${ok}/${results.length} = ${blended.toFixed(1)}%** | | |`);

const stages = new Map();
for (const r of results) {
  const s = r.top?.rank?.matchStage ?? (r.top ? 'prefix (no retry needed)' : 'nothing');
  stages.set(s, (stages.get(s) ?? 0) + 1);
}
console.log('\nwhich rung answered (top result):');
for (const [s, n] of [...stages].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${s}`);

if (VERBOSE || byCat.has('e_collo')) {
  console.log('\ncolloquial answers (no ground truth -- judge these by reading them):');
  for (const r of byCat.get('e_collo') ?? []) {
    const flag = r.top?.rank?.suggestion ? ' SUGGESTION' : '';
    console.log(`  ${r.success ? 'HIT ' : 'MISS'} ${JSON.stringify(r.query).padEnd(36)} -> ${JSON.stringify(r.top?.name ?? null).padEnd(50)} [${r.top?.rank?.matchStage ?? 'prefix'}]${flag}`);
  }
}

const misses = results.filter((r) => !r.success && r.category !== 'e_collo');
if (misses.length > 0) {
  console.log(`\nmisses outside the colloquial category (${misses.length}):`);
  for (const r of misses.slice(0, 25)) {
    console.log(`  [${r.category}] ${JSON.stringify(r.query)} -> ${JSON.stringify(r.top?.name ?? null)}${r.error ? ` ERROR ${r.error}` : ''}`);
  }
}

const errors = results.filter((r) => r.error);
if (errors.length > 0) console.log(`\nerrors: ${errors.length}`);

console.log(`\n${blended >= 90 ? 'PASS' : 'FAIL'}: blended ${blended.toFixed(1)}% against an acceptance bar of 90%`);
if (blended < 90) process.exitCode = 1;
