import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILT_IN_ALIAS_TABLES,
  DEFAULT_RANGE_ENCODING,
  resolveAliasTable,
  resolveRangeEncoding,
  resolvePostalPattern,
  resolveLabel,
  directionalTokens,
  foldTokens,
  expandAddressVariants,
  directionalVariants,
  relaxTrailingTokens,
  streetSuffixSet,
  splitTrailingSuffix,
  continuesWithSuffix,
  parseAddressQuery,
  parseRangeName,
  parseRangeRow,
  rangeCovers,
  effectiveRangeParity,
  candidateRangeLows,
  rangeFraction,
  interpolateInBbox,
  interpolatedName,
  extractPostal,
  looksLikeAddress,
} from '../src/index.js';

// Every function in address.js is pure, so this file needs no network, no
// hyparquet and no Geocoder. The behaviours each test pins are the five
// ranked fixes from the 1,600-case audit against the live St. Louis
// gazetteer (see test/address-harness.verify.mjs for the measurement
// itself); this file is what keeps each of them from silently regressing
// between runs of that harness, which is far too slow and too
// network-dependent to live in `npm test`.

const EN = resolveAliasTable(undefined);

test('resolveAliasTable: nothing declared falls back to the built-in table for en-US', () => {
  assert.equal(EN.locale, 'en-US');
  assert.equal(EN.declared, false);
  assert.equal(EN.folding.street_suffix.boulevard, 'blvd');
  assert.equal(EN.folding.honorific.saint, 'st');
  assert.deepEqual(EN.equivalences, []);
});

test('resolveAliasTable: an unknown locale yields an EMPTY table, not the US one', () => {
  // Folding "boulevard" to "blvd" against a Japanese gazetteer is a wrong
  // answer delivered confidently, not a graceful degradation.
  const ja = resolveAliasTable(undefined, { locale: 'ja-JP' });
  assert.equal(ja.locale, 'ja-JP');
  assert.deepEqual(ja.folding, {});
  assert.equal(foldTokens('1 chome boulevard', ja), '1 chome boulevard');
});

test('resolveAliasTable: a declared table wins OUTRIGHT and is never merged with the built-in one', () => {
  const table = resolveAliasTable({
    locale: 'fr-FR',
    folding: { street_type: { avenue: 'av', boulevard: 'bd' } },
    equivalences: [['saint', 'st']],
  });
  assert.equal(table.declared, true);
  assert.equal(table.locale, 'fr-FR');
  assert.equal(foldTokens('12 boulevard raspail', table), '12 bd raspail');
  // The built-in US mapping (boulevard -> blvd) must NOT survive alongside it.
  assert.equal(table.folding.street_suffix, undefined);
  assert.deepEqual(table.equivalences, [['saint', 'st']]);
});

test('resolveAliasTable: malformed equivalences entries are dropped, not thrown on', () => {
  const table = resolveAliasTable({ folding: {}, equivalences: [['a'], 'nope', ['mlk', 'martin luther king'], [1, 2]] });
  assert.deepEqual(table.equivalences, [['mlk', 'martin luther king']]);
});

test('foldTokens: a pure-digit token is never folded', () => {
  // "1" must not become anything, and a ZIP must survive a folding pass.
  assert.equal(foldTokens('1 saint louis avenue 63107', EN), '1 st louis ave 63107');
});

test('directionalTokens: abbreviations come first, long forms follow, deduped', () => {
  const toks = directionalTokens(EN.folding ? EN : { folding: {} });
  assert.equal(toks[0], 'n');
  assert.ok(toks.includes('north'));
  assert.equal(new Set(toks).size, toks.length);
  assert.deepEqual(directionalTokens({ folding: {} }), []);
});

