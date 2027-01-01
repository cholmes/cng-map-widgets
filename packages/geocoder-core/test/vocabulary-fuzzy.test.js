import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Geocoder } from '../src/index.js';
import { parseVocabulary, VOCABULARY_SPEC } from '../src/geocoder.js';
import { setHyparquetModules, clearHyparquetModules } from '../src/cdn.js';

// Task 15 -- candidate C1: the vocabulary sidecar (`cng-gazvocab/1.0`).
//
// A range-mode catalog with no `prominent_index` has NOTHING resident for
// the Jaro-Winkler fallback to scan (`_fuzzyRows` returns null, and the
// fallback has never been allowed to range-read), so a typo there resolves
// to an empty dropdown with no signal at all. The sidecar is a tiny list of
// the distinct FIRST TOKENS of the index's `name_norm` column: fuzzy-match
// the query's first token against it in memory, rewrite the query, and let
// the ordinary range search answer.
//
// Same `__deps` + `setHyparquetModules` seams as range-progressive.test.js
// and address-prominent-race.test.js; see those for why the real load path
// cannot run under `node --test`.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(() => clearHyparquetModules());

const BBOX = { xmin: -73.99, ymin: 40.69, xmax: -73.98, ymax: 40.7 };

function normalize(s) {
  return s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} '-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rowFor(name, extra = {}) {
  return {
    name,
    name_norm: normalize(name),
    level: 2,
    country: 'US',
    feature_id: name,
    source: 'test-gazetteer',
    bbox: BBOX,
    ...extra,
  };
}

/** The index's own declared byte length, which the sidecar must agree with. */
const INDEX_BYTES = 999_999_999;

/** A synthetic single-row-group range handle, wide-open statistics. */
function makeRangeFixture(rows) {
  const handle = {
    groups: [{ rowStart: 0, rowEnd: rows.length, min: '', max: '\uffff' }],
    file: {},
    metadata: {},
    featureIdColumn: 'feature_id',
    defaultSource: undefined,
  };
  return { handle, rowsByStart: { 0: rows } };
}

function fakeHyparquet(rowsByStart, onRead) {
  return {
    hyparquet: {
      parquetReadObjects: async ({ rowStart }) => {
        onRead?.(rowStart);
        await Promise.resolve();
        return rowsByStart[rowStart] ?? [];
      },
    },
    compressors: {},
  };
}

/** A `cng-gazvocab/1.0` document over one row group. */
function vocabDoc(tokens, overrides = {}) {
  return {
    spec: VOCABULARY_SPEC,
    source: { href: './index.parquet', byte_length: INDEX_BYTES },
    scope: { levels: [0, 1, 2] },
    tokens: tokens.map((t) => (Array.isArray(t) ? t : [t, 0, 0])),
    ...overrides,
  };
}

/**
 * A geocoder over a range-mode catalog with NO prominent index -- the
 * configuration candidate C is for -- optionally declaring a vocabulary
 * sidecar served by a counted fake fetch.
 *
 * @param {object} opts
 * @param {object[]} opts.rows the rows the range index holds
 * @param {object|null} [opts.vocabulary] the sidecar document, or null to declare none
 * @param {number} [opts.vocabStatus] HTTP status the sidecar fetch answers with
 * @param {object} [opts.options] extra `GeocoderOptions`
 */
function makeGeocoder({ rows, vocabulary = null, vocabStatus = 200, options = {} }) {
  const { handle, rowsByStart } = makeRangeFixture(rows);
  const reads = [];
  setHyparquetModules(fakeHyparquet(rowsByStart, (start) => reads.push(start)));
  const fetches = [];
  const fetchImpl = async (url) => {
    fetches.push(url);
    if (vocabStatus !== 200) return { ok: false, status: vocabStatus };
    return { ok: true, status: 200, json: async () => vocabulary };
  };
  const geocoder = new Geocoder({
    indexUrl: 'https://example.org/gazetteer/collection.json',
    limit: 5,
    loadStrategy: 'range',
    fetch: fetchImpl,
    ...options,
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: rows.length,
        levels: [0, 1, 2],
        index: { url: './index.parquet', size: INDEX_BYTES },
        ...(vocabulary || vocabStatus !== 200 ? { vocabulary: { url: './vocab.json' } } : {}),
        boundaries: [],
        attribution: [],
      }),
      loadFullIndex: async () => {
        throw new Error('range mode: loadFullIndex must not be called');
      },
      openRangeIndex: async () => handle,
    },
  });
  return { geocoder, fetches, reads };
}

