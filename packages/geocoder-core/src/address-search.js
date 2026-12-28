// @cngeo/geocoder-core -- finding the range row that contains a house number.
//
// The one piece of address matching that cannot be a pure function: it has
// to read rows. Everything about *which* rows is decided in `address.js`;
// this module is the probing strategy and the read budget around it.
//
// **The problem.** A gazetteer that publishes parcel ranges stores one row
// per run of addresses -- `"2106-2110 Blair Ave, St. Louis, MO 63106"` --
// and that row sorts under its own `low`. A query for "2108 Blair Ave"
// normalizes to `"2108 blair ave"`, which sorts in the 2108 neighbourhood,
// nowhere near the row that answers it. Worse, byte-wise UTF-8 order puts
// `"2106-2110 blair ave"` *after* every `"2106 <letter>"` row, because
// `-` (0x2D) sorts above ` ` (0x20) -- so even a query for the range's own
// low number does not land on it by prefix.
//
// So a prefix search cannot find these rows, at all, and the measured hit
// rate on exactly those queries was 3%. What *does* find them is probing
// the plausible `low` values: `"2108-"`, `"2106-"`, `"2104-"`, ... and
// reading whichever row groups those prefixes land in.
//
// **The read budget.** Probing naively would re-read the same row groups
// once per candidate low. Instead every candidate's row groups are
// resolved up front (a binary search over footer statistics -- no I/O),
// unioned, and read once each, newest-cached-first, in widening stages so
// the common case stops after the first. Measured against the live
// 786,159-row St. Louis gazetteer over the harness's 300 mid-range
// queries: a window of 12 covers 88.7% of them for a median of 2 row
// groups; a window of 100 covers 100% for a median of 4 (p90 9).

import { parseAddressQuery, parseRangeRow, rangeCovers, candidateRangeLows } from './address.js';

/**
 * How many row groups one address query may read before giving up, across
 * every stage. A cap, not a target: the median query reads 2-4. Sized so
 * that even the pathological case (a low house number, whose candidate
 * lows span several digit lengths and therefore a wide swathe of the
 * index) costs about what one unselective place-name prefix already costs
 * on this package's range path.
 */
export const DEFAULT_ADDRESS_MAX_GROUPS = 24;

/**
 * The widening windows. Each stage probes the candidate lows within
 * `number - stage`, and a stage that finds any covering range row stops
 * the ladder -- so a span-2 range (the median) is answered by the first
 * stage's two probes. The last stage is the encoding's own `max_span`,
 * whatever that is.
 */
export const DEFAULT_ADDRESS_STAGES = Object.freeze([12, 30]);

/**
 * Find the range rows that contain `number` on the street the query names.
 *
 * `source` is the row-reading seam, so this is unit-testable with no
 * network and no parquet:
 *  - `prefixRows(prefix)` -- when present (full-load mode, where the whole
 *    index is already in memory), the rows whose `name_norm` starts with
 *    `prefix`. Cheap enough to call once per candidate low.
 *  - `groupsFor(prefix)` + `readGroup(i)` -- range mode. `groupsFor` must
 *    be pure and synchronous (a binary search over footer statistics);
 *    `readGroup` does the HTTP range read and is expected to cache.
 *
 * Returns candidates sorted nearest-span-first: a tight range that
 * contains the number is a better answer than a 98-wide one that also
 * does, because the interpolation inside it is correspondingly tighter.
 *
 * @param {{ prefixRows?: (prefix: string) => object[] | Promise<object[]>, groupsFor?: (prefix: string) => number[], readGroup?: (index: number) => Promise<object[]> }} source
 * @param {object} query
 * @param {number} query.number the house number asked for
 * @param {string[]} query.restVariants normalized street-and-after variants; a row matches if its own remainder starts with any of them
 * @param {import('./address.js').resolveRangeEncoding extends (...a: any) => infer R ? R : never} query.encoding
 * @param {{ maxGroups?: number, stages?: number[], signal?: AbortSignal }} [options]
 * @returns {Promise<{ row: object, range: { low: number, high: number, rest: string, parity: string|null, structured: boolean } }[]>}
 */