test('expandAddressVariants: folds toward abbreviations AND unfolds toward spellings', () => {
  const v = expandAddressVariants('1040 mexico boulevard', EN);
  assert.equal(v[0], '1040 mexico boulevard'); // the query itself is always first
  assert.ok(v.includes('1040 mexico blvd'));

  // The reverse direction is what fixes the harness's `saint_variant`
  // perturbation: the index holds "4608 St Louis Ave", the user typed the
  // spelled-out form.
  const back = expandAddressVariants('4608 saint louis ave', EN);
  assert.ok(back.includes('4608 st louis ave'));
});

test('expandAddressVariants: declared equivalences apply in both directions, and combine with folding', () => {
  const table = resolveAliasTable({
    locale: 'en-US',
    folding: BUILT_IN_ALIAS_TABLES['en-US'].folding,
    equivalences: [['mlk', 'martin luther king']],
  });
  assert.ok(expandAddressVariants('mlk drive', table, { maxVariants: 8 }).includes('martin luther king dr'));
  assert.ok(expandAddressVariants('martin luther king dr', table, { maxVariants: 8 }).includes('mlk dr'));
});

test('expandAddressVariants: whole-token matching only -- "st" never fires inside "street"', () => {
  const table = resolveAliasTable({ folding: {}, equivalences: [['st', 'saint']] });
  const v = expandAddressVariants('street view ln', table, { maxVariants: 8 });
  assert.ok(!v.some((x) => x.includes('sainteet')), `substring substitution leaked: ${JSON.stringify(v)}`);
});

test('expandAddressVariants: respects maxVariants and never duplicates', () => {
  const v = expandAddressVariants('1 saint louis avenue', EN, { maxVariants: 2 });
  assert.equal(v.length, 2);
  assert.equal(new Set(v).size, v.length);
});

test('directionalVariants: adds a directional after the house number, or at the front', () => {
  assert.ok(directionalVariants('100 broadway', EN).includes('100 n broadway'));
  assert.ok(directionalVariants('skinker blvd', EN).includes('n skinker blvd'));
});

test('directionalVariants: a query that ALREADY carries one has it removed instead', () => {
  // One variant, not eight: the removal direction is cheap and symmetric.
  const v = directionalVariants('100 n broadway', EN);
  assert.deepEqual(v, ['100 broadway']);
});

test('directionalVariants: no directional group means no variants at all', () => {
  assert.deepEqual(directionalVariants('skinker blvd', { folding: {} }), []);
});

test('splitTrailingSuffix / continuesWithSuffix: a suffix retry is not a truncation', () => {
  assert.deepEqual(splitTrailingSuffix('olive blvd', EN), { stem: 'olive', suffix: 'blvd' });
  assert.equal(splitTrailingSuffix('olive', EN), null); // one token: nothing to split
  assert.equal(splitTrailingSuffix('blvd', EN), null); // a street called nothing

  const suffixes = streetSuffixSet(EN);
  // THE regression this guards: dropping the suffix and prefix-matching
  // the stem returns Olivette, a municipality seven miles away, as the
  // answer to a street query. Requiring a suffix token after the stem
  // keeps the streets and rejects it.
  assert.equal(continuesWithSuffix('olive st', 'olive', suffixes), true);
  assert.equal(continuesWithSuffix('olive blvd', 'olive', suffixes), true);
  assert.equal(continuesWithSuffix('olivette', 'olive', suffixes), false);
  assert.equal(continuesWithSuffix('olive garden italian restaurant', 'olive', suffixes), false);
});

test('relaxTrailingTokens: longest stem first, and never below the floor', () => {
  // "fox" is NOT in the list: a 3-character stem is below `minChars`.
  assert.deepEqual(relaxTrailingTokens('fox theatre st louis'), ['fox theatre st', 'fox theatre']);
  // "63116 zip" -> "63116" is the whole point of the single-token tail.
  assert.deepEqual(relaxTrailingTokens('63116 zip'), ['63116']);
  // A short first token is not worth relaxing to: whatever sorts first is
  // worse than no answer.
  assert.deepEqual(relaxTrailingTokens('ab cd'), []);
});