test('a typo resolves via the vocabulary sidecar on a range handle with no prominent index', async () => {
  const { geocoder, fetches } = makeGeocoder({
    rows: [rowFor('Brooklyn'), rowFor('Brookline')],
    vocabulary: vocabDoc(['brooklyn', 'brookline', 'bronx']),
  });
  await geocoder.load();
  assert.equal(geocoder.info.strategy, 'range');
  assert.equal(geocoder.info.prominent, undefined, 'the whole point: no prominent index to scan');
  // Nothing fetched on load(): the sidecar is lazy, on the first fuzzy NEED.
  assert.deepEqual(fetches, [], 'the vocabulary must not be fetched by load()');

  const results = await geocoder.search('brookln');
  assert.equal(fetches.length, 1, 'exactly one vocabulary fetch');
  assert.match(fetches[0], /\/gazetteer\/vocab\.json$/, 'a relative vocabulary.url is resolved against the manifest URL');
  assert.ok(results.length >= 1, 'the typo resolved to nothing');
  assert.equal(results[0].name, 'Brooklyn');
  assert.equal(results[0].rank.matchClass, 'fuzzy');
  assert.ok(results[0].rank.similarity > 0.9, `similarity was ${results[0].rank.similarity}`);

  // Amortized: a second typo pays no second fetch.
  await geocoder.search('brookln');
  assert.equal(fetches.length, 1, 'the vocabulary was re-fetched on a later query');
});

test('the rewrites are serial and stop at the first one that answers', async () => {
  // "brookln" scores 0.975 against both "brooklyn" and "brooklin" and
  // 0.956 against "brookline", so the tie is broken by published order
  // (the sort is stable) -- which is what makes this deterministic.
  //
  // Reads below are counted over `parquetReadObjects`, and the query's own
  // (unsuccessful) PREFIX search costs one of them before any rewrite:
  // these fixtures give the handle wide-open statistics, so every prefix
  // candidates the one row group. Hence "prefix + N rewrites".
  const answersFirst = makeGeocoder({
    rows: [rowFor('Brooklyn')],
    vocabulary: vocabDoc(['brooklyn', 'brooklin', 'brookline']),
  });
  await answersFirst.geocoder.load();
  let before = answersFirst.reads.length;
  const hit = await answersFirst.geocoder.search('brookln');
  assert.equal(hit[0].name, 'Brooklyn');
  assert.equal(answersFirst.reads.length - before, 2, 'prefix search + exactly one rewrite');
  clearHyparquetModules();

  // Same vocabulary, best candidate first but with no rows behind it: the
  // ladder goes on to the next one rather than giving up.
  const fallsThrough = makeGeocoder({
    rows: [rowFor('Brooklyn')],
    vocabulary: vocabDoc(['brooklin', 'brooklyn', 'brookline']),
  });
  await fallsThrough.geocoder.load();
  before = fallsThrough.reads.length;
  const hit2 = await fallsThrough.geocoder.search('brookln');
  assert.equal(hit2[0].name, 'Brooklyn');
  assert.equal(fallsThrough.reads.length - before, 3, 'prefix search + two rewrites');
  assert.equal(hit2[0].rank.similarity, 0.975, "the TOKEN's own similarity is what is reported");
});

test('a later token is not corrected: only the first token is fuzzed', async () => {
  const { geocoder } = makeGeocoder({
    rows: [rowFor('Forest Park')],
    vocabulary: vocabDoc(['forest', 'park']),
  });
  await geocoder.load();
  // "forest prak" -- the FIRST token is exact, so no rewrite can help, and
  // the documented limitation is that this stays unanswered.
  assert.deepEqual(await geocoder.search('forest prak'), []);
  // ...while a typo in the first token resolves.
  const [hit] = await geocoder.search('forst park');
  assert.equal(hit.name, 'Forest Park');
  assert.equal(hit.rank.matchClass, 'fuzzy');
});

