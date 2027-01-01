// @cngeo/geocoder-core -- address matching primitives.
//
// Pure functions only: no network, no hyparquet, no `Geocoder` state. Every
// one of them is driven by *declared catalog metadata* where the gazetteer
// declares it (the `gazetteer:range_encoding` / `gazetteer:aliases` /
// `gazetteer:postal_pattern` / `gazetteer:labels` fields proposed for
// `stac-gazetteer` v1.1.0), and falls back to a documented heuristic where
// it does not -- so the same code works against the gazetteers published
// today, which declare none of it.
//
// **Why this module exists at all.** Until 0.5.0 this package was
// place-name/boundary lookup only ("no street addresses, ever"). A
// gazetteer that publishes street addresses -- the St. Louis and Bexar
// County instances both do, at `level: 3` / `class: "address"` -- makes
// that scope note false for its data, and a client that only does prefix
// search answers badly on it. The measured gap, against the 786,159-row
// St. Louis gazetteer over a 1,600-case harness: exact address strings
// resolved 100% of the time, but a house number that falls *inside* a
// parcel range row ("2108 Blair Ave", where the index holds
// "2106-2110 Blair Ave") resolved 3% of the time. See
// `test/address-harness.verify.mjs`.
//
// Everything here is exported from the package index, because a host that
// wants to build its own matching ladder should not have to re-derive the
// parsing.

/**
 * The built-in token-folding tables, by locale. Used **only** when the
 * catalog declares no `gazetteer:aliases` of its own -- a declared table
 * always wins outright (never merged), because a publisher that bothered
 * to declare one knows its own data's conventions better than this file
 * does, and a silent merge would reintroduce exactly the US-centric
 * assumptions the declaration exists to remove.
 *
 * `street_suffix` and `directional` are the USPS Publication 28 standard
 * abbreviations, trimmed to the forms that actually appear in published
 * gazetteers. `honorific` is the small set of name prefixes that are
 * spelled both ways in real address data ("Saint Louis Ave" and
 * "St Louis Ave" are the same street, and only one of them is in the
 * index).
 *
 * Folding is always *toward the abbreviation*, because that is what
 * published US address data overwhelmingly stores. A query is expanded in
 * both directions anyway (see `expandAddressVariants`), so the direction
 * here is a convention, not a limitation.
 * @type {Readonly<Record<string, { locale: string, folding: Record<string, Record<string, string>> }>>}
 */
export const BUILT_IN_ALIAS_TABLES = Object.freeze({
  'en-US': Object.freeze({
    locale: 'en-US',
    folding: Object.freeze({
      street_suffix: Object.freeze({
        alley: 'aly',
        avenue: 'ave',
        boulevard: 'blvd',
        circle: 'cir',
        court: 'ct',
        cove: 'cv',
        crossing: 'xing',
        drive: 'dr',
        expressway: 'expy',
        freeway: 'fwy',
        heights: 'hts',
        highway: 'hwy',
        junction: 'jct',
        lane: 'ln',
        parkway: 'pkwy',
        place: 'pl',
        plaza: 'plz',
        point: 'pt',
        ridge: 'rdg',
        road: 'rd',
        route: 'rte',
        square: 'sq',
        street: 'st',
        terrace: 'ter',
        trace: 'trce',
        trail: 'trl',
        turnpike: 'tpke',
      }),
      directional: Object.freeze({
        north: 'n',
        south: 's',
        east: 'e',
        west: 'w',
        northeast: 'ne',
        northwest: 'nw',
        southeast: 'se',
        southwest: 'sw',
      }),
      honorific: Object.freeze({
        saint: 'st',
        sainte: 'ste',
        mount: 'mt',
        fort: 'ft',
        doctor: 'dr',
      }),
    }),
  }),
});

/**
 * The directional tokens a client may add to or remove from a query when
 * the plain form found nothing ("skinker blvd" -> "s skinker blvd"). Read
 * off whichever alias table is in force, so a catalog that declares its
 * own `directional` group gets *its* tokens, not these.
 * @param {{ folding?: Record<string, Record<string, string>> }} [table]
 * @returns {string[]} the abbreviated forms, deduped, in declaration order
 */
export function directionalTokens(table) {
  const group = table?.folding?.directional;
  if (!group) return [];
  const out = [];
  for (const [long, short] of Object.entries(group)) {
    for (const tok of [short, long]) {
      if (typeof tok === 'string' && tok && !out.includes(tok)) out.push(tok);
    }
  }
  // Abbreviations first: an index that stores directionals at all stores
  // them abbreviated far more often than spelled out, so trying "n" before
  // "north" finds the common case in the first probe.
  return out;
}