test('parseAddressQuery: splits a leading house number, or reports none', () => {
  assert.deepEqual(parseAddressQuery('2108 blair ave'), { number: 2108, numberText: '2108', rest: 'blair ave' });
  assert.equal(parseAddressQuery('blair ave'), null);
  assert.equal(parseAddressQuery('63116'), null); // a bare number is not an address query
});

test('resolveRangeEncoding: defaults are measured, and a declaration MERGES over them', () => {
  const d = resolveRangeEncoding(undefined);
  assert.equal(d.declared, false);
  assert.equal(d.pattern, 'low-high-prefix');
  assert.equal(d.separator, '-');
  assert.equal(d.max_span, DEFAULT_RANGE_ENCODING.max_span);

  // Declaring only max_span must not lose the default separator -- unlike
  // the alias table, these fields are independent facts about the data.
  const partial = resolveRangeEncoding({ max_span: 1298 });
  assert.equal(partial.declared, true);
  assert.equal(partial.max_span, 1298);
  assert.equal(partial.separator, '-');
  assert.equal(partial.pattern, 'low-high-prefix');
});

test('parseRangeName: the textual low-high-prefix form, with a declared separator', () => {
  const enc = resolveRangeEncoding(undefined);
  assert.deepEqual(parseRangeName('2106-2110 blair ave st louis mo 63106', enc), {
    low: 2106,
    high: 2110,
    rest: 'blair ave st louis mo 63106',
  });
  assert.equal(parseRangeName('2106 blair ave', enc), null); // not a range row
  const slash = resolveRangeEncoding({ separator: '/' });
  assert.deepEqual(parseRangeName('10/18 rue de la paix', slash), { low: 10, high: 18, rest: 'rue de la paix' });
  // A separator with regex meaning must be escaped, not interpreted.
  const dot = resolveRangeEncoding({ separator: '.' });
  assert.equal(parseRangeName('2106x2110 blair ave', dot), null);
});

test('parseRangeRow: structured columns win over the textual form, and say so', () => {
  const enc = resolveRangeEncoding({ columns: { low: 'addr_low', high: 'addr_high', parity: 'addr_parity' } });
  const structured = parseRangeRow(
    { name_norm: '2106-2110 blair ave st louis mo 63106', addr_low: 2106n, addr_high: 2110n, addr_parity: 'even' },
    enc,
  );
  assert.equal(structured.low, 2106); // BigInt from parquet INT64, coerced
  assert.equal(structured.high, 2110);
  assert.equal(structured.parity, 'even');
  assert.equal(structured.structured, true);
  assert.equal(structured.rest, 'blair ave st louis mo 63106');

  // Declared columns that the row does not actually carry fall back to
  // the text rather than returning nothing.
  const fallback = parseRangeRow({ name_norm: '2106-2110 blair ave' }, enc);
  assert.equal(fallback.structured, false);
  assert.equal(fallback.low, 2106);
});

test('rangeCovers: parity is preserved by default, and a row can overrule the declaration', () => {
  const r = { low: 2106, high: 2110 };
  assert.equal(rangeCovers(r, 2108), true);
  assert.equal(rangeCovers(r, 2107), false); // odd number, even-side range
  assert.equal(rangeCovers(r, 2112), false); // outside
  assert.equal(rangeCovers(r, 2107, 'mixed'), true);
  assert.equal(rangeCovers(r, 2107, 'unknown'), true);
  // A row whose own low/high disagree on parity is evidence about itself.
  assert.equal(rangeCovers({ low: 2106, high: 2111 }, 2107), true);
  // A reversed row (high < low, which the real data contains) still works.
  assert.equal(rangeCovers({ low: 2110, high: 2106 }, 2108), true);
});