test('empty, short and non-Latin queries: no crash, no requests', async () => {
  const { geocoder, fetches, reads } = makeGeocoder({
    rows: [rowFor('Brooklyn')],
    vocabulary: vocabDoc(['brooklyn']),
  });
  await geocoder.load();

  assert.deepEqual(await geocoder.search(''), [], 'an empty query');
  assert.deepEqual(await geocoder.search('bn'), [], 'below minQueryLength');
  assert.deepEqual(await geocoder.search('!!!'), [], 'nothing survives normalization');
  assert.equal(fetches.length, 0, 'a query that cannot be fuzzed must not fetch the vocabulary');

  // Non-Latin: long enough to be fuzzed, so the vocabulary IS fetched --
  // and nothing resembles it, so the answer is empty with no rewrite
  // search at all. (The one read is the query's own prefix search, which
  // every query pays; see the serial-rewrite test for why.)
  const readsBefore = reads.length;
  assert.deepEqual(await geocoder.search('東京都中央区'), []);
  assert.equal(fetches.length, 1);
  assert.equal(reads.length - readsBefore, 1, 'no token matched, so no rewritten search ran');
});

test('a 404 vocabulary: one warning, fuzzy silently absent, never retried', async () => {
  const { geocoder, fetches } = makeGeocoder({
    rows: [rowFor('Brooklyn')],
    vocabStatus: 404,
  });
  const warnings = [];
  geocoder.on('warning', (w) => warnings.push(w));
  await geocoder.load();

  assert.deepEqual(await geocoder.search('brookln'), [], "today's behavior: no fuzzy answer at all");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'VOCABULARY_FAILED');
  assert.match(warnings[0].context.vocabularyUrl, /vocab\.json$/);

  // Permanent: the second query neither re-fetches nor re-warns.
  assert.deepEqual(await geocoder.search('brookln'), []);
  assert.equal(fetches.length, 1, 'the failed vocabulary was re-fetched');
  assert.equal(warnings.length, 1, 'the warning was emitted twice');
});

test('no vocabulary declared: unchanged, and no fetch of any kind', async () => {
  const { geocoder, fetches } = makeGeocoder({ rows: [rowFor('Brooklyn')], vocabulary: null });
  const warnings = [];
  geocoder.on('warning', (w) => warnings.push(w));
  await geocoder.load();
  assert.deepEqual(await geocoder.search('brookln'), []);
  assert.deepEqual(fetches, []);
  assert.deepEqual(warnings, []);
  // The exact query still works, which is the invariant every branch here
  // must not disturb.
  const [hit] = await geocoder.search('brooklyn');
  assert.equal(hit.name, 'Brooklyn');
});

test('fuzzy: false disables the vocabulary path too', async () => {
  const { geocoder, fetches } = makeGeocoder({
    rows: [rowFor('Brooklyn')],
    vocabulary: vocabDoc(['brooklyn']),
    options: { fuzzy: false },
  });
  await geocoder.load();
  assert.deepEqual(await geocoder.search('brookln'), []);
  assert.deepEqual(fetches, [], 'fuzzy: false must not fetch a vocabulary');
});

test('a superseded search during the vocabulary fetch resolves to [] and issues no rewritten search', async () => {
  // The generation-check case. This area's history (task 14b) is exactly
  // why: `_fuzzyViaVocabulary` is the one fuzzy path that does I/O, so a
  // keystroke superseded mid-fetch would otherwise spend a fetch plus up
  // to three range searches on an answer nobody reads.
  const rows = [rowFor('Brooklyn')];
  const { handle, rowsByStart } = makeRangeFixture(rows);
  const reads = [];
  setHyparquetModules(fakeHyparquet(rowsByStart, (s) => reads.push(s)));
  let releaseVocab;
  let vocabFetches = 0;
  const vocabGate = new Promise((resolve) => {
    releaseVocab = resolve;
  });
  const geocoder = new Geocoder({
    indexUrl: 'https://example.org/gazetteer/collection.json',
    limit: 5,
    loadStrategy: 'range',
    fetch: async () => {
      vocabFetches++;
      await vocabGate;
      return { ok: true, status: 200, json: async () => vocabDoc(['brooklyn']) };
    },
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: 1,
        levels: [0, 1, 2],
        index: { url: './index.parquet', size: INDEX_BYTES },
        vocabulary: { url: './vocab.json' },
        boundaries: [],
        attribution: [],
      }),
      loadFullIndex: async () => {
        throw new Error('range mode');
      },
      openRangeIndex: async () => handle,
    },
  });
  await geocoder.load();

  const first = geocoder.search('brookln');
  await delay(5);
  // Supersede it. The second query is an exact prefix hit, so it needs no
  // vocabulary and resolves without touching the gate.
  const second = await geocoder.search('brooklyn');
  const readsAtRelease = reads.length;
  // Non-vacuous: the superseded query really did get as far as asking for
  // the vocabulary, so what follows is about the generation check and not
  // about a branch that never ran.
  assert.equal(vocabFetches, 1, 'the superseded query never reached the vocabulary fetch');
  releaseVocab();
  const superseded = await first;

  assert.deepEqual(superseded, [], 'a superseded search must resolve to [], never reject');
  assert.equal(second[0].name, 'Brooklyn');
  // The superseded query's own prefix search had already run before the
  // supersede; what must NOT happen is the rewritten search behind the
  // vocabulary fetch, which is everything after the gate opened.
  assert.equal(reads.length, readsAtRelease, 'a superseded query ran a rewritten search anyway');
});