/**
 * Resolve the alias table in force for a loaded gazetteer.
 *
 * A catalog's own `gazetteer:aliases` wins outright. Its `folding` groups
 * are free-form -- a client applies every group's mappings as plain token
 * folding whether or not it recognizes the group name -- with one
 * exception a client *does* read by name: `directional`, which also drives
 * the directional-prefix retry (`directionalTokens`).
 *
 * `equivalences` is the symmetric half: `[["mlk", "martin luther king"]]`
 * declares two spellings of the same thing, in both directions, where
 * `folding` is one-way. Multi-token sides are supported.
 *
 * With nothing declared, the built-in table for `locale` (default
 * `'en-US'`) is used. An unknown locale yields an **empty** table rather
 * than the US one: folding "boulevard" to "blvd" against a French or
 * Japanese gazetteer is not a graceful degradation, it is a wrong answer
 * delivered confidently.
 * @param {Record<string, unknown>} [declared] the `gazetteer:aliases` value, when the catalog declares one
 * @param {{ locale?: string }} [options]
 * @returns {{ locale: string, folding: Record<string, Record<string, string>>, equivalences: string[][], declared: boolean }}
 */
export function resolveAliasTable(declared, options = {}) {
  if (declared && typeof declared === 'object' && (declared.folding || declared.equivalences)) {
    return {
      locale: typeof declared.locale === 'string' ? declared.locale : (options.locale ?? 'und'),
      folding: /** @type {Record<string, Record<string, string>>} */ (declared.folding ?? {}),
      equivalences: normalizeEquivalences(declared.equivalences),
      declared: true,
    };
  }
  const locale = options.locale ?? 'en-US';
  const builtIn = BUILT_IN_ALIAS_TABLES[locale];
  return {
    locale,
    folding: builtIn ? builtIn.folding : {},
    equivalences: [],
    declared: false,
  };
}

/** @param {unknown} raw @returns {string[][]} */
function normalizeEquivalences(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const members = pair.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim());
    if (members.length >= 2) out.push(members);
  }
  return out;
}

/** Flatten every folding group into one `from -> to` map. */
function flatFolding(table) {
  const flat = new Map();
  for (const group of Object.values(table?.folding ?? {})) {
    if (!group || typeof group !== 'object') continue;
    for (const [from, to] of Object.entries(group)) {
      if (typeof from === 'string' && typeof to === 'string' && from && to) flat.set(from, to);
    }
  }
  return flat;
}

/**
 * Fold a normalized string's tokens through the alias table.
 *
 * A token that is a pure run of digits is never folded -- it is a house
 * number, a ZIP code or an ordinal stem, and no alias table has anything
 * true to say about it.
 * @param {string} norm an already-normalized query (see `normalizeName` in `@cngeo/spec`)
 * @param {{ folding?: Record<string, Record<string, string>> }} table
 * @returns {string}
 */
export function foldTokens(norm, table) {
  if (!norm) return '';
  const flat = flatFolding(table);
  if (flat.size === 0) return norm;
  return norm
    .split(' ')
    .map((tok) => (/^\d+$/.test(tok) ? tok : flat.get(tok) ?? tok))
    .join(' ');
}

/** Unfold: every token that is a known abbreviation, spelled out again. */
function unfoldTokens(norm, table) {
  const reverse = new Map();
  for (const [from, to] of flatFolding(table)) {
    // First spelling wins: `dr` is both `drive` and `doctor`, and `drive`
    // is the one an address query means ~always.
    if (!reverse.has(to)) reverse.set(to, from);
  }
  if (reverse.size === 0) return norm;
  return norm
    .split(' ')
    .map((tok) => (/^\d+$/.test(tok) ? tok : reverse.get(tok) ?? tok))
    .join(' ');
}

/** Apply `equivalences` substitutions, one per produced variant. */
function equivalenceVariants(norm, table) {
  const out = [];
  for (const members of table?.equivalences ?? []) {
    for (const from of members) {
      if (!hasPhrase(norm, from)) continue;
      for (const to of members) {
        if (to === from) continue;
        const swapped = replacePhrase(norm, from, to);
        if (swapped !== norm) out.push(swapped);
      }
    }
  }
  return out;
}

/** Whole-token phrase test (so "st" never matches inside "street"). */
function hasPhrase(norm, phrase) {
  const hay = ` ${norm} `;
  return hay.includes(` ${phrase} `);
}

function replacePhrase(norm, from, to) {
  const hay = ` ${norm} `;
  return hay.split(` ${from} `).join(` ${to} `).trim().replace(/\s+/g, ' ');
}