test('rangeCovers: an explicit even/odd row parity is enforced, not ignored', () => {
  // The gazetteer extension's `addr_parity` column takes "even", "odd" or
  // "mixed" per row, overruling the Collection-level `parity` for that
  // row. An "even" row holds even numbers only -- whatever the catalog
  // declared, including nothing at all.
  const even = { low: 2106, high: 2110, parity: 'even' };
  assert.equal(rangeCovers(even, 2108), true);
  assert.equal(rangeCovers(even, 2107, 'mixed'), false);
  assert.equal(rangeCovers(even, 2107, 'unknown'), false);
  assert.equal(rangeCovers(even, 2107, 'preserved'), false);
  assert.equal(rangeCovers(even, 2112, 'mixed'), false); // still outside

  const odd = { low: 2105, high: 2109, parity: 'odd' };
  assert.equal(rangeCovers(odd, 2107), true);
  assert.equal(rangeCovers(odd, 2108, 'mixed'), false);
  assert.equal(rangeCovers(odd, 2108, 'unknown'), false);
  assert.equal(rangeCovers(odd, 2108, 'preserved'), false);
  assert.equal(rangeCovers(odd, 2111, 'mixed'), false); // still outside

  // An explicit row parity is read as the publisher's own statement about
  // that row, so it also wins over the low/high heuristic -- which exists
  // only to infer a parity no row stated.
  assert.equal(rangeCovers({ low: 2106, high: 2111, parity: 'even' }, 2107), false);
  assert.equal(rangeCovers({ low: 2106, high: 2111, parity: 'odd' }, 2108), false);
});

test('rangeCovers: a mixed row skips the check, overruling a preserved declaration', () => {
  const mixed = { low: 2106, high: 2110, parity: 'mixed' };
  assert.equal(rangeCovers(mixed, 2107, 'preserved'), true);
  assert.equal(rangeCovers(mixed, 2108, 'preserved'), true);
  assert.equal(rangeCovers(mixed, 2111, 'preserved'), false); // still outside
  // An unrecognized row value is not a licence to invent a rule: it is
  // read as "the row says nothing useful", i.e. no parity test.
  assert.equal(rangeCovers({ low: 2106, high: 2110, parity: 'unknown' }, 2107, 'preserved'), true);
});

test('rangeCovers: precedence runs both ways -- row stricter and row looser', () => {
  // Row stricter than the declaration.
  assert.equal(rangeCovers({ low: 100, high: 110, parity: 'even' }, 103, 'mixed'), false);
  // Row looser than the declaration.
  assert.equal(rangeCovers({ low: 100, high: 110, parity: 'mixed' }, 103, 'preserved'), true);
  // No row value: the declaration is what is left to go on.
  assert.equal(rangeCovers({ low: 100, high: 110 }, 103, 'preserved'), false);
  assert.equal(rangeCovers({ low: 100, high: 110 }, 103, 'mixed'), true);
});

test('effectiveRangeParity: the row wins, and "no test" collapses to mixed', () => {
  // The row's own statement, whatever the catalog said.
  assert.equal(effectiveRangeParity({ parity: 'even' }, 'mixed'), 'even');
  assert.equal(effectiveRangeParity({ parity: 'odd' }, 'preserved'), 'odd');
  assert.equal(effectiveRangeParity({ parity: 'mixed' }, 'preserved'), 'mixed');
  // 'unknown' and anything undefined mean "no parity test".
  assert.equal(effectiveRangeParity({ parity: 'unknown' }, 'preserved'), 'mixed');
  assert.equal(effectiveRangeParity({ parity: 'sideways' }, 'preserved'), 'mixed');
  // No row value: the declaration, normalized the same way.
  assert.equal(effectiveRangeParity({}, 'preserved'), 'preserved');
  assert.equal(effectiveRangeParity({ parity: null }, 'preserved'), 'preserved');
  assert.equal(effectiveRangeParity({}, 'unknown'), 'mixed');
  assert.equal(effectiveRangeParity({}), 'preserved');
  // These four values are what the interpolation `step` reads: 'even',
  // 'odd' and a same-parity 'preserved' run step by 2, 'mixed' by 1.
  assert.equal(effectiveRangeParity({ parity: 'even' }, 'unknown'), 'even');
});