/**
 * A geocoder whose vocabulary fetch is held open by a gate the test
 * releases, so two searches can be in flight against the SAME in-flight
 * fetch -- which is what the two tests below are about.
 */
function makeGatedVocabGeocoder(tokens = ['brooklyn']) {
  const rows = [rowFor('Brooklyn')];
  const { handle, rowsByStart } = makeRangeFixture(rows);
  setHyparquetModules(fakeHyparquet(rowsByStart));
  let releaseVocab;
  let fetches = 0;
  let started = 0;
  let signalled = 0;
  /** Every `init.signal` the fake fetch was handed, for identity assertions. */
  const signals = [];
  const vocabGate = new Promise((resolve) => {
    releaseVocab = resolve;
  });
  const geocoder = new Geocoder({
    indexUrl: 'https://example.org/gazetteer/collection.json',
    limit: 5,
    loadStrategy: 'range',
    // Honours `init.signal` exactly as a real `fetch` does -- which is
    // what makes the cross-talk test below a reproduction rather than a
    // shape. A fake that ignored the signal would pass either way.
    fetch: async (url, init) => {
      fetches++;
      if (init?.signal) {
        signalled++;
        signals.push(init.signal);
      }
      started++;
      const aborted = init?.signal
        ? new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
        : null;
      await (aborted ? Promise.race([vocabGate, aborted]) : vocabGate);
      return { ok: true, status: 200, json: async () => vocabDoc(tokens) };
    },
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: 1,
        levels: [0, 1, 2],
        index: { url: './index.parquet', size: INDEX_BYTES },
        vocabulary: { url: './vocab.json' },
        boundaries: [],
        attribution: [],
      }),
      loadFullIndex: async () => {
        throw new Error('range mode');
      },
      openRangeIndex: async () => handle,
    },
  });
  return { geocoder, release: () => releaseVocab(), counts: () => ({ fetches, started, signalled, signals }) };
}

test('concurrent fuzzy queries share ONE vocabulary fetch', async () => {
  const { geocoder, release, counts } = makeGatedVocabGeocoder();
  await geocoder.load();

  // Both in flight against the same un-settled fetch. (The second
  // supersedes the first -- that is search()'s contract -- but both reach
  // `_loadVocabulary`, which is the point: it is the SHARING that is under
  // test, not the supersede.)
  const a = geocoder.search('brookln');
  await delay(5);
  const b = geocoder.search('brooklnn');
  await delay(5);
  assert.equal(counts().fetches, 1, 'two concurrent fuzzy queries issued two vocabulary fetches');
  release();
  const [resA, resB] = await Promise.all([a, b]);
  assert.deepEqual(resA, [], 'the superseded query resolves to []');
  assert.equal(resB[0].name, 'Brooklyn');
  assert.equal(counts().fetches, 1, 'the vocabulary was fetched more than once in all');
});