/**
 * The ordered list of normalized prefixes to try for one query, cheapest
 * and most likely first.
 *
 * 1. The query as normalized.
 * 2. Folded toward abbreviations ("1040 mexico boulevard" -> "1040 mexico blvd").
 * 3. Unfolded toward spellings ("4608 st louis ave" -> "4608 saint louis ave").
 * 4. Declared `equivalences`, applied one at a time.
 *
 * Deduped, order preserved, capped at `maxVariants` (default 6). The first
 * entry is always the query itself, so a caller can treat `variants[0]` as
 * "what the user actually typed, normalized".
 * @param {string} norm
 * @param {{ folding?: Record<string, Record<string, string>>, equivalences?: string[][] }} table
 * @param {{ maxVariants?: number }} [options]
 * @returns {string[]}
 */
export function expandAddressVariants(norm, table, options = {}) {
  if (!norm) return [];
  const maxVariants = options.maxVariants ?? 6;
  const out = [norm];
  const push = (v) => {
    if (v && !out.includes(v) && out.length < maxVariants) out.push(v);
  };
  push(foldTokens(norm, table));
  push(unfoldTokens(norm, table));
  for (const v of equivalenceVariants(norm, table)) push(v);
  // Equivalences are worth combining with folding once: "4608 saint louis
  // avenue" needs both the honorific swap and the suffix fold to reach
  // "4608 st louis ave".
  for (const v of equivalenceVariants(foldTokens(norm, table), table)) push(v);
  return out;
}

/**
 * Variants with a directional token added before, or removed from, the
 * street name -- the fix for "skinker blvd" when the index only holds
 * "S Skinker Blvd".
 *
 * Added *after* the house number when there is one ("100 broadway" ->
 * "100 n broadway"), at the front otherwise ("skinker blvd" ->
 * "n skinker blvd"). The removal direction is cheap and symmetric: a
 * leading directional is simply dropped.
 * @param {string} norm
 * @param {{ folding?: Record<string, Record<string, string>> }} table
 * @param {{ maxVariants?: number }} [options]
 * @returns {string[]}
 */
export function directionalVariants(norm, table, options = {}) {
  const maxVariants = options.maxVariants ?? 8;
  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];
  const dirs = directionalTokens(table);
  if (dirs.length === 0) return [];

  const out = [];
  const push = (v) => {
    if (v && v !== norm && !out.includes(v) && out.length < maxVariants) out.push(v);
  };

  const leadsWithNumber = /^\d+$/.test(tokens[0]);
  const at = leadsWithNumber ? 1 : 0;

  // Removal first: it is one variant, not `dirs.length` of them, and a
  // query that carries a directional the index does not is as common as
  // the reverse.
  if (dirs.includes(tokens[at])) {
    push([...tokens.slice(0, at), ...tokens.slice(at + 1)].join(' '));
  } else {
    for (const dir of dirs) {
      push([...tokens.slice(0, at), dir, ...tokens.slice(at)].join(' '));
    }
  }
  return out;
}

/**
 * Every street-suffix token the alias table knows, long and short forms
 * together. Used to tell a suffix retry from a blind truncation.
 * @param {{ folding?: Record<string, Record<string, string>> }} [table]
 * @returns {Set<string>}
 */
export function streetSuffixSet(table) {
  const out = new Set();
  for (const [from, to] of Object.entries(table?.folding?.street_suffix ?? {})) {
    if (typeof from === 'string') out.add(from);
    if (typeof to === 'string') out.add(to);
  }
  return out;
}

/**
 * Split a trailing street suffix off a query: `"olive blvd"` ->
 * `{ stem: 'olive', suffix: 'blvd' }`.
 *
 * `null` when the query does not end in one, or when the stem would be
 * empty (`"blvd"` alone is not a street called nothing).
 * @param {string} norm
 * @param {{ folding?: Record<string, Record<string, string>> }} table
 * @returns {{ stem: string, suffix: string } | null}
 */
export function splitTrailingSuffix(norm, table) {
  const tokens = (norm ?? '').split(' ').filter(Boolean);
  if (tokens.length < 2) return null;
  const suffixes = streetSuffixSet(table);
  const last = tokens[tokens.length - 1];
  if (!suffixes.has(last)) return null;
  return { stem: tokens.slice(0, -1).join(' '), suffix: last };
}