test('effectiveRangeParity: values are compared trimmed and case-folded', () => {
  // A miscased or padded value must not silently disable the parity test
  // -- that is the same silent-no-op class the row/collection fix closed.
  assert.equal(effectiveRangeParity({ parity: 'EVEN' }, 'mixed'), 'even');
  assert.equal(effectiveRangeParity({ parity: ' odd ' }, 'preserved'), 'odd');
  assert.equal(effectiveRangeParity({ parity: 'Mixed' }, 'preserved'), 'mixed');
  assert.equal(effectiveRangeParity({}, ' Preserved '), 'preserved');
  assert.equal(effectiveRangeParity({}, 'ODD'), 'odd');
  // Garbage is still garbage after folding: no parity test.
  assert.equal(effectiveRangeParity({ parity: 'sideways' }, 'even'), 'mixed');
  assert.equal(rangeCovers({ low: 2106, high: 2110, parity: 'EVEN' }, 2107, 'mixed'), false);
  assert.equal(rangeCovers({ low: 2105, high: 2109, parity: ' odd ' }, 2106, 'mixed'), false);
});

test('effectiveRangeParity: a blank row value falls to the collection declaration', () => {
  // Blank (or whitespace-only, which trims to blank) means the row states
  // nothing, so the collection-level declaration applies -- unlike an
  // unrecognized NON-empty value, which means no parity test at all.
  assert.equal(effectiveRangeParity({ parity: '' }, 'even'), 'even');
  assert.equal(effectiveRangeParity({ parity: '   ' }, 'odd'), 'odd');
  assert.equal(effectiveRangeParity({ parity: '' }, 'preserved'), 'preserved');
  assert.equal(effectiveRangeParity({ parity: '' }), 'preserved');
});

test('candidateRangeLows: nearest first, same parity first, bounded by maxSpan', () => {
  const lows = candidateRangeLows(2108, { maxSpan: 6 });
  assert.deepEqual(lows.slice(0, 4), [2108, 2106, 2104, 2102]);
  // Opposite parity follows rather than being dropped: mixed-parity rows
  // are rare but real, and never probing for them makes those addresses
  // unanswerable.
  assert.ok(lows.includes(2107));
  assert.ok(lows.every((l) => l <= 2108 && l >= 2102));
  // Never below 1.
  assert.ok(candidateRangeLows(3, { maxSpan: 100 }).every((l) => l >= 1));
});

test('rangeFraction: clamped to 0..1, and a single-number range is its own midpoint', () => {
  assert.equal(rangeFraction(2106, 2106, 2110), 0);
  assert.equal(rangeFraction(2108, 2106, 2110), 0.5);
  assert.equal(rangeFraction(2110, 2106, 2110), 1);
  assert.equal(rangeFraction(4000, 2106, 2110), 1);
  assert.equal(rangeFraction(2106, 2106, 2106), 0.5); // no 0/0
});

test('interpolateInBbox: walks the bbox long axis, and sizes the output to one parcel', () => {
  // A wide, short bbox: the street runs east-west.
  const wide = { xmin: -90.2, ymin: 38.6, xmax: -90.1, ymax: 38.6002 };
  const mid = interpolateInBbox(wide, 0.5, { count: 3 });
  assert.ok(Math.abs(mid.lon - -90.15) < 1e-9);
  assert.ok(Math.abs(mid.lat - 38.6001) < 1e-9);
  // One third of the run's width, not the whole run.
  assert.ok(Math.abs(mid.bbox[2] - mid.bbox[0] - 0.1 / 3) < 1e-9);

  // A tall, narrow bbox: north-south.
  const tall = interpolateInBbox({ xmin: -90.2, ymin: 38.6, xmax: -90.1998, ymax: 38.7 }, 0.25, { count: 1 });
  assert.ok(Math.abs(tall.lat - 38.625) < 1e-9);

  // Both input shapes the index publishes.
  assert.deepEqual(interpolateInBbox([0, 0, 10, 1], 0.5).lon, 5);
  assert.equal(interpolateInBbox({ xmin: NaN, ymin: 0, xmax: 1, ymax: 1 }, 0.5), null);
  assert.equal(interpolateInBbox(null, 0.5), null);
});

