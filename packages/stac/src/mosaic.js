// @cngeo/stac -- the stac-mosaic extension, read off a collection document.
//
// <https://github.com/cholmes/stac-mosaic> (INCUBATING, v0.1.0): the three
// things STAC does not say about a raster collection a client wants to draw
// as one map -- which item asset holds the pixels, how the collection is
// partitioned into time slices, and what to show before the user has chosen
// anything.
//
// Like `imageryProfile` and `layersFromCollection`, this is a READING OF THE
// DOCUMENT: synchronous, fetches nothing, and never refuses a collection. A
// collection that declares none of the extension gets a profile whose every
// field is the extension's own default, so `seamlessTiers` branches on the
// profile and not on whether the publisher has adopted anything yet. Three of
// the five catalogs in the plan's §2 table declare nothing today, and the
// FTW and NAIP metadata PRs are W4 -- after this code.
//
// It also evaluates the extension's DEFAULT-SELECTION RULE, which is the
// piece that has to agree with everything else: the rule's `filter` is
// CQL2-Text in the subset `@cngeo/spec`'s `cql2.js` parses into the one
// `Predicate` vocabulary, so the published default and a reader's own query
// panel compose through `filterFromConditions({ base })` instead of one
// replacing the other (plan D4).

import { parseCql2Text, describeWhere } from '@cngeo/spec';

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');

/** The field prefix, as a constant so a caller can look for it in `stac_extensions`. */
export const MOSAIC_PREFIX = 'mosaic:';

/** The extension's schema identifier, v0.1.0. Matched by prefix: the path graduates, the fields do not. */
export const MOSAIC_SCHEMA = 'https://cholmes.github.io/stac-mosaic/v0.1.0/schema.json';

/** The slice-value types the extension defines, and therefore the orderings. */
export const SLICE_TYPES = Object.freeze(['integer', 'string', 'date', 'datetime']);

/** `mosaic:default.slice`'s one reserved value. */
export const LATEST = 'latest';

/**
 * @typedef {Object} MosaicProfile
 * @property {boolean} declared        Whether the collection carries any `mosaic:` field at all.
 * @property {string[]} assets         `mosaic:assets`, in publisher preference order. May be empty.
 * @property {string|null} asset       The asset to draw: `assets[0]`, or an override.
 * @property {string|null} sliceProperty
 * @property {string|null} sliceType
 * @property {string|number|null} slice    This collection's OWN slice value, when it is one of a series.
 * @property {string|null} series
 * @property {boolean} overlap         `mosaic:overlap`; the extension's default is `true`.
 * @property {{ slice?: string|number, filter?: string, filterLang?: string, sortby?: {field: string, direction: 'asc'|'desc'}[] }|null} default
 * @property {(string|number)[]} slices    Slice values from `summaries[sliceProperty]`, ordered. A hint; the mirror is normative.
 */

/**
 * Read the extension off a collection.
 *
 * `options.asset` picks one of `mosaic:assets` (a reader's choice of
 * true-colour over false-colour); an asset the collection does not offer is
 * ignored, because a key that is not in `item_assets` names no pixels.
 *
 * @param {Record<string, any>} collection A STAC Collection (or a series-root Catalog).
 * @param {{ asset?: string }} [options]
 * @returns {MosaicProfile}
 */
export function mosaicProfile(collection, options = {}) {
  const doc = isObject(collection) ? collection : {};
  const declared = Object.keys(doc).some((key) => key.startsWith(MOSAIC_PREFIX));
  const assets = Array.isArray(doc['mosaic:assets']) ? doc['mosaic:assets'].filter((k) => typeof k === 'string' && k) : [];
  const chosen = options.asset && assets.includes(options.asset) ? options.asset : (assets[0] ?? null);
  const sliceType = SLICE_TYPES.includes(doc['mosaic:slice_type']) ? doc['mosaic:slice_type'] : null;
  const sliceProperty = text(doc['mosaic:slice_property']) || null;
  const slice = isSliceValue(doc['mosaic:slice']) ? doc['mosaic:slice'] : null;
  const summaries = isObject(doc.summaries) ? doc.summaries : {};
  // "The collection SHOULD provide the slice values in `summaries` under the
  // slice property's own name, as a value LIST (not a range)". A range says
  // the extremes and not the values, so it populates no picker.
  const summary = sliceProperty ? summaries[sliceProperty] : undefined;
  const slices = Array.isArray(summary) ? sortSlices(summary.filter(isSliceValue), sliceType) : [];
  return {
    declared,
    assets,
    asset: chosen,
    sliceProperty,
    sliceType,
    slice,
    series: text(doc['mosaic:series']) || null,
    // "The default is `true` because it is the conservative reading: a client
    // that has not been told the items tile must assume selection matters."
    overlap: typeof doc['mosaic:overlap'] === 'boolean' ? doc['mosaic:overlap'] : true,
    default: defaultSelectionOf(doc['mosaic:default']),
    slices,
  };
}