/**
 * Does `nameNorm` continue `stem` with a *different* street suffix?
 *
 * This is the whole difference between a suffix retry and a truncation.
 * "olive blvd" relaxed by dropping its last token becomes the prefix
 * `"olive"`, which matches **Olivette** -- a municipality seven miles
 * away, returned confidently as the answer to a street query. Requiring
 * the stem to be followed by a space and then a known suffix token keeps
 * "Olive St" and "Olive Blvd" and rejects "Olivette", with one probe and
 * no extra reads.
 * @param {string} nameNorm
 * @param {string} stem
 * @param {Set<string>} suffixes
 * @returns {boolean}
 */
export function continuesWithSuffix(nameNorm, stem, suffixes) {
  if (typeof nameNorm !== 'string') return false;
  const head = `${stem} `;
  if (!nameNorm.startsWith(head)) return false;
  const next = nameNorm.slice(head.length).split(' ')[0];
  return suffixes.has(next);
}

/**
 * Progressively shorter prefixes of a query, longest first: the
 * "did-you-mean" relaxation.
 *
 * "fox theatre st louis" is a real query against a St. Louis gazetteer
 * whose row is named "Fox Theatre" -- the trailing city tokens are the
 * user telling the search box where they are, and they make the prefix
 * match fail. Dropping trailing tokens one at a time finds it. So does
 * dropping a street suffix the index spells differently
 * ("cherokee st antique row" -> "cherokee st").
 *
 * Never shortens below `minTokens` (default 2) or `minChars` (default 4):
 * below that the "match" is whatever happens to sort first, which is worse
 * than no answer.
 * @param {string} norm
 * @param {{ minTokens?: number, minChars?: number }} [options]
 * @returns {string[]}
 */
export function relaxTrailingTokens(norm, options = {}) {
  const minTokens = options.minTokens ?? 2;
  const minChars = options.minChars ?? 4;
  const tokens = norm.split(' ').filter(Boolean);
  const out = [];
  for (let n = tokens.length - 1; n >= minTokens; n--) {
    const candidate = tokens.slice(0, n).join(' ');
    if (candidate.length >= minChars) out.push(candidate);
  }
  // A one-token query is never relaxed, but a two-token one whose first
  // token is long enough is: "63116 zip" -> "63116" is the whole point.
  if (minTokens > 1 && tokens.length >= 2) {
    const head = tokens[0];
    if (head.length >= minChars && !out.includes(head)) out.push(head);
  }
  return out;
}

/**
 * Split a leading house number off a normalized query.
 * @param {string} norm
 * @returns {{ number: number, numberText: string, rest: string } | null} `null` when the query does not start with a number
 */
export function parseAddressQuery(norm) {
  const m = /^(\d+)\s+(.+)$/.exec(norm ?? '');
  if (!m) return null;
  const number = Number.parseInt(m[1], 10);
  if (!Number.isSafeInteger(number)) return null;
  return { number, numberText: m[1], rest: m[2] };
}

/**
 * The default `gazetteer:range_encoding`, used when a catalog declares
 * none. Deliberately conservative where guessing costs range reads
 * (`max_span`), and permissive where guessing costs nothing (`parity`).
 *
 * `max_span: 100` is measured, not invented: across the 16,476 range rows
 * in the St. Louis gazetteer the span (`high - low`) is 2 at the median,
 * 12 at p90 and 78 at p99. A window of 100 covers every range the
 * 1,600-case harness exercises; 12 covers 88.7% of them for a sixth of
 * the row-group reads. A catalog that declares its real `max_span` lets
 * a client size the window exactly instead of paying for this margin.
 */
export const DEFAULT_RANGE_ENCODING = Object.freeze({
  pattern: 'low-high-prefix',
  separator: '-',
  max_span: 100,
  parity: 'preserved',
});

/**
 * Resolve the range encoding in force, merging a declared
 * `gazetteer:range_encoding` over the defaults above.
 *
 * Unlike `gazetteer:aliases`, this one *is* merged: its fields are
 * independent facts about the data (a separator says nothing about a
 * span), so a catalog that declares only `max_span` should not lose the
 * default separator.
 * @param {Record<string, unknown>} [declared]
 * @returns {{ pattern: string, separator: string, max_span: number, parity: string, levels?: number[], classes?: string[], columns?: Record<string, string>, declared: boolean }}
 */