test("one caller's abort during the shared fetch does not reject another caller's search", async () => {
  // Review round 1, Important. The shared fetch used to be started with
  // the FIRST caller's `AbortSignal` baked in, so one keystroke's
  // controller could reject a different, live keystroke's search --
  // reachable from ordinary one-controller-per-keystroke typeahead. The
  // fetch carries the GEOCODER's own signal instead (review finding I4 --
  // `close()` has to be able to abort it); each caller's own
  // `throwIfAborted()` is still what makes an abort its own business.
  const { geocoder, release, counts } = makeGatedVocabGeocoder();
  await geocoder.load();

  const controllerA = new AbortController();
  const a = geocoder.search('brookln', { signal: controllerA.signal });
  await delay(5);
  assert.equal(counts().fetches, 1, 'the first caller never started the shared fetch');
  assert.ok(
    counts().signals.every((signal) => signal !== controllerA.signal),
    "the shared vocabulary fetch must not carry a CALLER's AbortSignal",
  );

  const controllerB = new AbortController();
  const b = geocoder.search('brooklnn', { signal: controllerB.signal });
  await delay(5);
  assert.ok(
    counts().signals.every((signal) => signal !== controllerA.signal && signal !== controllerB.signal),
    "the shared vocabulary fetch must not carry a CALLER's AbortSignal",
  );

  controllerA.abort();
  release();

  // A is aborted AND superseded: `[]` either way, and never a rejection
  // that escapes to a caller who is still interested.
  await assert.doesNotReject(async () => {
    assert.deepEqual(await a, []);
  });
  const resB = await b;
  assert.equal(resB[0].name, 'Brooklyn', "a live caller's search was failed by another caller's abort");
  assert.equal(controllerB.signal.aborted, false, 'B was never aborted, so nothing may have rejected it');
});

test('a superseded search during the REWRITTEN range read resolves to [] as well', async () => {
  // The second generation check, behind the one the test above pins. The
  // rewritten search is a real range read, and on a live catalog it is the
  // slowest thing on this path -- so a keystroke can land during it, not
  // only during the (cached, usually instant) vocabulary fetch.
  const rows = [rowFor('Brooklyn')];
  const { handle, rowsByStart } = makeRangeFixture(rows);
  let reads = 0;
  let releaseRead;
  const readGate = new Promise((resolve) => {
    releaseRead = resolve;
  });
  setHyparquetModules({
    hyparquet: {
      parquetReadObjects: async ({ rowStart }) => {
        // The first read is the query's own prefix search; the rewrite is
        // what waits, so the test can supersede it mid-flight.
        if (reads++ > 0) await readGate;
        return rowsByStart[rowStart] ?? [];
      },
    },
    compressors: {},
  });
  const geocoder = new Geocoder({
    indexUrl: 'https://example.org/gazetteer/collection.json',
    limit: 5,
    loadStrategy: 'range',
    // Two candidates, the better-ranked one ("brooklin", tied at 0.975 and
    // published first) matching no row -- so if the generation check after
    // the rewritten read were missing, the loop would go on to read for
    // "brooklyn" and that third read is what this test counts.
    fetch: async () => ({ ok: true, status: 200, json: async () => vocabDoc(['brooklin', 'brooklyn']) }),
    __deps: {
      loadManifest: async () => ({
        spec: 'cnmw-index/1.0',
        source: 'test-gazetteer',
        index_version: 'v1',
        catalog_version: 'cv1',
        rows: 1,
        levels: [0, 1, 2],
        index: { url: './index.parquet', size: INDEX_BYTES },
        vocabulary: { url: './vocab.json' },
        boundaries: [],
        attribution: [],
      }),
      loadFullIndex: async () => {
        throw new Error('range mode');
      },
      openRangeIndex: async () => handle,
    },
  });
  await geocoder.load();

  const first = geocoder.search('brookln');
  await delay(5);
  assert.equal(reads, 2, 'the rewritten read never started; nothing is being superseded');
  geocoder._searchGeneration++; // a later keystroke, without racing a second real query
  releaseRead();
  assert.deepEqual(await first, [], 'a search superseded during its rewritten read must resolve to []');
  await delay(5);
  assert.equal(reads, 2, 'a superseded query went on to read for its next vocabulary candidate');
});