const isSliceValue = (v) => (typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v));

/** The Default Selection Object, with its own defaults applied, or null. */
function defaultSelectionOf(value) {
  if (!isObject(value)) return null;
  const out = {};
  if (isSliceValue(value.slice)) out.slice = value.slice;
  if (text(value.filter)) {
    out.filter = value.filter;
    // "The only permitted value in v0.1.0 is `cql2-text`, which is also the
    // default." An unknown language is carried through as published, so
    // `parseCql2Text` refuses it rather than this reader guessing.
    out.filterLang = text(value['filter-lang']) || 'cql2-text';
  }
  const sortby = Array.isArray(value.sortby) ? value.sortby : [];
  const sorts = sortby
    .filter((s) => isObject(s) && text(s.field))
    // "This extension does not [tolerate a `properties.` prefix]" -- one
    // spelling has to work as a CQL2 property reference, as a column name in
    // the item mirror, and in `sortby`. A prefixed field is a publisher
    // error; strip it rather than sort by a column that does not exist.
    .map((s) => ({ field: text(s.field).replace(/^properties\./, ''), direction: s.direction === 'desc' ? 'desc' : 'asc' }));
  if (sorts.length) out.sortby = sorts;
  // "At least one of the four MUST be present" -- an object with none says nothing.
  return Object.keys(out).length ? out : null;
}

/**
 * Compare two slice values under `mosaic:slice_type`'s own ordering.
 * `integer` is numeric, `date`/`datetime` chronological, `string` byte-wise
 * over the UTF-8 encoding. An unknown type compares numbers numerically and
 * everything else as strings, which is the two useful cases.
 * @param {string|number} a @param {string|number} b @param {string|null} [sliceType]
 * @returns {number}
 */