export function resolveRangeEncoding(declared) {
  const base = { ...DEFAULT_RANGE_ENCODING, declared: false };
  if (!declared || typeof declared !== 'object') return base;
  const out = { ...base, declared: true };
  if (typeof declared.pattern === 'string') out.pattern = declared.pattern;
  if (typeof declared.separator === 'string' && declared.separator) out.separator = declared.separator;
  if (Number.isFinite(declared.max_span) && declared.max_span >= 0) out.max_span = Number(declared.max_span);
  if (typeof declared.parity === 'string') out.parity = declared.parity;
  if (Array.isArray(declared.levels)) out.levels = declared.levels.filter((l) => Number.isFinite(l)).map(Number);
  if (Array.isArray(declared.classes)) out.classes = declared.classes.filter((c) => typeof c === 'string');
  if (declared.columns && typeof declared.columns === 'object') out.columns = { ...declared.columns };
  return out;
}

/** Escape a declared separator for use inside a RegExp. */
function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Read a range out of one index row.
 *
 * Prefers the **structured** columns a catalog may publish
 * (`encoding.columns`, proposed as the optional `addr_low`/`addr_high`/
 * `addr_parity` index columns) and falls back to parsing the row's own
 * `name_norm` for the declared textual pattern. Both paths return the
 * same shape, so a client never branches on which one it got.
 *
 * `pattern: 'low-high-prefix'` -- the only pattern this version defines --
 * means the name begins `LOW<sep>HIGH ` followed by the street, e.g.
 * `"2106-2110 blair ave st louis mo 63106"`.
 * @param {Record<string, unknown>} row a decoded index row
 * @param {ReturnType<typeof resolveRangeEncoding>} encoding
 * @returns {{ low: number, high: number, rest: string, parity: string|null, structured: boolean } | null}
 */
export function parseRangeRow(row, encoding) {
  const nameNorm = typeof row?.name_norm === 'string' ? row.name_norm : '';
  const cols = encoding.columns;
  if (cols) {
    const low = toInt(row?.[cols.low ?? 'addr_low']);
    const high = toInt(row?.[cols.high ?? 'addr_high']);
    if (low !== null && high !== null) {
      const parityRaw = row?.[cols.parity ?? 'addr_parity'];
      // The street half still comes from the name: the structured columns
      // carry the numbers, not a second copy of the street.
      const textual = parseRangeName(nameNorm, encoding);
      return {
        low,
        high,
        rest: textual ? textual.rest : stripLeadingNumberish(nameNorm),
        parity: typeof parityRaw === 'string' ? parityRaw : null,
        structured: true,
      };
    }
  }
  const textual = parseRangeName(nameNorm, encoding);
  return textual ? { ...textual, parity: null, structured: false } : null;
}

/** @param {unknown} v */
function toInt(v) {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number.parseInt(v, 10);
  return null;
}

function stripLeadingNumberish(nameNorm) {
  return nameNorm.replace(/^[\d\s-]+/, '');
}

/**
 * Parse the textual `low-high-prefix` form out of a `name_norm`.
 * @param {string} nameNorm
 * @param {ReturnType<typeof resolveRangeEncoding>} encoding
 * @returns {{ low: number, high: number, rest: string } | null}
 */
export function parseRangeName(nameNorm, encoding) {
  if (!nameNorm || encoding.pattern !== 'low-high-prefix') return null;
  const sep = escapeRe(encoding.separator ?? '-');
  const re = new RegExp(`^(\\d+)${sep}(\\d+)\\s+(.+)$`);
  const m = re.exec(nameNorm);
  if (!m) return null;
  const low = Number.parseInt(m[1], 10);
  const high = Number.parseInt(m[2], 10);
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high)) return null;
  return { low, high, rest: m[3] };
}

/**
 * Does `number` fall inside `[low, high]`, under the encoding's parity
 * rule?
 *
 * `parity: 'preserved'` (the default) means a range only contains numbers
 * of its own parity -- "2106-2110" is 2106, 2108, 2110 and not 2107. This
 * is how US parcel ranges are built (one side of the street), and the data
 * agrees: 16,454 of the St. Louis gazetteer's 16,476 range rows have
 * `low % 2 === high % 2`. `'mixed'` means both sides, `'unknown'` means
 * the publisher does not know, and both skip the parity test.
 *
 * A row's own `addr_parity` -- `'even'`, `'odd'` or `'mixed'` -- overrules
 * the Collection-level declaration for that row, in BOTH directions: an
 * `'even'` row rejects an odd number even under `parity: 'mixed'`, and a
 * `'mixed'` row accepts either under `parity: 'preserved'`.
 *
 * A row whose own `low`/`high` disagree on parity is read as mixed when
 * nothing else stated a parity: the row is evidence about itself. An
 * explicit `'even'`/`'odd'` is the publisher's own statement and wins over
 * that inference.
 * @param {{ low: number, high: number, parity?: string|null }} range
 * @param {number} number
 * @param {string} declaredParity
 * @returns {boolean}
 */
