#!/usr/bin/env node
// E15: what does one gazetteer query cost, and does it find the right row?
//
//   node experiments/e15-gazetteer-sidecars/measure.mjs \
//     --catalog overture --scenario prefix [--url <collectionOrManifest>] \
//     [--runs 3] [--label today] [--out out/today.jsonl] [--warm]
//
// One JSON line per query on stdout:
//   { label, catalog, scenario, q, requests, bytes, depth, rowsReturned, topIds, ms }
// plus the per-scenario summary block. Every number here is MEASURED -- from
// a wrapper around `globalThis.fetch` that logs each request's transferred
// bytes and stamps when its BODY finished -- except `rowsReturned`/`topIds`/
// `hit`, which are the client's own answer. Nothing is modelled.
//
// Method, inherited from e14 (see this directory's README):
//   - medians of >= 3 runs; counts are the finding, times are a range;
//   - a HEAD request transfers 0 bytes, whatever its content-length says;
//   - `depth` is the longest chain of sequentially dependent requests, which
//     is the latency a user feels on a range-read path: request A is treated
//     as a dependency of B when A's body-end precedes B's start, and `depth`
//     is the longest such chain. Twelve parallel row-group reads are depth 1.

import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { readFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setHyparquetModules, Geocoder } from '../../packages/geocoder-core/src/index.js';
import { openBoundaryFile } from '../../packages/geocoder-core/src/geometry-resolver.js';

setHyparquetModules({ hyparquet, compressors });

const HERE = dirname(fileURLToPath(import.meta.url));
const SCENARIOS = ['prefix', 'truncation', 'typo', 'session', 'address'];
// The same window Task 1's verification pass scored against, so a `hit` here
// and a "miss today" in the README mean the same thing.
const LIMIT = 8;
// Catalogs that publish addresses but declare no `gazetteer:range_encoding`,
// so `addresses: 'auto'` would leave the address path off (README, AGENTS.md
// recipe 1b).
const ADDRESS_CATALOGS = new Set(['stlouis', 'bexar']);

// --- CLI ---------------------------------------------------------------------
function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const catalog = flag('catalog');
const scenario = flag('scenario');
const runs = Number(flag('runs', 3));
const label = flag('label', 'today');
const outFile = flag('out');
const warm = process.argv.includes('--warm');

if (!catalog || !scenario) {
  console.error('usage: measure.mjs --catalog <key> --scenario <name> [--url U] [--runs 3] [--label today] [--out F] [--warm]');
  process.exit(2);
}
if (!SCENARIOS.includes(scenario)) {
  console.error(`--scenario must be one of ${SCENARIOS.join(', ')}`);
  process.exit(2);
}
const corpus = JSON.parse(readFileSync(join(HERE, 'corpora', `${catalog}.json`), 'utf8'));
const indexUrl = flag('url', corpus.indexUrl);
const entries = corpus[scenario];
if (!entries?.length) {
  console.error(`corpus ${catalog} has no \`${scenario}\` entries`);
  process.exit(2);
}

// --- The fetch log -----------------------------------------------------------
const now = () => performance.now();
/** @type {{ method: string, url: string, bytes: number, start: number, end: number, phase: string }[]} */
let log = [];
let phase = 'idle';
let logging = false;
let inFlight = 0;
let lastStart = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (!logging) return realFetch(input, init);
  const url = typeof input === 'string' ? input : input.url;
  const method = (init?.method ?? (typeof input === 'string' ? 'GET' : input.method) ?? 'GET').toUpperCase();
  const entry = { method, url, bytes: 0, start: now(), end: 0, phase };
  log.push(entry);
  lastStart = entry.start;
  const response = await realFetch(input, init);
  // A HEAD response's content-length is the size of the whole file, none of
  // which crossed the wire.
  entry.bytes = method === 'HEAD' ? 0 : Number(response.headers.get('content-length') ?? 0);
  entry.end = now();
  // The body is where the bytes and most of the time are: re-stamp the end
  // when it has been read, not when the headers arrived.
  for (const name of ['arrayBuffer', 'json', 'text']) {
    const original = response[name].bind(response);
    response[name] = async () => {
      const value = await original();
      entry.end = now();
      return value;
    };
  }
  return response;
};

/**
 * Longest chain of sequentially dependent requests. A is a dependency of B
 * when A's body finished before B started; `depth` is the longest such chain,
 * so N requests issued in parallel are depth 1 and a manifest -> footer ->
 * row-group ladder is depth 3.
 * @param {typeof log} entries
 */