test('interpolatedName: rewrites the display name, keeping the catalog casing', () => {
  const enc = resolveRangeEncoding(undefined);
  assert.equal(
    interpolatedName('2106-2110 Blair Ave, St. Louis, MO 63106', 2108, enc),
    '2108 Blair Ave, St. Louis, MO 63106',
  );
  // A display name that does not carry the range falls back to prefixing.
  assert.equal(interpolatedName('Blair Ave', 2108, enc), '2108 Blair Ave');
});

test('resolvePostalPattern: nothing declared means NO pattern, never a guessed one', () => {
  // The bug this exists to prevent: a hardcoded `/\b(78\d{3})\b/` (a San
  // Antonio ZIP prefix) left behind in a St. Louis deployment, silently
  // reporting no postal code for every St. Louis address.
  assert.equal(resolvePostalPattern(undefined), null);
  assert.equal(resolvePostalPattern(''), null);
  assert.equal(resolvePostalPattern('[unclosed'), null); // unparseable == undeclared
  assert.equal(extractPostal(null, '2108 Blair Ave, St. Louis, MO 63106'), null);

  const us = resolvePostalPattern('\\b(\\d{5})(?:-\\d{4})?\\b');
  assert.equal(extractPostal(us, '2108 Blair Ave, St. Louis, MO 63106'), '63106');
  assert.equal(extractPostal(us, 'no code here', 'St. Louis, MO 63110'), '63110'); // first match across texts
  const nl = resolvePostalPattern('\\b(\\d{4}\\s?[A-Z]{2})\\b');
  assert.equal(extractPostal(nl, 'Dam 1, 1012 JS Amsterdam'), '1012 JS');
});

test('extractPostal: a global pattern does not carry lastIndex between probes', () => {
  const g = resolvePostalPattern('\\b\\d{5}\\b');
  g.lastIndex = 0;
  const re = new RegExp(g.source, 'g');
  assert.equal(extractPostal(re, 'a 63106'), '63106');
  assert.equal(extractPostal(re, 'a 63106'), '63106'); // not null on the second call
});

test('resolveLabel: catalog-declared labels, with language fallback, else the raw class', () => {
  const labels = {
    default_language: 'en',
    classes: { address: { en: 'Address', es: 'Dirección' }, street: 'Street' },
    levels: { 0: { en: 'Municipality' } },
  };
  assert.equal(resolveLabel(labels, { class: 'address' }), 'Address');
  assert.equal(resolveLabel(labels, { class: 'address' }, { language: 'es' }), 'Dirección');
  assert.equal(resolveLabel(labels, { class: 'street' }), 'Street'); // a plain string is a label too
  assert.equal(resolveLabel(labels, { class: 'address' }, { language: 'de' }), 'Address'); // falls back to default_language
  assert.equal(resolveLabel(labels, { class: 'ward', level: 0 }), 'Municipality'); // class miss -> level
  // Nothing declared: the raw class, never a label invented here.
  assert.equal(resolveLabel(undefined, { class: 'historic_district' }), 'historic_district');
  assert.equal(resolveLabel({}, { class: 'poi' }), 'poi');
  assert.equal(resolveLabel(undefined, { level: 2 }), undefined);
});

test('looksLikeAddress: driven by the table, not a hardcoded list of English street types', () => {
  assert.equal(looksLikeAddress('2108 blair ave', EN), true);
  assert.equal(looksLikeAddress('olive blvd', EN), true);
  assert.equal(looksLikeAddress('forest park', EN), false);
  // Against a table with no street_suffix group there is nothing to test
  // with, so it reports false rather than guessing in English.
  assert.equal(looksLikeAddress('olive blvd', { folding: {} }), false);
  assert.equal(looksLikeAddress('2108 blair ave', { folding: {} }), true); // the number is language-neutral
});