export function rangeCovers(range, number, declaredParity = 'preserved') {
  const { low, high } = range;
  const lo = Math.min(low, high);
  const hi = Math.max(low, high);
  if (number < lo || number > hi) return false;
  const parity = effectiveRangeParity(range, declaredParity);
  if (parity === 'even') return number % 2 === 0;
  if (parity === 'odd') return number % 2 !== 0;
  if (parity !== 'preserved') return true;
  if (low % 2 !== high % 2) return true; // the row says it is mixed
  return number % 2 === lo % 2;
}

/**
 * Which parity rule is actually in force for one range row: the row's own
 * `addr_parity` where it states one, otherwise the Collection-level
 * declaration. Both values are read trimmed and case-folded, so a
 * publisher's `'EVEN'` or `' odd '` is not a silent no-op. A blank (or
 * whitespace-only) row value means the row states nothing, and the
 * Collection declaration applies; an unrecognized NON-empty value means
 * no parity test.
 *
 * A Collection-level `'even'`/`'odd'` -- values the gazetteer extension
 * defines only at row level -- is honored here rather than silently
 * ignored: a publisher whose every range is one-sided can say so once.
 * A row's own `addr_parity` still overrules it.
 *
 * Returns one of `'even'`, `'odd'`, `'preserved'` or `'mixed'`, where
 * `'mixed'` stands for "no parity test" -- which is what `'unknown'`, and
 * any non-empty value neither level defines, amount to. Narrowing the
 * vocabulary here is what lets both callers (coverage, and the
 * interpolation `step`) read the same answer instead of each re-deriving
 * it.
 * @param {{ parity?: string|null }} range
 * @param {string} [declaredParity] the Collection-level `parity`
 * @returns {'even'|'odd'|'preserved'|'mixed'}
 */
export function effectiveRangeParity(range, declaredParity = 'preserved') {
  const row = typeof range?.parity === 'string' ? range.parity.trim().toLowerCase() : '';
  if (row === 'even' || row === 'odd') return row;
  if (row) return 'mixed'; // 'mixed', 'unknown', or anything undefined
  const declared = typeof declaredParity === 'string' ? declaredParity.trim().toLowerCase() : '';
  if (declared === 'even' || declared === 'odd') return declared;
  return declared === 'preserved' ? 'preserved' : 'mixed';
}

/**
 * The candidate `low` values to probe for a query number, nearest first.
 *
 * A range row sorts under its own `low` ("2106-2110 blair ave" sorts in
 * the "2106" neighbourhood, not the "2108" one), so a client looking for
 * the range that *contains* 2108 cannot find it by prefix on the query --
 * it has to probe the plausible lows. Nearest-first ordering matters:
 * the median range span is 2, so `[n, n-2]` finds half of them in the
 * first two probes.
 *
 * With `parityFirst`, same-parity lows come first and opposite-parity ones
 * follow, rather than being dropped -- the 22 mixed-parity rows in the
 * St. Louis data are real, and a client that never probes for them simply
 * cannot answer those addresses.
 * @param {number} number
 * @param {{ maxSpan?: number, parityFirst?: boolean }} [options]
 * @returns {number[]}
 */
export function candidateRangeLows(number, options = {}) {
  const maxSpan = options.maxSpan ?? DEFAULT_RANGE_ENCODING.max_span;
  const parityFirst = options.parityFirst ?? true;
  const same = [];
  const other = [];
  for (let low = number; low >= Math.max(1, number - maxSpan); low--) {
    (low % 2 === number % 2 ? same : other).push(low);
  }
  return parityFirst ? [...same, ...other] : [...same, ...other].sort((a, b) => Math.abs(a - number) - Math.abs(b - number));
}

/**
 * Where in `[low, high]` does `number` sit, as a 0..1 fraction?
 *
 * A single-number range (`low === high`) is 0.5 -- the midpoint of the
 * parcel, which is the only defensible answer and avoids a 0/0.
 * @param {number} number
 * @param {number} low
 * @param {number} high
 * @returns {number}
 */