function depthOf(entries) {
  const sorted = [...entries].sort((a, b) => a.start - b.start);
  const best = sorted.map(() => 1);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = 0; j < i; j++) {
      if (sorted[j].end <= sorted[i].start) best[i] = Math.max(best[i], best[j] + 1);
    }
  }
  return best.length ? Math.max(...best) : 0;
}

/** @param {typeof log} entries */
const wire = (entries) => ({
  requests: entries.length,
  bytes: entries.reduce((n, e) => n + e.bytes, 0),
  depth: depthOf(entries),
});

// Boundary files, named by the `openBoundaryFile` spy below. They are read by
// a background footer prefetch that `load()` schedules on an idle callback for
// a later `select()` -- speculative work no scenario here consumes, which
// lands in whichever query's window it happens to overlap. Separating it is
// what makes the answer-path numbers comparable between catalogs: St. Louis
// and Bexar declare NO boundary assets and so have none at all, Overture and
// geoBoundaries pay the same per-load constant whatever the query was.
/** @type {Set<string>} */
const boundaryUrls = new Set();
const isBoundary = (e) => boundaryUrls.has(e.url);
const answerPath = (p) => log.filter((e) => e.phase === p && !isBoundary(e));

// The prefetch outlives the 250 ms drain below (its ranged footer read follows
// a HEAD that takes longer than that), so a per-QUERY prefetch figure is only
// what was observed inside that query's window. The run TOTAL is exact --
// nothing leaves the run -- so the summary reports it per query instead.
let boundaryTotal = { requests: 0, bytes: 0 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * Wait until nothing new has been requested for `quietMs`, so a closed
 * geocoder's trailing prefetch cannot be charged to the NEXT query. Anything
 * it issues in the meantime is tagged `'trailing'` and still counted against
 * the query that scheduled it.
 */
async function drain(quietMs = 250, maxMs = 5000) {
  const until = now() + maxMs;
  while (now() < until) {
    await sleep(quietMs);
    if (now() - lastStart >= quietMs) return;
  }
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round = (n) => Math.round(n);
// hyparquet decodes INT64 as BigInt; nothing here should reach JSON as one
// (AGENTS.md pitfall 5).
const num = (v) => (typeof v === 'bigint' ? Number(v) : v);

// --- The client --------------------------------------------------------------
function makeGeocoder() {
  return new Geocoder({
    indexUrl,
    limit: LIMIT,
    ...(ADDRESS_CATALOGS.has(catalog) ? { addresses: true } : {}),
    // A pass-through spy, not a stub: the real prefetch still runs, and this
    // only records which URLs are boundary files so its requests can be told
    // apart from the ones that answered the query.
    __deps: {
      openBoundaryFile: (url, ...rest) => {
        boundaryUrls.add(url);
        return openBoundaryFile(url, ...rest);
      },
    },
  });
}

/**
 * One query, measured. `geocoder` null means cold: a fresh instance, whose
 * `load()` is part of what the query cost. Otherwise warm: the instance is
 * already loaded and only `search()` is on the clock.
 */
async function measureQuery(q, searchOptions, geocoder) {
  log = [];
  logging = true;
  const cold = !geocoder;
  let loadMs = 0;
  const t0 = now();
  try {
    if (cold) {
      geocoder = makeGeocoder();
      phase = 'load';
      await geocoder.load();
      loadMs = now() - t0;
    }
    phase = 'search';
    const tSearch = now();
    const results = await geocoder.search(q, searchOptions);
    const searchMs = now() - tSearch;
    const ms = now() - t0; // before the drain below, which is the harness's own wait
    const strategy = geocoder.info?.strategy ?? null;
    // Close first, then drain: the trailing prefetch belongs to this query.
    phase = 'trailing';
    if (cold) geocoder.close();
    await drain();
    const answer = [...answerPath('load'), ...answerPath('search')];
    const boundary = log.filter(isBoundary);
    boundaryTotal = {
      requests: boundaryTotal.requests + boundary.length,
      bytes: boundaryTotal.bytes + boundary.reduce((n, e) => n + e.bytes, 0),
    };
    return {
      ms,
      loadMs,
      searchMs,
      strategy,
      rowsReturned: results.length,
      topIds: results.map((r) => r.featureId ?? null),
      names: results.map((r) => r.name),
      matchStages: results.map((r) => r.rank?.matchStage ?? null),
      total: wire(answer),
      phases: { load: wire(answerPath('load')), search: wire(answerPath('search')) },
      prefetch: wire(boundary),
    };
  } finally {
    phase = 'idle';
    logging = false;
    if (cold && geocoder && geocoder.state !== 'idle') geocoder.close();
  }
}

// --- Scenarios ---------------------------------------------------------------
// Each yields the queries to run, and scores an answer against the corpus.
// A scenario's `hit` is pass/fail against what Task 1 verified; a miss is a
// RESULT (rowsReturned 0, hit false), not a harness error -- the range-path
// catalogs have no prominent subset for the fuzzy fallback to scan, so typo
// queries are expected to miss today.
const nameHit = (names, expect) => names.some((n) => n === expect);

function plan() {
  switch (scenario) {
    case 'prefix':
      return entries.map((e) => ({
        q: e.q,
        options: {},
        score: (r) =>
          e.expectTopIds?.length
            ? e.expectTopIds.every((id) => r.topIds.includes(id))
            : r.rowsReturned > 0,
      }));
    case 'truncation':
      return entries.map((e) => ({
        q: e.q,
        options: e.viewport ? { viewport: e.viewport } : {},
        score: (r) => e.expect.every((x) => r.names.slice(0, x.withinTop).includes(x.name)),
      }));
    case 'typo':
      return entries.map((e) => ({ q: e.q, options: {}, score: (r) => nameHit(r.names, e.expect) }));
    case 'address':
      return entries.map((e) => ({ q: e.q, options: {}, score: (r) => nameHit(r.names, e.expect) }));
    case 'session':
      // One line per keystroke, tagged with which sequence it belongs to.
      return entries.flatMap((keystrokes, s) =>
        keystrokes.map((q, step) => ({
          q,
          options: {},
          session: s,
          step,
          last: step === keystrokes.length - 1,
          score: (r) => r.rowsReturned > 0,
        })),
      );
    default:
      throw new Error(`unreachable scenario ${scenario}`);
  }
}
const queries = plan();

// --- Run ---------------------------------------------------------------------
// `runs` passes over the whole query list, so a run is a comparable repeat of
// the same work rather than N repeats of one query against a warm host cache.
/** @type {Map<string, any[]>} */
const samples = new Map();
const keyOf = (i) => String(i);

for (let run = 0; run < runs; run++) {
  /** @type {Geocoder|null} */
  let shared = null;
  let sharedSession = null;
  try {
    for (let i = 0; i < queries.length; i++) {
      const spec = queries[i];
      // `--warm` reuses one loaded instance per session sequence; every other
      // scenario, and the default, is a fresh instance per query.
      let geocoder = null;
      if (warm) {
        if (scenario === 'session' && spec.session !== sharedSession) {
          shared?.close();
          shared = null;
          sharedSession = spec.session;
        }
        if (!shared) {
          shared = makeGeocoder();
          await shared.load();
        }
        geocoder = shared;
      }
      let sample;
      try {
        sample = await measureQuery(spec.q, spec.options, geocoder);
        sample.hit = spec.score(sample);
      } catch (err) {
        // A harness error is not a miss. Record it as itself.
        sample = { error: `${err?.code ?? err?.name}: ${err?.message}` };
      }
      if (!samples.has(keyOf(i))) samples.set(keyOf(i), []);
      samples.get(keyOf(i)).push(sample);
      process.stderr.write(
        `run ${run + 1} ${scenario} ${JSON.stringify(spec.q)}: ` +
          (sample.error
            ? `ERROR ${sample.error}\n`
            : `${sample.total.requests} req, ${(sample.total.bytes / 1024).toFixed(0)} KiB, depth ${sample.total.depth}, ` +
              `${sample.rowsReturned} rows, ${sample.hit ? 'hit' : 'MISS'}, ${round(sample.ms)} ms\n`),
      );
    }
  } finally {
    shared?.close();
  }
}

// --- Report ------------------------------------------------------------------
const lines = [];
for (let i = 0; i < queries.length; i++) {
  const spec = queries[i];
  const got = samples.get(keyOf(i)) ?? [];
  const ok = got.filter((s) => !s.error);
  if (!ok.length) {
    lines.push({ label, catalog, scenario, warm, q: spec.q, error: got[0]?.error ?? 'no samples' });
    continue;
  }
  const first = ok[0];
  const idsOf = (s) => JSON.stringify(s.topIds);
  const line = {
    label,
    catalog,
    scenario,
    warm,
    q: spec.q,
    // Counts are the finding: medians over `runs` passes. They are stable in
    // practice, so a non-integer median here means something varied.
    requests: median(ok.map((s) => s.total.requests)),
    bytes: median(ok.map((s) => s.total.bytes)),
    depth: median(ok.map((s) => s.total.depth)),
    rowsReturned: median(ok.map((s) => s.rowsReturned)),
    topIds: first.topIds.map(num),
    names: first.names,
    hit: ok.every((s) => s.hit),
    // `topIds` identical across every run: the identity assertion later runs
    // compare against.
    identity: ok.every((s) => idsOf(s) === idsOf(first)) ? 'stable' : 'varied',
    // Only when it varied: every distinct answer seen, so a later identity
    // assertion compares against the SET today's client returns rather than
    // against one run of it.
    ...(ok.every((s) => idsOf(s) === idsOf(first))
      ? {}
      : {
          variants: [...new Set(ok.map(idsOf))].map((s) => JSON.parse(s)),
          variantNames: [...new Set(ok.map((s) => JSON.stringify(s.names)))].map((s) => JSON.parse(s)),
        }),
    // Times are a RANGE, never a point.
    ms: round(median(ok.map((s) => s.ms))),
    msRange: [round(Math.min(...ok.map((s) => s.ms))), round(Math.max(...ok.map((s) => s.ms)))],
    phases: {
      load: {
        requests: median(ok.map((s) => s.phases.load.requests)),
        bytes: median(ok.map((s) => s.phases.load.bytes)),
        depth: median(ok.map((s) => s.phases.load.depth)),
        ms: round(median(ok.map((s) => s.loadMs))),
      },
      search: {
        requests: median(ok.map((s) => s.phases.search.requests)),
        bytes: median(ok.map((s) => s.phases.search.bytes)),
        depth: median(ok.map((s) => s.phases.search.depth)),
        ms: round(median(ok.map((s) => s.searchMs))),
      },
    },
    // The background boundary-footer prefetch `load()` schedules for a later
    // `select()`. Not part of `requests`/`bytes`/`depth` above; reported so it
    // is disclosed rather than hidden.
    prefetch: {
      requests: median(ok.map((s) => s.prefetch.requests)),
      bytes: median(ok.map((s) => s.prefetch.bytes)),
    },
    strategy: first.strategy,
    runs: ok.length,
    ...(spec.session !== undefined ? { session: spec.session, step: spec.step, last: spec.last } : {}),
    ...(scenario === 'address' ? { matchStage: first.matchStages[0] ?? null } : {}),
  };
  lines.push(line);
  console.log(JSON.stringify(line));
}

const scored = lines.filter((l) => !l.error);
const summary = {
  summary: true,
  label,
  catalog,
  scenario,
  warm,
  indexUrl,
  runs,
  node: process.version,
  date: new Date().toISOString(),
  queries: lines.length,
  errors: lines.length - scored.length,
  hits: scored.filter((l) => l.hit).length,
  identityVaried: scored.filter((l) => l.identity === 'varied').length,
  strategy: scored[0]?.strategy ?? null,
  medianRequests: scored.length ? median(scored.map((l) => l.requests)) : null,
  medianBytes: scored.length ? median(scored.map((l) => l.bytes)) : null,
  medianDepth: scored.length ? median(scored.map((l) => l.depth)) : null,
  medianMs: scored.length ? round(median(scored.map((l) => l.ms))) : null,
  // Exact over the whole run (nothing leaves it), reported per query because
  // a background prefetch cannot be pinned to the query it overlapped.
  boundaryPrefetchPerQuery: {
    requests: round((boundaryTotal.requests / Math.max(1, queries.length * runs)) * 10) / 10,
    bytes: round(boundaryTotal.bytes / Math.max(1, queries.length * runs)),
  },
  totalRequests: scored.reduce((n, l) => n + l.requests, 0),
  totalBytes: scored.reduce((n, l) => n + l.bytes, 0),
};
console.log(JSON.stringify(summary));
console.error(
  `\n== ${label} ${catalog}/${scenario}${warm ? ' (warm)' : ''}: ${summary.hits}/${summary.queries} hit, ` +
    `median ${summary.medianRequests} req / ${(summary.medianBytes / 1024).toFixed(0)} KiB / depth ${summary.medianDepth} / ` +
    `${summary.medianMs} ms, strategy ${summary.strategy}${summary.errors ? `, ${summary.errors} ERRORS` : ''}\n`,
);

if (outFile) {
  appendFileSync(outFile, [...lines, summary].map((l) => JSON.stringify(l)).join('\n') + '\n');
}