export function compareSlices(a, b, sliceType) {
  if (sliceType === 'integer' || (!sliceType && typeof a === 'number' && typeof b === 'number')) {
    return Number(a) - Number(b);
  }
  if (sliceType === 'date' || sliceType === 'datetime') {
    const ta = Date.parse(String(a));
    const tb = Date.parse(String(b));
    // A value that is not a date at all sorts last, in either direction, so
    // one malformed slice cannot become "latest".
    if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : Number.isFinite(tb) ? 1 : 0;
    return ta - tb;
  }
  // Byte-wise over UTF-8, which for JavaScript strings is code-unit order
  // except for the surrogate range; `localeCompare` would be the locale's
  // order, which is not what the extension specifies.
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** `values` ordered ascending under `sliceType`. A new array. */
export function sortSlices(values, sliceType) {
  return [...(values ?? [])].sort((a, b) => compareSlices(a, b, sliceType));
}

/** The greatest slice value under `sliceType`'s ordering, or null for an empty list. */
export function latestSlice(values, sliceType) {
  const sorted = sortSlices(values, sliceType);
  return sorted.length ? sorted[sorted.length - 1] : null;
}

/**
 * @typedef {Object} MosaicSelection
 * @property {string|number|null} slice   The slice to draw, `"latest"` resolved; null means "every slice".
 * @property {import('@cngeo/spec').Predicate[]} where  The rule's filter, plus the slice test when the
 *   collection declares a slice property (that is how a slice narrows an item mirror).
 * @property {object[]|null} conditions   The same rule as editable condition rows, when it can be said as rows.
 * @property {{ field: string, direction: 'asc'|'desc' }[]} sortby
 * @property {{ by: string, order: 'asc'|'desc' }|null} sort  `sortby[0]` in `ImagerySearch.search`'s shape.
 * @property {string|null} refused        A `CQL2_REFUSALS` reason, when the published filter was not usable.
 * @property {string[]} warnings
 * @property {string} description         The selection in words, for an indicator or a layer subtitle.
 */

/**
 * Evaluate `mosaic:default` into what a query needs.
 *
 * This is the one place the extension's selection rule becomes machinery, and
 * it deliberately produces the SAME things a typed query produces:
 * `where` (the predicate vocabulary), `conditions` (editable rows) and a sort.
 * A caller hands `where` to `filterFromConditions({ base: { where } })` so a
 * reader's extra conditions AND onto the publisher's default.
 *
 * `options.slices` is the slice values actually available -- from the
 * mirror, from a series' sibling collections, or from `profile.slices` --
 * which is what `"latest"` is resolved against. Without any, `"latest"`
 * resolves to the profile's own `slice` when it has one (a collection that IS
 * a slice knows which one it is), else to null, which draws every slice.
 *
 * @param {MosaicProfile} profile
 * @param {{ slices?: (string|number)[], slice?: string|number|null, parse?: Function }} [options]
 *   `slice` overrides the default outright: it is what a slice switcher sets.
 *   `parse` is `@cngeo/spec`'s `parseCql2Text`, injected only by tests.
 * @returns {MosaicSelection}
 */
export function resolveSelection(profile, options = {}) {
  const parse = options.parse ?? parseCql2Text;
  const rule = profile?.default ?? null;
  const available = options.slices?.length ? options.slices : (profile?.slices ?? []);
  const sliceType = profile?.sliceType ?? null;

  let slice = null;
  if (options.slice !== undefined && options.slice !== null) slice = options.slice;
  else if (rule?.slice === LATEST) slice = latestSlice(available, sliceType) ?? profile?.slice ?? null;
  else if (rule?.slice !== undefined) slice = rule.slice;

  /** @type {any[]} */
  const where = [];
  let conditions = null;
  let refused = null;
  const warnings = [];
  if (rule?.filter) {
    const parsed = parse(rule.filter, { lang: rule.filterLang });
    if (parsed.ok) {
      where.push(...parsed.where);
      conditions = parsed.conditions;
      warnings.push(...parsed.warnings);
    } else {
      // Refused, not approximated: a filter this subset cannot express is
      // dropped and named, so the collection draws with NO default filter
      // rather than with one that means something else.
      refused = parsed.reason;
    }
  }
  // A slice narrows the item mirror only where the collection declares the
  // property that partitions it. For a collection that IS a slice of a series
  // there is nothing to narrow -- the whole collection is the slice -- and the
  // switcher changes which COLLECTION is drawn instead.
  if (slice !== null && profile?.sliceProperty) {
    where.push({ col: profile.sliceProperty, op: '=', value: slice });
    conditions = conditions
      ? [...conditions, { id: -1000, column: profile.sliceProperty, kind: typeof slice === 'number' ? 'number' : 'text', op: 'eq', value: String(slice) }]
      : conditions;
  }
  const sortby = rule?.sortby ?? [];
  return {
    slice,
    where,
    conditions,
    sortby,
    // `ImagerySearch.search` sorts by ONE field. The extension's `sortby` is a
    // list, and the first entry is the one that decides almost every tie that
    // matters ("most recent", "least cloud"); the rest are carried in `sortby`
    // for a caller that can honour them.
    sort: sortby.length ? { by: sortby[0].field, order: sortby[0].direction } : null,
    refused,
    warnings,
    description: describeSelection(profile, { slice, where, sortby, refused }),
  };
}

/** The selection in words. English only, as `describeConditions` is. */
function describeSelection(profile, selection) {
  const parts = [];
  if (selection.slice !== null && selection.slice !== undefined) {
    parts.push(profile?.sliceProperty ? `${profile.sliceProperty} ${selection.slice}` : String(selection.slice));
  }
  const said = describeWhere(selection.where.filter((p) => !(profile?.sliceProperty && p.col === profile.sliceProperty)));
  if (said) parts.push(said);
  if (selection.sortby?.length) {
    parts.push(`${selection.sortby[0].direction === 'desc' ? 'latest' : 'first'} by ${selection.sortby[0].field}`);
  }
  if (selection.refused) parts.push(`(the published filter was not usable: ${selection.refused})`);
  return parts.join(', ');
}

/**
 * The slice values a SERIES of collections offers, read off a series-root
 * catalog's child links and the siblings' own `mosaic:slice`.
 *
 * The extension models a series with fields rather than a link relation, so
 * the members are ordinary `child` links and the slice value is on each
 * member. A caller that has already fetched the children passes them; one
 * that has only the root gets the links to fetch.
 *
 * @param {Record<string, any>} root A Catalog carrying `mosaic:series`.
 * @param {{ children?: Record<string, any>[] }} [options]
 * @returns {{ series: string|null, sliceType: string|null, links: {href: string, title: string}[], slices: {slice: string|number, id: string}[] }}
 */
export function seriesOf(root, options = {}) {
  const doc = isObject(root) ? root : {};
  const sliceType = SLICE_TYPES.includes(doc['mosaic:slice_type']) ? doc['mosaic:slice_type'] : null;
  const links = (Array.isArray(doc.links) ? doc.links : [])
    .filter((l) => isObject(l) && l.rel === 'child' && text(l.href))
    .map((l) => ({ href: text(l.href), title: text(l.title) }));
  const slices = (options.children ?? [])
    .filter((child) => isObject(child) && isSliceValue(child['mosaic:slice']))
    .map((child) => ({ slice: child['mosaic:slice'], id: text(child.id) }))
    .sort((a, b) => compareSlices(a.slice, b.slice, sliceType));
  return { series: text(doc['mosaic:series']) || null, sliceType, links, slices };
}