export function rangeFraction(number, low, high) {
  const lo = Math.min(low, high);
  const hi = Math.max(low, high);
  if (hi === lo) return 0.5;
  const t = (number - lo) / (hi - lo);
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/**
 * Interpolate a point and a bbox for `number` inside a range row's bbox.
 *
 * The bbox of a parcel range row is the envelope of the whole run of
 * parcels, so its **long axis is the street**: walking `fraction` along
 * that axis is the interpolation. Which axis is longer is decided in
 * degrees, which is wrong by a factor of `cos(latitude)` -- deliberately,
 * because the alternative is projecting, and a range row's bbox is a few
 * hundred metres across, where that factor cannot flip the comparison
 * except for a run that is within ~20% of square. For such a run the two
 * answers are within a parcel of each other anyway.
 *
 * The returned `bbox` is a small envelope around the interpolated point,
 * sized to one parcel's share of the run (`1 / count`), not the whole
 * run -- a consumer that fits a map to it should see one address, not the
 * block.
 * @param {{ xmin: number, ymin: number, xmax: number, ymax: number } | number[]} bbox
 * @param {number} fraction 0..1 along the long axis
 * @param {{ count?: number }} [options] how many addresses the run holds, for the output bbox's size
 * @returns {{ lon: number, lat: number, bbox: [number, number, number, number] } | null}
 */
export function interpolateInBbox(bbox, fraction, options = {}) {
  const b = normalizeBboxInput(bbox);
  if (!b) return null;
  const [xmin, ymin, xmax, ymax] = b;
  const width = xmax - xmin;
  const height = ymax - ymin;
  const alongX = Math.abs(width) >= Math.abs(height);
  const lon = alongX ? xmin + width * fraction : (xmin + xmax) / 2;
  const lat = alongX ? (ymin + ymax) / 2 : ymin + height * fraction;
  const count = Math.max(1, options.count ?? 1);
  const padX = Math.abs(alongX ? width / count : width) / 2;
  const padY = Math.abs(alongX ? height : height / count) / 2;
  return {
    lon,
    lat,
    bbox: [lon - padX, lat - padY, lon + padX, lat + padY],
  };
}

/** Accept both the struct form published in index parquets and the array form. */
function normalizeBboxInput(bbox) {
  if (Array.isArray(bbox) && bbox.length >= 4) {
    const v = bbox.slice(0, 4).map(Number);
    return v.every(Number.isFinite) ? /** @type {[number,number,number,number]} */ (v) : null;
  }
  if (bbox && typeof bbox === 'object') {
    const v = [bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax].map(Number);
    return v.every(Number.isFinite) ? /** @type {[number,number,number,number]} */ (v) : null;
  }
  return null;
}

/**
 * Rewrite a range row's display name for one interpolated number:
 * `"2106-2110 Blair Ave, St. Louis, MO 63106"` for 2108 becomes
 * `"2108 Blair Ave, St. Louis, MO 63106"`.
 *
 * Operates on the **display** name, not `name_norm`, so the result keeps
 * the catalog's own casing and punctuation. Falls back to prefixing the
 * number when the display name does not carry the range the normalized
 * one did (a catalog whose `name` and `name_norm` disagree in shape).
 * @param {string} name
 * @param {number} number
 * @param {ReturnType<typeof resolveRangeEncoding>} encoding
 * @returns {string}
 */
export function interpolatedName(name, number, encoding) {
  const sep = escapeRe(encoding.separator ?? '-');
  const re = new RegExp(`^\\s*\\d+${sep}\\d+(\\s+)`);
  const m = re.exec(name ?? '');
  if (m) return `${number}${m[1]}${String(name).slice(m[0].length)}`;
  const rest = String(name ?? '').replace(/^\s*\d+(?:\s|$)/, '');
  return rest ? `${number} ${rest}` : String(number);
}

/**
 * The postal-code pattern in force.
 *
 * A declared `gazetteer:postal_pattern` is compiled as-is. With nothing
 * declared there is **no pattern**: this returns `null`, and a client
 * reports no postal code rather than guessing one.
 *
 * That is a deliberate change from how this was done before. The code
 * this generalizes carried `const ZIP_RE = /\b(78\d{3})\b/` -- a San
 * Antonio ZIP prefix, left behind in a St. Louis deployment, which
 * silently reported `postal: null` for every St. Louis address and would
 * have reported a wrong one for any Texas address that reached it. A
 * hardcoded national pattern is the same bug with a wider blast radius:
 * five digits is a US ZIP, a French code postal, a Finnish postinumero
 * and a Japanese 〒 without its dash, and they are not interchangeable.
 * @param {unknown} declared the `gazetteer:postal_pattern` value
 * @returns {RegExp | null}
 */
export function resolvePostalPattern(declared) {
  if (typeof declared !== 'string' || !declared.trim()) return null;
  try {
    return new RegExp(declared);
  } catch {
    return null; // an unparseable declaration is no declaration
  }
}

/**
 * Pull a postal code out of a row's text with the resolved pattern.
 * @param {RegExp | null} pattern
 * @param {...(string | undefined)} texts searched in order; the first match wins
 * @returns {string | null}
 */
export function extractPostal(pattern, ...texts) {
  if (!pattern) return null;
  for (const text of texts) {
    if (typeof text !== 'string' || !text) continue;
    // A `g`/`y` pattern carries `lastIndex` between calls; a fresh RegExp
    // per probe is cheaper than the bug that causes.
    const re = pattern.global || pattern.sticky ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')) : pattern;
    const m = re.exec(text);
    if (m) return m[1] ?? m[0];
  }
  return null;
}

/**
 * A row's own postal code, from the optional `postal_code` column.
 *
 * The gazetteer extension (v1.1.0) recommends this column as the
 * alternative to `gazetteer:postal_pattern`: "The row's postal code as a
 * column, when the publisher has it. A client that finds this column has
 * no need of `gazetteer:postal_pattern`, which exists for the far more
 * common case of a postal code embedded in a formatted `name`." So where
 * a catalog carries both, **this wins** -- the column is the publisher's
 * own data, the pattern a regex run over a formatted display string -- and
 * the pattern stays as the fallback for a row whose column is empty.
 *
 * Reading the cell rather than reformatting it is the point: a postal code
 * is not a number anywhere it has letters or leading zeros, so a string
 * comes back verbatim (trimmed). A publisher who types the column as
 * parquet `INT32`/`INT64` hands us a `number`/`BigInt` instead, which is
 * coerced here, because one `BigInt` anywhere in a `SearchResult` makes
 * `JSON.stringify` throw (see `toFiniteNumber`'s note in geocoder.js, and
 * the repo's pitfall 5). Such a column cannot carry `'01234'` at all --
 * that is the publisher's choice to make, not something to repair here.
 * Only a positive integer is coerced: `0`, a negative or a fraction is no
 * postal code anywhere, and coercing one (`'0'`) would also suppress the
 * `gazetteer:postal_pattern` fallback for that row. Anything else (a
 * struct, a list, a boolean) is no postal code either.
 * @param {unknown} value the row's `postal_code` cell
 * @returns {string | null}
 */
export function columnPostal(value) {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'bigint') return value > 0n ? String(value) : null;
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? String(value) : null;
  return null;
}