test('parseVocabulary refuses what it will not use', () => {
  const manifest = { index: { size: INDEX_BYTES } };
  assert.equal(parseVocabulary(vocabDoc(['a-token']), manifest).tokens.length, 1);
  assert.equal(parseVocabulary(vocabDoc(['a-token']), null).tokens.length, 1, 'no declared index size: not refused');

  assert.throws(() => parseVocabulary({ spec: 'cng-gazvocab/2.0', tokens: [['a', 0, 0]] }, manifest), /unsupported spec/);
  assert.throws(() => parseVocabulary('nope', manifest), /not a JSON object/);
  assert.throws(() => parseVocabulary(vocabDoc([]), manifest), /no usable tokens/);
  assert.throws(
    () => parseVocabulary(vocabDoc(['a-token'], { source: { byte_length: 17 } }), manifest),
    /republished/,
    'a vocabulary built against another build of the index is refused',
  );

  // Individually malformed entries are dropped, not fatal.
  const mixed = parseVocabulary(
    { spec: VOCABULARY_SPEC, tokens: [['good', 0, 1], ['bad'], [42, 0, 1], ['alsobad', 'x', 1], ['good2', 2, 2]] },
    null,
  );
  assert.deepEqual(mixed.tokens.map((t) => t.name_norm), ['good', 'good2']);
  assert.deepEqual(mixed.tokens[0], { name_norm: 'good', firstGroup: 0, lastGroup: 1 });
});

test('a STAC Collection declares the vocabulary as an asset role', async () => {
  const { normalizeStacGazetteerCollection } = await import('../src/index-loader.js');
  const manifest = normalizeStacGazetteerCollection(
    {
      id: 'c',
      stac_extensions: ['https://stac-extensions.github.io/gazetteer/v1.0.0/schema.json'],
      'gazetteer:levels': [0, 1, 2],
      assets: {
        names: { href: './names.parquet', roles: ['gazetteer-index'], 'table:row_count': 10 },
        vocab: { href: './names.gazvocab.json', roles: ['gazetteer-vocabulary'] },
      },
    },
    'https://example.org/cat/collection.json',
  );
  assert.deepEqual(manifest.vocabulary, { url: 'https://example.org/cat/names.gazvocab.json' });
});

test('review finding I4: close() during an in-flight vocabulary fetch aborts it and clears the vocabulary state', async () => {
  // `close()` is documented as "drops the in-memory index", and a
  // vocabulary is in-memory index-derived state (0.24 MiB on Bexar, 1.5 MiB
  // on St. Louis). Round 1 correctly removed the CALLER's signal from the
  // shared fetch and put nothing in its place, which left it uncancellable
  // by anything, `close()` included, resolving into `_vocab` afterwards.
  const { geocoder, release, counts } = makeGatedVocabGeocoder();
  await geocoder.load();

  const pending = geocoder.search('brookln');
  await delay(5);
  assert.equal(counts().fetches, 1, 'the vocabulary fetch never started, so there is nothing to abort');
  const [signal] = counts().signals;
  assert.ok(signal, 'the shared vocabulary fetch carries no signal at all, so close() cannot abort it');
  assert.equal(signal.aborted, false);

  geocoder.close();
  assert.equal(signal.aborted, true, 'close() did not abort the in-flight vocabulary fetch');

  // The fields are cleared, and the abort is not a rejection anyone sees:
  // the shared promise resolves `null` (the `AbortError` branch), so the
  // search in flight settles to `[]` rather than rejecting.
  assert.equal(geocoder._vocab, null);
  assert.equal(geocoder._vocabUrl, null);
  assert.equal(geocoder._vocabState, 'absent');
  assert.equal(geocoder._vocabPromise, null);

  release();
  await assert.doesNotReject(async () => {
    assert.deepEqual(await pending, []);
  });

  // And nothing the aborted load settled into wrote back over what
  // `close()` set -- a `'unloaded'` state here with a null URL would send
  // the next fuzzy query to fetch `null`.
  await delay(5);
  assert.equal(geocoder._vocabState, 'absent');
  assert.equal(geocoder._vocab, null);
  assert.equal(geocoder._vocabUrl, null);
});

test('review finding I4: close() after a vocabulary has loaded clears it', async () => {
  const { geocoder, release } = makeGatedVocabGeocoder();
  await geocoder.load();
  const pending = geocoder.search('brookln');
  release();
  const results = await pending;
  assert.equal(results[0].name, 'Brooklyn', 'the vocabulary path did not answer, so there is nothing resident to clear');
  assert.equal(geocoder._vocabState, 'ready');
  assert.ok(geocoder._vocab?.tokens.length > 0);

  geocoder.close();
  assert.equal(geocoder._vocab, null, 'close() left the vocabulary resident');
  assert.equal(geocoder._vocabState, 'absent');
  assert.equal(geocoder._vocabUrl, null);
  assert.equal(geocoder._vocabAbort, null);
});