export async function findRangeMatches(source, query, options = {}) {
  const { number, restVariants, encoding } = query;
  if (!Number.isSafeInteger(number) || !Array.isArray(restVariants) || restVariants.length === 0) return [];

  const maxGroups = options.maxGroups ?? DEFAULT_ADDRESS_MAX_GROUPS;
  const maxSpan = encoding.max_span ?? 0;
  if (maxSpan <= 0) return [];

  // Stages, clamped to the declared max span and always ending at it, so a
  // catalog that declares `max_span: 4` never probes beyond 4 and one that
  // declares 1298 still gets the cheap stages first.
  const stages = [...(options.stages ?? DEFAULT_ADDRESS_STAGES).filter((s) => s < maxSpan), maxSpan];
  const sep = encoding.separator ?? '-';
  const parity = encoding.parity ?? 'preserved';

  const probed = new Set();
  const readGroups = new Set();
  /** @type {{ row: object, range: any }[]} */
  const found = [];
  /** @type {Map<string, object[]>} */
  const groupRowCache = new Map();

  const collectFrom = (rows) => {
    for (const row of rows) {
      const range = parseRangeRow(row, encoding);
      if (!range) continue;
      if (!rangeCovers(range, number, parity)) continue;
      if (!restVariants.some((v) => range.rest.startsWith(v))) continue;
      found.push({ row, range });
    }
  };

  for (const span of stages) {
    options.signal?.throwIfAborted();
    const lows = candidateRangeLows(number, { maxSpan: span, parityFirst: true }).filter((low) => !probed.has(low));
    for (const low of lows) probed.add(low);
    if (lows.length === 0) continue;

    const prefixes = lows.map((low) => `${low}${sep}`);

    if (typeof source.prefixRows === 'function') {
      // Full-load mode: an in-memory binary search per prefix. No budget
      // to manage -- nothing is fetched.
      for (const prefix of prefixes) {
        collectFrom(await source.prefixRows(prefix));
      }
    } else if (typeof source.groupsFor === 'function' && typeof source.readGroup === 'function') {
      // Range mode: resolve every candidate's row groups first (pure), so
      // the overlapping ones are read once rather than once per candidate.
      const wanted = [];
      for (const prefix of prefixes) {
        for (const g of source.groupsFor(prefix)) {
          if (!readGroups.has(g) && !wanted.includes(g)) wanted.push(g);
        }
      }
      const budget = Math.max(0, maxGroups - readGroups.size);
      for (const g of wanted.slice(0, budget)) {
        options.signal?.throwIfAborted();
        readGroups.add(g);
        let rows = groupRowCache.get(g);
        if (!rows) {
          rows = await source.readGroup(g);
          groupRowCache.set(g, rows);
        }
        collectFrom(rows);
      }
      // Rows already read in an earlier stage can answer a later stage's
      // wider window too, so re-scan them rather than re-reading them.
      if (found.length === 0 && span !== stages[0]) {
        for (const rows of groupRowCache.values()) collectFrom(rows);
      }
    } else {
      return [];
    }

    if (found.length > 0) break;
    if (readGroups.size >= maxGroups) break;
  }

  // Dedupe: a row can be collected twice when a later stage re-scans
  // already-read groups.
  const seen = new Set();
  const unique = [];
  for (const hit of found) {
    const key = hit.row.feature_id ?? hit.row.name_norm;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hit);
  }

  // Tightest range first: a narrower run means a more precise
  // interpolation, and a run that *starts* at the queried number is the
  // most precise of all.
  unique.sort((a, b) => {
    const spanA = Math.abs(a.range.high - a.range.low);
    const spanB = Math.abs(b.range.high - b.range.low);
    if (spanA !== spanB) return spanA - spanB;
    return Math.abs(a.range.low - number) - Math.abs(b.range.low - number);
  });
  return unique;
}

/**
 * The street-and-after variants to match a range row's remainder against,
 * derived from one query. Separated out so `Geocoder` can build them from
 * its own already-computed variant list without re-parsing.
 * @param {string[]} queryVariants normalized full-query variants, each possibly starting with the house number
 * @returns {{ number: number, restVariants: string[] } | null}
 */
export function addressQueryVariants(queryVariants) {
  let number = null;
  const restVariants = [];
  for (const variant of queryVariants) {
    const parsed = parseAddressQuery(variant);
    if (!parsed) continue;
    if (number === null) number = parsed.number;
    // A variant that disagrees about the house number is a different
    // query, not a spelling of this one.
    if (parsed.number !== number) continue;
    if (!restVariants.includes(parsed.rest)) restVariants.push(parsed.rest);
  }
  return number === null ? null : { number, restVariants };
}