/**
 * Display label for a feature class or level, from the catalog's declared
 * `gazetteer:labels`.
 *
 * Replaces a client-side `KIND_LABELS` map, which is wrong twice over: it
 * is in one language, and it enumerates one catalog's classes. A catalog
 * that declares nothing gets its raw `class` string back, which is honest
 * and still renderable -- never a label invented here.
 * @param {Record<string, unknown>} [labels] the `gazetteer:labels` value
 * @param {{ class?: string, level?: number }} what
 * @param {{ language?: string }} [options]
 * @returns {string | undefined}
 */
export function resolveLabel(labels, what, options = {}) {
  if (!labels || typeof labels !== 'object') return what.class ?? undefined;
  const language = options.language ?? labels.default_language ?? 'en';
  const pick = (entry) => {
    if (entry == null) return undefined;
    if (typeof entry === 'string') return entry;
    if (typeof entry !== 'object') return undefined;
    return entry[language] ?? entry[labels.default_language ?? 'en'] ?? Object.values(entry)[0];
  };
  if (what.class != null) {
    const byClass = pick(labels.classes?.[what.class]);
    if (byClass) return byClass;
  }
  if (what.level != null) {
    const byLevel = pick(labels.levels?.[String(what.level)]);
    if (byLevel) return byLevel;
  }
  return what.class ?? undefined;
}

/**
 * Does this query look like it is after a street address, rather than a
 * place name?
 *
 * Used only to decide whether the extra retries are *worth* their range
 * reads -- never to refuse a query. A false negative costs a retry that
 * would have helped; a false positive costs a few row-group reads.
 *
 * Driven by the alias table's own suffix tokens, so it is not a hardcoded
 * list of English street types: a catalog that declares its own
 * `street_suffix` group makes this test speak that catalog's language.
 * @param {string} norm
 * @param {{ folding?: Record<string, Record<string, string>> }} table
 * @returns {boolean}
 */
export function looksLikeAddress(norm, table) {
  if (!norm || norm.length < 3) return false;
  if (/^\d+\s+\D/.test(norm)) return true;
  const suffixes = new Set();
  for (const [from, to] of Object.entries(table?.folding?.street_suffix ?? {})) {
    suffixes.add(from);
    suffixes.add(to);
  }
  if (suffixes.size === 0) return false;
  for (const tok of norm.split(' ')) if (suffixes.has(tok)) return true;
  return false;
}
