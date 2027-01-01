// @cngeo/geocoder-core -- index manifest + parquet loading.
//
// Reuses the proven hyparquet patterns from
// experiments/e1-search-index/public/lib/{approach-full-load,approach-range-request}.js:
// a full-load path (fetch once, decode, in-memory binary search) and a
// range-request path (footer-only, then range-read matching row groups).
// `auto` picks between them per design doc §3.2 / §6.3 item 8.

import { CngError, parseParquetIndex, metadataFromIndex, indexCovers, ParquetIndexError, bboxesIntersect } from '@cngeo/spec';
import { loadHyparquet } from './cdn.js';
import { DEFAULT_ADDRESS_MAX_GROUPS } from './address-search.js';
import { CONTRACT_COLUMNS } from './types.js';

const REQUIRED_COLUMNS = ['name', 'name_norm', 'level', 'country', 'feature_id', 'source', 'bbox'];
// Optional columns a client reads when present, but never requires:
// `parent_name` and `area_km2` (Overture's division names index),
// `country_name` and `area_km2` (geoBoundaries' CGAZ names index). Not
// enforced by `assertSchema` -- missing means `undefined` on the row, and
// `Geocoder#_rankAndFilter`/`ranking.js` handle that throughout (ranking
// sorts a missing `area_km2` last; the dropdown adapters just omit the
// secondary-text line). See design doc §3.2's amendment, "Index columns".
// `class` and `population` come from the ranking-residual follow-up
// (design doc §3.2 amendment, "Known residual limitation" / task 5) and
// are real, populated data now, not the pending columns this comment used
// to describe: the published Overture divisions index carries both, the
// Who's On First names index carries `population` (no `class` column),
// and a geoBoundaries CGAZ index carries neither. **Watch the decoded
// type:** WOF types `population` as parquet `INT64`, which hyparquet
// decodes as a `BigInt`, so anything consuming it must coerce
// `number|bigint` rather than test for `number` -- geocoder.js's
// `toFiniteNumber` is that coercion, and `ranking.js` keeps a matching
// guard. Listing a column here is documentation plus projection; nothing
// enforces its presence.
// `alt_of` (an alt-name row's primary `feature_id`, E8/ranking-residual
// follow-up) belongs on this list too -- it is read directly off the
// decoded row (`row.alt_of`) in both ranking.js and geocoder.js's
// `primaryName` resolution, exactly like every other optional column
// here, and was simply missing from the list until the "primaryName on
// alt matches" follow-up (task 1) noticed. Documentation only, as above:
// nothing enforces its presence.
const OPTIONAL_COLUMNS = ['parent_name', 'parent_id', 'area_km2', 'country_name', 'geometry_ref', 'class', 'population', 'alt_of'];

/**
 * Fetch and validate the index manifest (design doc §6.4).
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Record<string, unknown>>}
 */
/**
 * Index manifest `spec` values this build accepts.
 *
 * `cnmw-index/1.0` is the legacy value and is still what the published
 * catalogs on data.source.coop carry. It stays accepted until they are
 * republished -- the deployed demo site runs deployed code, so flipping the
 * validator and the catalogs independently breaks one side or the other.
 * Rollout: accept both -> republish the catalogs -> drop the legacy value.
 *
 * Issue #1 proposes replacing this manifest with STAC extensions entirely,
 * at which point identity moves to an extension URI in `stac_extensions[]`
 * and this field disappears rather than being renamed again.
 */
export const ACCEPTED_INDEX_SPECS = Object.freeze(['cng-index/1.0', 'cnmw-index/1.0']);

/** @param {unknown} spec @returns {boolean} */
export function isAcceptedIndexSpec(spec) {
  return typeof spec === 'string' && ACCEPTED_INDEX_SPECS.includes(spec);
}

export async function loadManifest(url, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url);
  } catch (cause) {
    throw new CngError(`Couldn't load the place index manifest at ${url}.`, 'INDEX_FETCH_FAILED', { cause });
  }
  if (!res.ok) {
    throw new CngError(`Index manifest fetch failed: HTTP ${res.status}`, 'INDEX_FETCH_FAILED', {
      context: { status: res.status, url },
    });
  }
  const doc = await res.json();
  if (isAcceptedIndexSpec(doc.spec)) {
    return resolveLegacyPlanningIndexUrls(doc, url);
  }
  if (isStacGazetteerCollection(doc)) {
    return normalizeStacGazetteerCollection(doc, url);
  }
  throw new CngError('Index manifest has an unrecognized spec version.', 'INDEX_SCHEMA_MISMATCH', {
    context: { spec: doc.spec, type: doc.type },
  });
}

/** `value` is a `planning_index` this loader can actually resolve a URL
 *  for: an object carrying both a string `url` and a string `spec`. Task
 *  8's own shape (`{ url, spec } | undefined`) -- anything else (absent,
 *  `null`, a bare string, one field missing) is left alone rather than
 *  resolved or rejected: URL resolution is this function's only job, and
 *  a malformed declaration is the Geocoder's call to refuse later, not a
 *  reason for the manifest loader to throw. */
function isShapedPlanningIndex(value) {
  return typeof value === 'object' && value !== null && typeof value.url === 'string' && typeof value.spec === 'string';
}

/**
 * Task 10b fix: a legacy manifest (`cnmw-index/1.0` | `cng-index/1.0`)
 * passes through `loadManifest` completely untouched -- even `index.url`
 * itself stays relative at load time, resolved only later, at USE time,
 * by `geocoder.js`'s own `resolveManifestUrl(this._manifestUrl,
 * manifest.index.url)`. A declared `index.planning_index.url` /
 * `prominent_index.planning_index.url` has no such use-time resolution
 * step anywhere downstream, though: `geocoder.js` hands
 * `manifest.index.planning_index` straight to `openRangeIndex` as
 * `options.sidecar`, and `planFromSidecar` (further down this file)
 * fetches `options.sidecar.url` directly -- so a RELATIVE sidecar URL in
 * a legacy manifest silently never engaged (fetched against the wrong
 * base, which falls back to reading the real footer with no error ever
 * surfaced). The STAC path has no such gap:
 * `normalizeStacGazetteerCollection`'s `attachPlanningIndex` already
 * resolves it at manifest-load time via `resolveHref` (task 8). This
 * makes the legacy path match it -- resolved HERE, once, at load time --
 * rather than adding yet another use-time resolution call downstream for
 * just this one field.
 *
 * `prominent_index.planning_index.url` is resolved for the same reason
 * even though nothing reads it today: the prominent index is always
 * full-loaded (`geocoder.js`'s `loadFullIndex` call, never
 * `openRangeIndex`), so no sidecar plan is ever attempted against it yet
 * -- but task 8's STAC path already discovers and resolves one there for
 * symmetry/forward-compatibility (a future range-mode prominent load would
 * need it), and a legacy manifest should not be one resolution step behind
 * the shape STAC already produces.
 *
 * Only those two URLs are touched; everything else in a legacy manifest
 * -- `index.url` included -- passes through exactly as it always has.
 * @param {Record<string, unknown>} doc
 * @param {string} manifestUrl
 * @returns {Record<string, unknown>} `doc` itself, unchanged, when neither
 *   section has a resolvable `planning_index.url`; otherwise a shallow
 *   copy with just that field (and its containing section) replaced.
 */
function resolveLegacyPlanningIndexUrls(doc, manifestUrl) {
  let result = doc;
  for (const key of ['index', 'prominent_index']) {
    const section = doc[key];
    const planningIndex = section?.planning_index;
    if (!isShapedPlanningIndex(planningIndex)) continue;
    const resolvedUrl = resolveManifestUrl(manifestUrl, planningIndex.url);
    if (resolvedUrl === planningIndex.url) continue; // already absolute -- left unchanged
    result = {
      ...result,
      [key]: { ...section, planning_index: { ...planningIndex, url: resolvedUrl } },
    };
  }
  return result;
}

/**
 * The `gazetteer` extension's identifying URI shape (design doc / issue #1):
 * any `stac_extensions[]` entry containing the literal path segment
 * `/gazetteer/` -- not an exact-match list, because the extension is
 * versioned (`.../gazetteer/v1.0.0/schema.json`) and a future minor version
 * must keep matching without this file changing. `gazetteer-boundaries` is
 * a *different* extension URI (`/gazetteer-boundaries/...`) and does not
 * match this on its own, but every published worked example that has
 * boundaries also declares the base `gazetteer` extension, which is the one
 * this loader actually keys off: boundaries are optional per-level assets
 * layered onto a `gazetteer`-declaring Collection, never a replacement for
 * it.
 * @param {unknown} doc
 * @returns {boolean}
 */
export function isStacGazetteerCollection(doc) {
  return (
    typeof doc === 'object' &&
    doc !== null &&
    doc.type === 'Collection' &&
    Array.isArray(doc.stac_extensions) &&
    doc.stac_extensions.some((uri) => typeof uri === 'string' && uri.includes('/gazetteer/'))
  );
}

/** SPDX license identifiers (or fragments of them) that carry a share-alike obligation. */
function isShareAlikeLicense(spdxId) {
  if (typeof spdxId !== 'string') return false;
  return spdxId.includes('-SA') || spdxId === 'ODbL-1.0';
}

/**
 * Whether `license` is a value we can actually draw a share-alike conclusion
 * from. STAC allows `"other"` and `"proprietary"`, and a real catalog uses
 * them: Who's On First publishes `"other"` because its records inherit terms
 * from 300+ upstream sources and no single SPDX id is true of the whole.
 *
 * Without this, `license: "other"` produced `shareAlike: false` -- asserting
 * an absence of obligation nobody established. A share-alike catalog that
 * does not use an SPDX id would be reported as free of obligation, which is
 * the same silent-under-reporting failure as the attribution casing hazard.
 * @param {unknown} spdxId
 */
function isDeterminateLicense(spdxId) {
  if (typeof spdxId !== 'string') return false;
  const v = spdxId.trim();
  if (!v) return false;
  return v !== 'other' && v !== 'proprietary' && v !== 'various' && v !== 'unknown';
}

/** `assets[*].roles` is documented as an array on every real STAC asset, but tolerate its absence. */
function hasRole(asset, role) {
  return Array.isArray(asset?.roles) && asset.roles.includes(role);
}

/**
 * The `cng:index_spec` values task 8 accepts for a gazetteer's own declared
 * PLANNING sidecar -- a published `cng-pqidx/1.x` index of the
 * gazetteer-index (or prominent-index) parquet's own footer, read by
 * `@cngeo/spec`'s `cng-pqidx` reader (moved there from extract-core,
 * task 7). This is discovery only: nothing here fetches it.
 *
 * **Any MINOR version of major 1**, deliberately, because that is what the
 * reader this discovery feeds already accepts: `parseParquetIndex` matches
 * `cng-pqidx/1.<n>` on the fetched document (spec-draft §6.8 rule 1, "only
 * a MAJOR bump means refuse"), and this branch adds a block the spec-draft
 * itself labels "pqidx 1.1, additive". Matching the exact string `1.0`
 * here meant a publisher who followed §6.9 and wrote
 * `"cng:index_spec": "cng-pqidx/1.1"` in their Collection got the feature
 * silently disabled by DISCOVERY, on a document the READER would have
 * accepted -- and, because the legacy-manifest path validates no spec
 * string at all, got it only in STAC (review finding I2).
 */
const PLANNING_INDEX_SPEC_PATTERN = /^cng-pqidx\/1\.\d+$/;

/**
 * Find a declared planning sidecar bound to one gazetteer asset, by KEY --
 * mirrors extract-core's `indexAssetFor` (`partitions.js`): an asset with
 * `roles` including `'index'` and `cng:indexes` equal to the bound asset's
 * own key in `collection.assets`, never inferred from a naming convention.
 *
 * Unlike `indexAssetFor`, a `cng:index_spec` this build does not recognise
 * -- including one simply absent -- is not treated as "assume compatible".
 * There is no reader-fallback argument for being lenient here the way
 * there is in extract-core (a part is still read from its own footer when
 * its index is skipped): this is pure manifest discovery, recorded for a
 * Geocoder that will fetch it lazily later (task 9), so a binding this
 * loader cannot vouch for is recorded as IGNORED, with why, rather than
 * recorded as usable on a guess.
 *
 * A spec mismatch does NOT stop the search -- it `continue`s past the
 * candidate, exactly like `indexAssetFor`'s own `if (spec !== undefined &&
 * spec !== INDEX_ASSET_SPEC) continue;` -- so two `roles: ['index']`
 * assets bound to the same key (a stale one left behind by a republish,
 * say) still find the valid one regardless of which comes first in
 * `collection.assets`. Only when NO bound candidate has a valid spec is
 * anything reported as ignored, and then it names the FIRST invalid
 * candidate encountered (declaration order) -- an arbitrary but
 * deterministic choice among what are, in that case, already-rejected
 * candidates; nothing downstream reads more than one of them.
 *
 * @param {[string, Record<string, unknown>][]} assetEntries `Object.entries(collection.assets)`
 * @param {string} dataKey the key (in `collection.assets`) of the asset a sidecar would describe
 * @param {(href: string) => string} resolveHref
 * @returns {{ planningIndex?: { url: string, spec: string }, ignored?: { url: string, reason: string } }}
 */
function resolvePlanningIndex(assetEntries, dataKey, resolveHref) {
  let firstInvalid;
  for (const [, asset] of assetEntries) {
    if (!asset || typeof asset !== 'object') continue;
    if (!hasRole(asset, 'index')) continue;
    if (asset['cng:indexes'] !== dataKey) continue;
    if (typeof asset.href !== 'string' || !asset.href) continue;
    const url = resolveHref(asset.href);
    const spec = asset['cng:index_spec'];
    if (typeof spec === 'string' && PLANNING_INDEX_SPEC_PATTERN.test(spec)) {
      return { planningIndex: { url, spec } };
    }
    if (!firstInvalid) {
      firstInvalid = {
        ignored: {
          url,
          reason: spec === undefined ? 'bound by cng:indexes, but declares no cng:index_spec' : `unsupported cng:index_spec "${spec}"`,
        },
      };
    }
  }
  return firstInvalid ?? {};
}

/**
 * Apply `resolvePlanningIndex`'s result onto a manifest's `index` or
 * `prominent_index` entry (mutates `target` in place): `planning_index`
 * when accepted, `planning_index_ignored` when a binding was found but
 * rejected, or neither key at all when there was no binding (design doc's
 * "no binding -> undefined" -- silent, not a reason to report).
 * @param {Record<string, unknown>} target
 * @param {[string, Record<string, unknown>][]} assetEntries
 * @param {string|undefined} dataKey
 * @param {(href: string) => string} resolveHref
 */
function attachPlanningIndex(target, assetEntries, dataKey, resolveHref) {
  if (dataKey === undefined) return;
  const { planningIndex, ignored } = resolvePlanningIndex(assetEntries, dataKey, resolveHref);
  if (planningIndex) target.planning_index = planningIndex;
  else if (ignored) target.planning_index_ignored = ignored;
}

/**
 * Normalise a STAC Collection declaring the `gazetteer`/`gazetteer-boundaries`
 * extensions (issue #1) into the bespoke internal manifest shape that the
 * rest of geocoder-core already consumes (`REQUIRED_COLUMNS`/`assertSchema`
 * above, and every `manifest.*` read in geocoder.js/geometry-resolver.js).
 * This is the ONLY place that shape-shifts: nothing downstream of
 * `loadManifest` needs to know a Collection was ever involved.
 *
 * @param {Record<string, unknown>} collection
 * @param {string} collectionUrl the URL the Collection document was fetched
 *   from -- relative asset `href`s are resolved against this, per the STAC
 *   spec (an asset href is relative to the document that declares it).
 * @returns {Record<string, unknown>} the internal manifest shape
 */
export function normalizeStacGazetteerCollection(collection, collectionUrl) {
  const assets = collection.assets ?? {};
  const assetEntries = Object.entries(assets);
  const assetList = Object.values(assets);

  const indexCandidateEntries = assetEntries.filter(([, a]) => hasRole(a, 'gazetteer-index'));
  const indexEntry = indexCandidateEntries.find(([, a]) => !hasRole(a, 'prominent'));
  const prominentEntry = indexCandidateEntries.find(([, a]) => hasRole(a, 'prominent'));
  const indexAsset = indexEntry?.[1];
  const prominentAsset = prominentEntry?.[1];

  if (!indexAsset) {
    throw new CngError(
      'STAC Collection declares the gazetteer extension but has no asset with roles including "gazetteer-index".',
      'INDEX_SCHEMA_MISMATCH',
      { context: { collectionId: collection.id, missing: 'gazetteer-index asset' } },
    );
  }

  const resolveHref = (href) => resolveManifestUrl(collectionUrl, href);

  const manifest = {
    source: collection.id,
    rows: indexAsset['table:row_count'],
    levels: collection['gazetteer:levels'],
    index: {
      url: resolveHref(indexAsset.href),
      size: indexAsset['file:size'],
      row_groups: indexAsset['gazetteer:row_groups'],
      row_group_rows: indexAsset['gazetteer:row_group_rows'],
      feature_id_column: indexAsset['gazetteer:feature_id_column'] ?? 'feature_id',
      footer_metadata_bytes: indexAsset['gazetteer:footer_metadata_bytes'],
    },
  };
  // Task 8, "declare a planning sidecar in the manifest": a `cng-pqidx/1.0`
  // sidecar of the gazetteer-index parquet's OWN footer, bound by
  // `cng:indexes` to this asset's key (`indexEntry[0]`) -- discovered here,
  // fetched lazily by the Geocoder later (task 9), same division of labor
  // as `gazetteer:aliases` -> `{ href }` above.
  attachPlanningIndex(manifest.index, assetEntries, indexEntry?.[0], resolveHref);

  if (collection.version !== undefined) {
    manifest.index_version = collection.version;
    manifest.catalog_version = collection.version;
  }
  if (collection['gazetteer:stats_truncated'] !== undefined) {
    manifest.stats_truncated = collection['gazetteer:stats_truncated'];
  }
  if (collection['gazetteer:dropped_unnamed'] !== undefined) {
    manifest.dropped_unnamed = collection['gazetteer:dropped_unnamed'];
  }

  // The address half of the extension (proposed for `gazetteer` v1.1.0,
  // all five fields optional and additive -- a v1.0.0 Collection, which
  // every published one is today, simply leaves all of these `undefined`
  // and `address.js` falls back to its documented heuristics). Carried
  // through verbatim rather than interpreted here: `loadManifest` is the
  // shape-shifting seam, and deciding what a declaration *means* belongs
  // in `address.js`, where it is a pure function anyone can unit test.
  //
  // `gazetteer:aliases` may instead be an asset reference
  // (`{ "href": … }`, or an asset with role `gazetteer-aliases`), because
  // a full folding table for a locale is kilobytes of JSON that has no
  // business inflating a Collection document every client fetches. Only
  // the resolved URL is recorded here; the fetch is the Geocoder's, and
  // it is lazy.
  const aliasesAsset = assetList.find((a) => hasRole(a, 'gazetteer-aliases'));
  const declaredAliases = collection['gazetteer:aliases'];
  if (declaredAliases && typeof declaredAliases === 'object' && typeof declaredAliases.href === 'string') {
    manifest.aliases = { href: resolveHref(declaredAliases.href) };
  } else if (declaredAliases !== undefined) {
    manifest.aliases = declaredAliases;
  } else if (aliasesAsset?.href) {
    manifest.aliases = { href: resolveHref(aliasesAsset.href) };
  }
  // Candidate C (task 15): a `cng-gazvocab/1.0` VOCABULARY sidecar -- the
  // distinct first tokens of the index's `name_norm` column, each with the
  // row-group span it occupies. It is what gives a range-mode catalog with
  // no `prominent_index` a typo/fuzzy fallback at all: there is nothing
  // resident in memory to Jaro-Winkler against, and the fallback has never
  // been allowed to range-read, so today such a catalog silently has no
  // fuzzy correction (see `_fuzzyRows` in geocoder.js). Declared exactly
  // like `gazetteer:aliases`' asset form and for the same reason -- only
  // the resolved URL is recorded here; the fetch is the Geocoder's, and it
  // is lazy (first fuzzy NEED, never `load()`).
  //
  // Role-based, not `cng:indexes`-bound like the planning sidecar: a
  // vocabulary describes the index's *contents*, not its footer byte
  // layout, and a Collection has one gazetteer index, so there is nothing
  // for a key binding to disambiguate. The document's own
  // `source.byte_length` is what ties it to a particular build of the
  // parquet, checked when it is read.
  const vocabularyAsset = assetList.find((a) => hasRole(a, 'gazetteer-vocabulary'));
  if (vocabularyAsset?.href) {
    manifest.vocabulary = { url: resolveHref(vocabularyAsset.href) };
  }
  if (collection['gazetteer:range_encoding'] !== undefined) {
    manifest.range_encoding = collection['gazetteer:range_encoding'];
  }
  if (collection['gazetteer:postal_pattern'] !== undefined) {
    manifest.postal_pattern = collection['gazetteer:postal_pattern'];
  }
  if (collection['gazetteer:classes'] !== undefined) {
    manifest.classes = collection['gazetteer:classes'];
  }
  if (collection['gazetteer:labels'] !== undefined) {
    manifest.labels = collection['gazetteer:labels'];
  }

  if (prominentAsset) {
    manifest.prominent_index = {
      url: resolveHref(prominentAsset.href),
      size: prominentAsset['file:size'],
      row_count: prominentAsset['table:row_count'],
      row_groups: prominentAsset['gazetteer:row_groups'],
      row_group_rows: prominentAsset['gazetteer:row_group_rows'],
      feature_id_column: prominentAsset['gazetteer:feature_id_column'] ?? 'feature_id',
      footer_metadata_bytes: prominentAsset['gazetteer:footer_metadata_bytes'],
    };
    // Same binding, against the PROMINENT asset's own key, so a planning
    // sidecar of the prominent subset (which has its own, smaller footer)
    // lands on `prominent_index`, never on `index`.
    attachPlanningIndex(manifest.prominent_index, assetEntries, prominentEntry?.[0], resolveHref);
  }

  // Boundaries: one source asset per level x variant, flattened in the
  // extension's own shape; grouped back into this loader's nested
  // `{ level, ..., full: {...}, display: {...} }` shape, one entry per
  // level.
  const boundaryAssets = assetList.filter((a) => hasRole(a, 'gazetteer-boundaries'));
  const byLevel = new Map();
  for (const asset of boundaryAssets) {
    const level = asset['gazetteer:level'];
    let entry = byLevel.get(level);
    if (!entry) {
      entry = {
        level,
        geometry_column: asset['gazetteer:geometry_column'],
        // `null` is a legal, meaningful value (CGAZ ADM0 has no id column
        // at all) and must be preserved exactly -- never coerced to
        // `undefined` (which would silently fall back to the
        // `'feature_id'` default elsewhere) and never defaulted here.
        feature_id_column: 'gazetteer:feature_id_column' in asset ? asset['gazetteer:feature_id_column'] : undefined,
        index_key_column: asset['gazetteer:index_key_column'],
        country_column: asset['gazetteer:country_column'],
        row_group_rows: asset['gazetteer:row_group_rows'],
      };
      byLevel.set(level, entry);
    }
    const variant = asset['gazetteer:variant'];
    entry[variant] = {
      url: resolveHref(asset.href),
      size: asset['file:size'],
      row_count: asset['table:row_count'],
      row_groups: asset['gazetteer:row_groups'],
      footer_metadata_bytes: asset['gazetteer:footer_metadata_bytes'],
    };
  }
  manifest.boundaries = [...byLevel.values()].sort((a, b) => a.level - b.level);

  // Attribution: one entry, derived from the Collection's `license` plus
  // `providers[]` (design doc / issue #1, "What this lets us delete").
  const providers = Array.isArray(collection.providers) ? collection.providers : [];
  const attributionProvider = providers.find((p) => Array.isArray(p.roles) && (p.roles.includes('producer') || p.roles.includes('licensor')));
  const shareAlike = isShareAlikeLicense(collection.license);
  const shareAlikeDetermined = isDeterminateLicense(collection.license);
  // `sci:citation` (the Scientific Citation extension) is the idiomatic home
  // for a full attribution string, and it is what a CC-BY licence actually
  // obliges a UI to display -- geoBoundaries' is a paper citation with a DOI.
  // STAC's `providers[].name` cannot hold that, so prefer the citation and
  // fall back to the provider only when there is none. Losing this would be
  // a licence-compliance regression, not a cosmetic one: AGENTS.md calls
  // `provenance.attribution` "what your UI MUST display".
  const citation = typeof collection['sci:citation'] === 'string' ? collection['sci:citation'].trim() : '';
  const textParts = [];
  if (citation) {
    textParts.push(citation);
  } else {
    if (attributionProvider?.name) textParts.push(attributionProvider.name);
    if (attributionProvider?.description) textParts.push(attributionProvider.description);
  }
  const doi = typeof collection['sci:doi'] === 'string' ? collection['sci:doi'] : undefined;
  manifest.attribution = [
    {
      text: textParts.join(' — '),
      license: collection.license,
      url: attributionProvider?.url,
      ...(doi ? { doi } : {}),
      shareAlike,
      share_alike: shareAlike,
      // false means "we could not tell from this license", NOT "no
      // obligation". A UI should surface the license text rather than
      // implying the output is obligation-free.
      shareAlikeDetermined,
    },
  ];

  return manifest;
}

/**
 * A manifest URL may itself be relative (e.g. `'./data/index.json'`, the
 * common case for a same-origin zero-build page). `URL(rel, base)`
 * requires an absolute base, so resolve against `location.href` first
 * when running in a browser; outside one, the caller must pass an
 * absolute URL.
 */
export function toAbsoluteUrl(url) {
  if (typeof location !== 'undefined' && location.href) return new URL(url, location.href).toString();
  return new URL(url).toString();
}

/** Resolve a manifest-relative URL against the manifest's own (possibly relative) URL. */
export function resolveManifestUrl(manifestUrl, relativeUrl) {
  return new URL(relativeUrl, toAbsoluteUrl(manifestUrl)).toString();
}

/**
 * Project one decoded index row onto the canonical schema (design doc
 * §6.2) that `ranking.js`/`geocoder.js` read from -- `row.feature_id`,
 * `row.source`, etc. Not every published index literally has those column
 * names: geoboundaries-catalog's names index calls its stable id column
 * `shape_id` (matching its boundary files' `shapeID`), declared in the
 * manifest as `index.feature_id_column`, and carries no `source` column
 * at all, because it has exactly one source and repeats nothing on every
 * row. `defaultSource` (the manifest's own top-level `source` field)
 * fills that in.
 * @param {Record<string, unknown>} row
 * @param {{ featureIdColumn: string, defaultSource?: string }} opts
 */
function projectRow(row, { featureIdColumn, defaultSource }) {
  let out = row;
  if (featureIdColumn !== 'feature_id') {
    const { [featureIdColumn]: featureId, ...rest } = row;
    out = { ...rest, feature_id: featureId };
  }
  if (out.source === undefined && defaultSource !== undefined) {
    out = { ...out, source: defaultSource };
  }
  return out;
}

function assertSchema(firstRow, { featureIdColumn, defaultSource } = {}) {
  const idColumn = featureIdColumn ?? 'feature_id';
  const sourceColumnPresent = 'source' in firstRow;
  for (const col of REQUIRED_COLUMNS) {
    if (col === 'feature_id') {
      if (!(idColumn in firstRow)) {
        throw new CngError(`Index parquet is missing required column "${idColumn}" (declared as the feature-id column).`, 'INDEX_SCHEMA_MISMATCH', {
          context: { column: idColumn },
        });
      }
      continue;
    }
    if (col === 'source' && !sourceColumnPresent) {
      if (defaultSource === undefined) {
        throw new CngError('Index parquet has no "source" column, and the manifest has no top-level "source" to default it from.', 'INDEX_SCHEMA_MISMATCH', {
          context: { column: 'source' },
        });
      }
      continue; // synthesized from the manifest's `source` field instead
    }
    if (!(col in firstRow)) {
      throw new CngError(`Index parquet is missing required column "${col}".`, 'INDEX_SCHEMA_MISMATCH', {
        context: { column: col },
      });
    }
  }
}

/**
 * Direct-child (top-level, physical) column names of a parquet footer's
 * flat `schema` array (thrift `SchemaElement[]`, `schema[0]` the synthetic
 * root). A struct/group column's own leaf fields are flattened inline,
 * immediately after it, in the same array -- naively mapping every
 * element's `.name` would list a struct's children as columns of their
 * own (`bbox`, *and* `xmin`/`ymin`/`xmax`/`ymax`, if a catalog ever ships
 * a struct-shaped `bbox`), which `parquetReadObjects`'s `columns` option
 * does not accept: only real top-level names. This walk treats every
 * group as ONE column, by skipping its flattened subtree.
 * @param {readonly { name: string, num_children?: number }[]} schema
 * @returns {string[]}
 */
function topLevelSchemaColumnNames(schema) {
  /** Element count of the subtree rooted at `schema[index]`, itself included. */
  function subtreeSize(index) {
    const numChildren = schema[index].num_children ?? 0;
    let size = 1;
    let seen = 0;
    while (seen < numChildren) {
      size += subtreeSize(index + size);
      seen += 1;
    }
    return size;
  }
  const names = [];
  let i = 1; // schema[0] is the synthetic root
  while (i < schema.length) {
    names.push(schema[i].name);
    i += subtreeSize(i);
  }
  return names;
}

/**
 * The `columns` projection a range-mode group read asks `parquetReadObjects`
 * for (task 5, "projected group reads"): `CONTRACT_COLUMNS`
 * (types.js) -- with `feature_id` requested under whatever name the
 * manifest's `index.feature_id_column` actually renamed it to -- unioned
 * with any columns a catalog's `gazetteer:range_encoding.columns` renamed
 * (`rangeEncodingColumns`, the resolved encoding's actual `addr_low`/
 * `addr_high`/`addr_parity` column names, when they differ from the
 * contract's own), intersected against the file's own top-level schema
 * columns -- so a column the file does not have is never requested
 * (`parquetReadObjects` throws on an unknown column name) and a
 * publisher's extras (Overture's `geometry` point column, anything else
 * not on this list) are never decoded.
 *
 * Empty-safe, but NOT by returning an empty array: hyparquet's
 * `parquetReadObjects({ columns: [] })` means "decode nothing", not "no
 * filter" (hyparquet/src/plan.js) -- so a schema with none of the wanted
 * columns (every contract column missing) returns `undefined` instead,
 * which `readRangeGroupUncached` reads as "don't pass a `columns` option at
 * all" and falls back to the old, unprojected full-column read. Before
 * this task such a catalog would decode every one of its (oddly-named)
 * real columns; this keeps that, rather than silently decoding zero
 * columns on every row. The range path does no schema pre-flight today
 * (only `loadFullIndex` calls `assertSchema`), so this is "surface
 * downstream exactly as it always has", same as before this projection
 * existed at all.
 * @param {readonly { name: string, num_children?: number }[]} schema
 * @param {{ featureIdColumn?: string, rangeEncodingColumns?: readonly string[] }} [options]
 * @returns {string[]|undefined}
 */
function rangeProjectionColumns(schema, { featureIdColumn = 'feature_id', rangeEncodingColumns = [] } = {}) {
  const wanted = new Set(CONTRACT_COLUMNS.map((col) => (col === 'feature_id' ? featureIdColumn : col)));
  for (const col of rangeEncodingColumns) {
    if (typeof col === 'string' && col) wanted.add(col);
  }
  const topLevel = new Set(topLevelSchemaColumnNames(schema));
  const projected = [...wanted].filter((col) => topLevel.has(col));
  return projected.length ? projected : undefined;
}

/**
 * Full-load strategy: fetch the whole index parquet, decode every row,
 * return an in-memory structure ready for binary-search prefix queries.
 * @param {string} parquetUrl
 * @param {typeof fetch} fetchImpl
 * @param {{ featureIdColumn?: string, defaultSource?: string }} [options] see `projectRow`.
 */
export async function loadFullIndex(parquetUrl, fetchImpl, options = {}) {
  const featureIdColumn = options.featureIdColumn ?? 'feature_id';
  const { defaultSource } = options;
  const { hyparquet, compressors } = await loadHyparquet();
  const t0 = performance.now();
  const res = await fetchImpl(parquetUrl);
  if (!res.ok) {
    throw new CngError(`Index parquet fetch failed: HTTP ${res.status}`, 'INDEX_FETCH_FAILED', {
      context: { status: res.status, url: parquetUrl },
    });
  }
  const buf = await res.arrayBuffer();
  let rows;
  try {
    rows = await hyparquet.parquetReadObjects({ file: buf, compressors });
  } catch (cause) {
    throw new CngError('Failed to decode index parquet.', 'INDEX_SCHEMA_MISMATCH', { cause });
  }
  if (rows.length > 0) {
    assertSchema(rows[0], { featureIdColumn, defaultSource });
    rows = rows.map((r) => projectRow(r, { featureIdColumn, defaultSource }));
  }
  const nameNorms = rows.map((r) => r.name_norm);
  // Builder guarantee check (design doc §6.3 item 1): ascending, byte-wise.
  for (let i = 1; i < nameNorms.length; i++) {
    if (nameNorms[i - 1] > nameNorms[i]) {
      throw new CngError('Index parquet is not sorted ascending by name_norm.', 'INDEX_SCHEMA_MISMATCH', {
        context: { atRow: i },
      });
    }
  }
  const loadMs = performance.now() - t0;
  return { strategy: 'full', rows, nameNorms, bytes: buf.byteLength, loadMs };
}

/** Binary search a sorted array of strings for the half-open range starting with `prefix`. */
function lowerBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** [start, end) indices of entries starting with `prefix` in a sorted array. */
export function prefixRange(arr, prefix) {
  const start = lowerBound(arr, prefix);
  const end = lowerBound(arr, prefix + '￿');
  return [start, end];
}

/**
 * Range-request strategy: read the parquet footer only, bucket row groups
 * by their name_norm min/max statistics, and fetch just the candidate
 * group(s) per query.
 * @param {string} parquetUrl
 * @param {typeof fetch} fetchImpl
 * @param {number} initialFetchSize
 * @param {{ featureIdColumn?: string, defaultSource?: string, byteLength?: number, groupCacheSize?: number, rangeEncodingColumns?: readonly string[], sidecar?: { url: string, spec: string }, onStale?: (detail: Record<string, unknown>) => void }} [options] see
 *   `projectRow` in the full-load path above for `featureIdColumn`/`defaultSource` (carried on the
 *   returned handle so `searchRangeIndex` can project its rows onto the same canonical schema).
 *   `byteLength`, when given, is the manifest's own declared `index.size` -- passed straight
 *   through to hyparquet's `asyncBufferFromUrl`, which otherwise issues a HEAD request just to
 *   learn a size the manifest already answered. `undefined` (the default, and what a non-numeric
 *   declared size is coerced to by the caller) reproduces today's behavior exactly: hyparquet
 *   HEADs for it.
 *   `groupCacheSize`, when given, sizes the row-group LRU attached to the returned handle
 *   (`handle.groupCache`, see `createGroupCache`) -- `GeocoderOptions.groupCacheSize` (or its
 *   `addresses.groupCacheSize` alias), threaded through. `undefined` falls back to
 *   `createGroupCache`'s own default (`DEFAULT_GROUP_CACHE_SIZE`, further down this file).
 *   `rangeEncodingColumns` (task 5, "projected group reads"), when given, is unioned into the
 *   `columns` projection every group read below now requests (`handle.columns`, see
 *   `rangeProjectionColumns`) -- the resolved `gazetteer:range_encoding.columns`' actual
 *   `addr_low`/`addr_high`/`addr_parity` column names, when a catalog renamed them away from the
 *   contract's own. `undefined` (the default) means no renamed address columns to add.
 *   `sidecar` (task 9), when given, is the manifest's declared planning index
 *   (`manifest.index.planning_index`, recorded by task 8): `{ url, spec }`, always
 *   `cng-pqidx/1.0`. The plan is then built from that document instead of the parquet's
 *   footer -- no HEAD, no footer GET -- and `options.byteLength` is superseded by the
 *   sidecar's own `file.byte_length`. ANY failure (fetch, parse, coverage, statistics)
 *   falls back to the footer path and appends a `PLANNING_INDEX_FAILED` entry to
 *   `handle.warnings`; `handle.planningSource` says which path won.
 *   `onStale` is called, at most once per handle, when a group read's range response
 *   shows the file is no longer the one the sidecar describes (see `staleCheckedFetch`);
 *   that read then fails with `INDEX_FETCH_FAILED` / `context.reason: 'index-stale'`
 *   rather than decoding at the wrong offsets. Only the sidecar path can fire it.
 */
// ---------------------------------------------------------------------------
// Task 9: planning the range index from a published `cng-pqidx/1.0` sidecar.
//
// The range path has always learnt its row-group layout from the parquet's
// OWN footer: one range GET of `initialFetchSize` bytes (64 KB tuned, 512 KB
// if the manifest declares nothing), plus -- before task 3 -- a HEAD just for
// the length. A published PLANNING SIDECAR carries exactly the facts that
// read is for: `row_groups.num_rows` (the cumulative row offsets) and
// `columns[name_norm].min/max` (the per-group statistics `findCandidateGroups`
// binary-searches). Reading it instead costs ONE request for a document of a
// few hundred KB at most, and retires both the HEAD and the footer GET:
// `file.byte_length` answers the first and `metadataFromIndex` the second.
//
// Two rules this path lives by, both of which the fallback below exists for:
//
//  1. **Identical answers, or no sidecar.** A plan built from a sidecar must
//     select the same row groups and decode the same rows as a plan built
//     from the footer -- so anything less than a full, statistics-carrying
//     cover of the columns this package projects is refused outright and the
//     footer is read instead. A faster plan that answers differently is not
//     an optimisation, it is a bug with a stopwatch.
//  2. **Never fatal.** Every refusal, and every failure to fetch or parse,
//     falls back to the footer path and reports itself as a
//     `PLANNING_INDEX_FAILED` warning on the handle -- the same shape, and
//     the same non-fatal treatment, as `PROMINENT_INDEX_FAILED`. A sidecar
//     is an accelerator; a catalog that publishes a broken one is still a
//     catalog this geocoder reads.
// ---------------------------------------------------------------------------

/**
 * A sidecar this loader will not plan from, with `reason` -- the value that
 * reaches the `PLANNING_INDEX_FAILED` warning. Not a `CngError`: nothing
 * here is a public failure, since every one of these is caught one frame
 * up and turned into a footer read (mirrors `@cngeo/spec`'s own
 * `ParquetIndexError`, whose `'spec'`/`'invalid'` reasons pass straight
 * through this class).
 */
class PlanningIndexUnusable extends Error {
  /** @param {string} reason @param {string} message @param {unknown} [cause] */
  constructor(reason, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PlanningIndexUnusable';
    this.reason = reason;
  }
}

/**
 * How far apart two `Last-Modified` stamps may be and still name one file.
 * Lifted, value and reasoning both, from `@cngeo/extract-core`'s
 * `parquet-io.js` (`MAX_MTIME_SKEW_MS`): replicas of one object can disagree
 * by a second, and a read of a large index makes many requests, so an exact
 * comparison fails in practice every time. A republished file lands minutes
 * or hours away, nowhere near this window; the byte-length test below is
 * unaffected and stays absolute.
 */
const MAX_MTIME_SKEW_MS = 2000;

/** Whether two `Last-Modified` values name different versions of a file. @param {string} planned @param {string} seen */
function mtimeSaysRewritten(planned, seen) {
  if (planned === seen) return false;
  const a = Date.parse(planned);
  const b = Date.parse(seen);
  if (Number.isNaN(a) || Number.isNaN(b)) return true;
  return Math.abs(a - b) > MAX_MTIME_SKEW_MS;
}

/**
 * A `fetch` for reads planned from a sidecar. A sidecar is a map of byte
 * offsets into one version of one file; a read at those offsets into a
 * REPUBLISHED file decodes garbage, or -- far worse -- decodes plausibly
 * wrong rows, and this path has no footer read of its own to notice.
 *
 * Two things a range response can show (the same two, for the same reasons,
 * as extract-core's `sizeCheckedFetch`):
 *   - the file's current total size, from `Content-Range: bytes a-b/TOTAL`,
 *     or a `416` saying the range is gone -- absolute, no tolerance;
 *   - its `Last-Modified`, when the sidecar declared one, beyond
 *     `MAX_MTIME_SKEW_MS`. A browser can always read this header; it can
 *     read `Content-Range` only where the host exposes it, which GitHub
 *     Pages, for one, does not -- so on such a host this is the only one of
 *     the two tests that runs.
 *
 * On a mismatch it calls `onStale` -- **once per handle**, however many
 * concurrent group reads see it, since the flag lives in this closure and
 * this closure is made once per handle -- and then THROWS, before a byte is
 * decoded. The throw is the point: the caller's retry (the `Geocoder`
 * re-plans from the footer and re-runs the query) is what turns a stale
 * plan into a right answer, and a silently-returned response would instead
 * produce a wrong one.
 *
 * @param {typeof fetch} fetchImpl
 * @param {string} url the parquet's URL
 * @param {{ byteLength: number, lastModified: string|null, sidecarUrl: string, onStale?: (detail: Record<string, unknown>) => void }} plan
 */
function staleCheckedFetch(fetchImpl, url, plan) {
  let fired = false;
  return async (input, init) => {
    const res = await fetchImpl(input, init);
    const total = /\/(\d+)\s*$/.exec(res.headers?.get?.('content-range') ?? '')?.[1];
    const actualBytes = total === undefined ? null : Number(total);
    const modified = res.headers?.get?.('last-modified') ?? null;
    const resized = res.status === 416 || (actualBytes !== null && actualBytes !== plan.byteLength);
    const rewritten = Boolean(plan.lastModified && modified && mtimeSaysRewritten(plan.lastModified, modified));
    if (!resized && !rewritten) return res;
    const detail = {
      url,
      indexUrl: plan.sidecarUrl,
      reason: 'index-stale',
      staleReason: resized ? 'byte-length' : 'last-modified',
      plannedBytes: plan.byteLength,
      actualBytes,
      plannedLastModified: plan.lastModified,
      lastModified: modified,
    };
    if (!fired) {
      fired = true;
      // A handler that throws must not become this read's failure: the
      // read has its own, more specific one to report, just below.
      try {
        plan.onStale?.(detail);
      } catch {
        /* the handler's problem, not this read's */
      }
    }
    throw new CngError(
      `${url} is not the file ${plan.sidecarUrl} describes; the plan built from that planning index has been dropped.`,
      'INDEX_FETCH_FAILED',
      { retryable: true, context: detail },
    );
  };
}

/**
 * Plan a range handle from a declared sidecar, or throw
 * `PlanningIndexUnusable`. Never reads the parquet: `asyncBufferFromUrl`
 * with a known `byteLength` issues no request at all, and the metadata comes
 * from the document.
 * @param {string} parquetUrl
 * @param {typeof fetch} fetchImpl
 * @param {{ sidecar: { url: string }, featureIdColumn: string, onStale?: (detail: Record<string, unknown>) => void, rangeEncodingColumns?: readonly string[] }} options
 */
async function planFromSidecar(parquetUrl, fetchImpl, options) {
  const sidecarUrl = options.sidecar.url;

  let res;
  try {
    res = await fetchImpl(sidecarUrl, { cache: 'no-store' });
  } catch (cause) {
    throw new PlanningIndexUnusable('fetch-failed', `Planning index fetch failed: ${cause?.message ?? cause}`, cause);
  }
  if (!res.ok) throw new PlanningIndexUnusable('fetch-failed', `Planning index fetch failed: HTTP ${res.status}`);

  let text;
  try {
    text = await res.text();
  } catch (cause) {
    throw new PlanningIndexUnusable('fetch-failed', `Planning index body could not be read: ${cause?.message ?? cause}`, cause);
  }

  let index;
  try {
    // Text, not `res.json()`, so that "the URL served an HTML error page"
    // is this module's `'invalid'` rather than an opaque SyntaxError --
    // `parseParquetIndex` takes a raw string for exactly that reason.
    index = parseParquetIndex(text, { url: sidecarUrl });
  } catch (cause) {
    if (cause instanceof ParquetIndexError) throw new PlanningIndexUnusable(cause.reason, cause.message, cause);
    throw new PlanningIndexUnusable('invalid', `Planning index could not be parsed: ${cause?.message ?? cause}`, cause);
  }

  // --- identity: the document must describe THIS parquet ------------------
  //
  // Rule 1 ("identical answers, or no sidecar") has one structural hole the
  // checks below cannot see: a `cng:indexes` bound to the wrong asset, or a
  // hand-written manifest pointing `planning_index.url` at another file's
  // index. Such a document parses, covers its own file's columns and
  // carries real `name_norm` statistics -- it just describes a different
  // parquet, so every row group it names is at the wrong offset. The
  // `byte_length`/`Last-Modified` staleness check (`staleCheckedFetch`)
  // catches it on the first group read in all but a same-size coincidence;
  // `file.href` is the cheaper and exact test, and it is required on every
  // `cng-pqidx` document. Resolved against the SIDECAR's URL, because that
  // is what the document's own relative hrefs are relative to.
  let declaredHref;
  try {
    declaredHref = new URL(index.file.href, sidecarUrl).toString();
  } catch {
    throw new PlanningIndexUnusable('invalid', `Planning index declares an unresolvable file.href: ${index.file.href}`);
  }
  if (declaredHref !== parquetUrl) {
    throw new PlanningIndexUnusable(
      'invalid',
      `Planning index describes a different file: file.href resolves to ${declaredHref}, not ${parquetUrl}.`,
    );
  }

  // --- coverage: every contract column the FILE has must be covered ---------
  //
  // The brief says `indexCovers(index, CONTRACT_COLUMNS ∩ schema)`, where
  // `schema` is the sidecar's own (pruned) schema. Taken literally that is
  // nearly tautological -- `parseParquetIndex` already requires every
  // top-level column of the pruned schema to be named in
  // `coverage.columns`, so the intersection is covered by construction.
  // The check that actually bites is against the FILE's columns, which
  // `coverage.file_columns` names (§6.5's D4; `indexFromMetadata` always
  // emits it): a sidecar that covers `name_norm` alone, of a file that has
  // `bbox` and `level` too, is structurally valid and would plan reads
  // that silently decode fewer columns than the footer path does -- which
  // is rule 1 above, broken. `file_columns` absent (a hand-written
  // document) falls back to the pruned schema, i.e. the brief's literal
  // reading.
  const fileColumns = Array.isArray(index.coverage.file_columns) ? index.coverage.file_columns : topLevelSchemaColumnNames(index.schema);
  const available = new Set(fileColumns);
  const required = CONTRACT_COLUMNS
    .map((col) => (col === 'feature_id' ? options.featureIdColumn : col))
    .filter((col) => available.has(col));
  for (const col of options.rangeEncodingColumns ?? []) {
    if (typeof col === 'string' && col && available.has(col) && !required.includes(col)) required.push(col);
  }
  const covers = indexCovers(index, required);
  if (!covers.ok) {
    throw new PlanningIndexUnusable('coverage', `Planning index does not cover the column(s) this index is read by: ${covers.missing.join(', ')}`);
  }

  // --- statistics: `name_norm` min/max per group, or there is no plan ------
  //
  // `findCandidateGroups` IS a binary search over these. Without them the
  // footer path falls back to `['', '\uffff']` -- "this group could hold
  // anything" -- for every group, which is a correct but useless plan: every
  // query would read every row group. A sidecar that cannot do better than
  // that is not worth planning from, so it is refused and the footer read.
  const nameNorm = index.columns.find((c) => c.path === 'name_norm');
  const hasStats = index.coverage.statistics.includes('name_norm')
    && nameNorm
    && Array.isArray(nameNorm.min)
    && Array.isArray(nameNorm.max)
    // `String()` on a `{ b64 }` raw-bytes statistic (§6.6.1) would silently
    // yield "[object Object]" and mis-sort every group, so a non-string
    // statistic is refused rather than coerced.
    && nameNorm.min.every((v) => typeof v === 'string')
    && nameNorm.max.every((v) => typeof v === 'string');
  if (!hasStats) {
    throw new PlanningIndexUnusable('statistics', 'Planning index carries no usable per-row-group name_norm statistics.');
  }

  const numRows = index.row_groups.num_rows;
  if (numRows.length === 0) throw new PlanningIndexUnusable('invalid', 'Planning index declares no row groups.');
  const groups = [];
  let rowStart = 0;
  for (let g = 0; g < numRows.length; g++) {
    const n = Number(numRows[g]);
    groups.push({ rowStart, rowEnd: rowStart + n, min: nameNorm.min[g], max: nameNorm.max[g] });
    rowStart += n;
  }

  const { hyparquet } = await loadHyparquet();
  const byteLength = index.file.byte_length;
  const guardedFetch = staleCheckedFetch(fetchImpl, parquetUrl, {
    byteLength,
    lastModified: index.file.last_modified ?? null,
    sidecarUrl,
    onStale: options.onStale,
  });
  const file = await hyparquet.asyncBufferFromUrl({ url: parquetUrl, fetch: guardedFetch, byteLength, requestInit: { cache: 'no-store' } });

  return {
    file,
    metadata: metadataFromIndex(index),
    groups,
    rows: rowStart,
    byteLength,
    // Task 12: carried straight off the parsed sidecar document, for
    // `footerLevelBounds` (below) to read -- `computed_statistics` (a
    // publisher's data-derived population max / level min) and `geometry`
    // (a per-row-group bbox, native-footer OR data-derived; either is a
    // correct covering) are both `undefined` on a sidecar that declares
    // neither, which is exactly the null-safety `footerLevelBounds`
    // already has to honor for a footer-only handle.
    computedStatistics: index.computedStatistics,
    geometry: index.geometry,
  };
}

export async function openRangeIndex(parquetUrl, fetchImpl, initialFetchSize = 65_536, options = {}) {
  const { hyparquet } = await loadHyparquet();
  const t0 = performance.now();
  const featureIdColumn = options.featureIdColumn ?? 'feature_id';

  // Task 9: plan from the declared sidecar when there is one, and fall back
  // to the footer read below on ANY failure -- see `planFromSidecar` and the
  // section comment above it for the two rules this obeys. The warning is
  // carried on the handle rather than thrown: the geocoder emits it as a
  // `warning` event, exactly as it does `PROMINENT_INDEX_FAILED`.
  /** @type {{ code: string, reason: string, message: string, url: string, detail?: unknown }[]} */
  const warnings = [];
  if (options.sidecar?.url) {
    try {
      const planned = await planFromSidecar(parquetUrl, fetchImpl, { ...options, sidecar: options.sidecar, featureIdColumn });
      return {
        strategy: 'range',
        url: parquetUrl,
        file: planned.file,
        metadata: planned.metadata,
        groups: planned.groups,
        rows: planned.rows,
        computedStatistics: planned.computedStatistics,
        geometry: planned.geometry,
        loadMs: performance.now() - t0,
        featureIdColumn,
        defaultSource: options.defaultSource,
        groupCache: createGroupCache(options.groupCacheSize),
        columns: Array.isArray(planned.metadata.schema)
          ? rangeProjectionColumns(planned.metadata.schema, { featureIdColumn, rangeEncodingColumns: options.rangeEncodingColumns })
          : undefined,
        planningSource: 'sidecar',
        planningIndexUrl: options.sidecar.url,
        warnings,
      };
    } catch (err) {
      warnings.push({
        code: 'PLANNING_INDEX_FAILED',
        reason: err instanceof PlanningIndexUnusable ? err.reason : 'invalid',
        message: `Planning index unusable; planning from the parquet footer instead. ${err?.message ?? err}`,
        url: options.sidecar.url,
        detail: err,
      });
    }
  }

  const file = await hyparquet.asyncBufferFromUrl({ url: parquetUrl, fetch: fetchImpl, byteLength: options.byteLength, requestInit: { cache: 'no-store' } });
  // `geoparquet: false` for consistency with geometry-resolver.js (this
  // index file has no geometry column per design doc §6.1, so it's
  // defensive rather than load-bearing here). Also fixes a pre-existing
  // bug: `initialFetchSize` must be passed inside the options object --
  // `parquetMetadataAsync(file, initialFetchSize)` silently dropped it
  // (destructuring `{ initialFetchSize }` from a bare number yields
  // `undefined`), so the range path was always using hyparquet's default
  // 512KB speculative footer fetch, not the tuned 64KB this function
  // documents (design doc §6.3 item 9).
  const metadata = await hyparquet.parquetMetadataAsync(file, { initialFetchSize, geoparquet: false });
  const groups = [];
  let rowStart = 0;
  for (const rg of metadata.row_groups) {
    const col = rg.columns.find((c) => c.meta_data && c.meta_data.path_in_schema.join('.') === 'name_norm');
    const stats = col && col.meta_data && col.meta_data.statistics;
    const numRows = Number(rg.num_rows);
    groups.push({
      rowStart,
      rowEnd: rowStart + numRows,
      min: stats ? String(stats.min_value) : '',
      max: stats ? String(stats.max_value) : '￿',
    });
    rowStart += numRows;
  }
  if (groups.length === 0) {
    throw new CngError('Index parquet has no row groups.', 'INDEX_SCHEMA_MISMATCH');
  }
  const loadMs = performance.now() - t0;
  return {
    strategy: 'range',
    url: parquetUrl,
    file,
    metadata,
    groups,
    rows: rowStart,
    loadMs,
    featureIdColumn,
    defaultSource: options.defaultSource,
    groupCache: createGroupCache(options.groupCacheSize),
    // Task 5, "projected group reads": the `columns` every group read below
    // (`readRangeGroupUncached`) asks `parquetReadObjects` for, computed
    // once here rather than per read -- the schema never changes within one
    // handle's lifetime. `Array.isArray` guards a footer with no `schema`
    // array at all (a handful of pre-existing tests fake
    // `parquetMetadataAsync` down to just `row_groups`, never reading a
    // row) -- `undefined` there reproduces today's behavior exactly:
    // `readRangeGroupUncached` omits `columns` and hyparquet decodes every
    // column, same as before this task.
    columns: Array.isArray(metadata.schema) ? rangeProjectionColumns(metadata.schema, { featureIdColumn, rangeEncodingColumns: options.rangeEncodingColumns }) : undefined,
    // Task 9: how this plan was built, for `IndexInfo` and for measurement.
    // `'footer'` whether no sidecar was declared at all or a declared one
    // was refused -- `warnings` is what tells those two apart.
    planningSource: 'footer',
    warnings,
  };
}

/**
 * A small LRU of decoded-row-group-read promises, keyed by group index.
 *
 * Extracted from what was `Geocoder#_readAddressRangeGroup`'s own
 * `this._addressGroupCache` (follow-up task "plain-search row-group
 * cache"): the address ladder's repeated probes into the same
 * neighbourhood of the index, and a plain search's overlapping
 * keystroke-to-keystroke row groups, are the same problem -- the same
 * group fetched several times in one query, and again on the next one --
 * so there is now exactly ONE cache per range handle (`openRangeIndex`
 * attaches it as `handle.groupCache`), consulted by both `readRangeGroup`
 * (the address path, and this cache's own read primitive) and
 * `searchRangeIndex` (plain search), not two separate caches.
 *
 * Promise-valued and keyed by group index: the value is stored via
 * `set()` *before* the read it guards has settled, so two concurrent
 * callers asking for the same group share the one in-flight read instead
 * of issuing two. A failed read's promise is evicted (`delete()`) by the
 * caller so the next call retries rather than replaying the failure.
 * `get()` also refreshes recency on a hit, so eviction (inside `set()`,
 * once `maxEntries` is reached) always drops the least-recently-touched
 * entry.
 *
 * Default `maxEntries` is `DEFAULT_GROUP_CACHE_SIZE` (defined further
 * down, near `DEFAULT_RANGE_MAX_CANDIDATE_GROUPS`) -- NOT either
 * consumer's own per-query cap, deliberately: see that constant's doc
 * comment for why sizing this at exactly one consumer's cap lets the
 * other consumer's query evict it wholesale.
 * @param {number} [maxEntries]
 * @returns {{ get(index: number): Promise<object[]>|undefined, set(index: number, promise: Promise<object[]>): void, delete(index: number): void }}
 */
export function createGroupCache(maxEntries = DEFAULT_GROUP_CACHE_SIZE) {
  const map = new Map();
  return {
    get(index) {
      const cached = map.get(index);
      if (cached === undefined) return undefined;
      // Touch: move to the end of the Map's iteration order, which is
      // what `set`'s eviction below reads as "oldest".
      map.delete(index);
      map.set(index, cached);
      return cached;
    },
    set(index, promise) {
      if (!map.has(index) && map.size >= maxEntries) {
        map.delete(map.keys().next().value);
      }
      map.set(index, promise);
    },
    delete(index) {
      map.delete(index);
    },
  };
}

/** Which row-group indices could contain `prefix`, via a binary search over group [min,max]. */
export function findCandidateGroups(groups, prefix) {
  const hiBound = prefix + '￿';
  let lo = 0;
  let hi = groups.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (groups[mid].max < prefix) lo = mid + 1;
    else hi = mid;
  }
  const candidates = [];
  for (let i = lo; i < groups.length; i++) {
    if (groups[i].min > hiBound) break;
    candidates.push(i);
  }
  return candidates;
}

/**
 * Any group whose `maxPopulation` bound is at least this ranks above one
 * without, in `selectCandidateGroups`'s second tiebreak (design doc's
 * resolution 3) -- a coarse "this group might hold a big place" flag, not
 * a ranking score.
 */
export const POPULATION_THRESHOLD = 100_000;

/**
 * Reorder `order` (an array of group indexes, in SOME current order) by
 * one tier's score, touching only the positions that have a KNOWN score
 * for this tier -- every position whose score is `null` is left exactly
 * where it is, read or written by nothing below.
 *
 * This replaces a code-review finding (task 11, fix round 1): the first
 * shipped version of `selectCandidateGroups` used a single pairwise
 * comparator that "skipped" a tier whenever either side was unknown and
 * fell through to the next tier -- which is NOT a transitive (valid)
 * ordering relation once known and unknown values interleave. Three
 * candidates A (known, bad), B (unknown), C (known, good), in that name
 * order, produced a 3-cycle under that comparator (`A before B`, `B
 * before C`, but `C before A` once both sides are known) -- `Array.sort`'s
 * result for an inconsistent comparator is unspecified by the language
 * (engine- and array-size-dependent), and the shipped bug demonstrably
 * dropped the single BEST-bounded candidate while keeping the WORST one.
 *
 * The fix here does no pairwise comparison across known/unknown at all:
 * it collects the POSITIONS that have a known score, in their current
 * relative order; sorts the VALUES at exactly those positions ascending
 * by score (a plain real-number sort, always a valid total order, with
 * ties broken by current relative order -- i.e. stable); and writes them
 * back into the SAME positions, in that sorted sequence. A position with
 * an unknown score for this tier is never touched, so it can never be
 * "pushed" anywhere by a tier that has nothing to say about it -- it
 * keeps exactly the position the previous (less significant) tier, or
 * the base name order, already gave it.
 *
 * Applying tiers in order from LEAST to MOST significant, each as one
 * call to this function on the previous tier's output, gives the
 * standard stable multi-key sort (radix-sort) guarantee: the final order
 * is determined primarily by the LAST (most significant) tier applied,
 * with every earlier tier -- and, at the base, name order -- deciding
 * ties the later tiers had nothing to say about. The whole composition is
 * then a pure function of `(groups, candidates, bounds, viewport)`, never
 * of whatever order the caller's `candidates` array happened to arrive
 * in (also a reviewer finding: the buggy comparator produced three
 * different answers for three permutations of the same candidate set).
 * @param {number[]} order
 * @param {(groupIdx: number) => number|null} scoreOf lower is better; `null` = unknown (tier skipped for this element)
 * @returns {number[]} a new array; `order` is not mutated
 */
function applyTier(order, scoreOf) {
  const knownPositions = [];
  const knownEntries = [];
  order.forEach((groupIdx, pos) => {
    const score = scoreOf(groupIdx);
    if (score !== null) {
      knownPositions.push(pos);
      knownEntries.push({ groupIdx, score, i: knownEntries.length }); // `i`: current relative order, for a stable tie-break
    }
  });
  if (knownEntries.length < 2) return order.slice(); // nothing this tier could possibly reorder
  const sorted = knownEntries.slice().sort((a, b) => a.score - b.score || a.i - b.i);
  const result = order.slice();
  knownPositions.forEach((pos, i) => {
    result[pos] = sorted[i].groupIdx;
  });
  return result;
}

/**
 * `selectCandidateGroups`'s fill-order, over a set of candidates (already
 * in their canonical name-order base): `minLevel` ascending, then the
 * population-threshold flag (a group that might hold a place at or above
 * `POPULATION_THRESHOLD` ranks first), then viewport bbox overlap (only
 * when a `viewport` was passed), then name order -- applied as three
 * `applyTier` passes, least significant (viewport) first, most
 * significant (minLevel) last, per that function's own doc comment on
 * why this ordering of passes is what makes the whole thing transitive.
 * @param {number[]} order group indexes, already in name order
 * @param {{ minLevel?: (number|null)[], maxPopulation?: (number|null)[], bbox?: (import('@cngeo/spec').BBox|null)[] }} bounds
 * @param {import('@cngeo/spec').BBox} [viewport]
 * @returns {number[]}
 */
function rankByBounds(order, bounds, viewport) {
  let result = applyTier(order, (idx) => {
    if (!viewport) return null; // no viewport given: this tier has nothing to say about anyone
    const box = bounds.bbox?.[idx] ?? null;
    if (!box) return null;
    return bboxesIntersect(viewport, box) ? 0 : 1;
  });
  result = applyTier(result, (idx) => {
    const pop = bounds.maxPopulation?.[idx] ?? null;
    if (pop === null) return null;
    return pop >= POPULATION_THRESHOLD ? 0 : 1;
  });
  result = applyTier(result, (idx) => bounds.minLevel?.[idx] ?? null);
  return result;
}

/**
 * Order (and, under truncation, membership) for `searchRangeIndex`'s
 * candidate-group fetch, by bound score rather than blind name order
 * (design doc's resolution 3; task 11, "bounded selection in the
 * client"). Pure and handle-free, so it is unit-testable with synthetic
 * groups -- the only state it touches is `groups`/`candidates` themselves,
 * and always starts from `candidates` re-sorted to name order, so the
 * result never depends on what order the caller's `candidates` array
 * happened to arrive in.
 *
 * @param {readonly { min: string, max: string }[]} groups every group on
 *   the handle, indexed by group ordinal -- `bounds`' arrays use the same
 *   indexing.
 * @param {readonly number[]} candidates the group indexes
 *   `findCandidateGroups` returned for this query (already ascending, but
 *   not relied on -- see above).
 * @param {{
 *   cap?: number,
 *   queryNorm?: string,
 *   bounds?: { minLevel?: (number|null)[], maxPopulation?: (number|null)[], bbox?: (import('@cngeo/spec').BBox|null)[] } | null,
 *   viewport?: import('@cngeo/spec').BBox,
 * }} [options]
 * @returns {number[]} group indexes, in READ order -- the order
 *   `searchRangeIndex` should fetch them in, and (under truncation) the
 *   membership it should fetch at all.
 *
 * Per the design doc's resolution 3 text verbatim ("when candidates ≤ cap,
 * B changes read order only and the final set must be identical") rather
 * than the brief's own headline paraphrase of it (coordinator ruling,
 * task 11 fix round 1):
 *
 *  (a) `candidates.length <= cap`, `bounds == null` -- name order,
 *      verbatim (the identity-constraint path: untouched by this task).
 *  (a') `candidates.length <= cap`, `bounds` given -- the exact same SET
 *      as `candidates`, but reordered by bound score (exact-match groups
 *      first, then the rest ranked -- see (b) below): nothing is dropped,
 *      but a better-bounded group can land earlier in the read sequence,
 *      which is what lets it reach `_searchRangeRowsFirstWave`'s first
 *      wave sooner even on a query that never truncates.
 *  (b) truncated, `bounds` given -- every group whose `[min, max]` could
 *      contain `queryNorm` ITSELF (not just the prefix range
 *      `findCandidateGroups` matched on) is always kept, however many
 *      there are: an exact-match group might be the one answer this query
 *      has, and no bound score is worth dropping it for. The remaining
 *      `cap` slots (clamped at zero once exact matches alone meet or
 *      exceed it) are filled from the rest, ranked by `rankByBounds`.
 *  (c) truncated, `bounds == null` -- today's behavior, verbatim: the
 *      first `cap` candidates, in name order.
 *
 * An unknown bound (`null`, or the whole `bounds` argument absent for a
 * tier) is never treated as the WORST value at its own tier: see
 * `applyTier`'s doc comment for how that is made transitive rather than
 * merely asserted.
 */
export function selectCandidateGroups(groups, candidates, options = {}) {
  const { cap, queryNorm, bounds = null, viewport } = options;
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  const byIndexAscending = (a, b) => a - b;
  // The canonical base: name order, regardless of what order `candidates`
  // itself arrived in.
  const base = candidates.slice().sort(byIndexAscending);
  const truncated = typeof cap === 'number' && candidates.length > cap;

  if (bounds == null) {
    // Rules (a) / (c): no bound source -- name order, sliced to `cap`
    // only when truncated. Byte-identical to the truncation this
    // function replaced.
    return truncated ? base.slice(0, cap) : base;
  }

  // Split into "could be the exact answer" and "everything else", per
  // `queryNorm`'s own binary-search containment -- NOT the (wider)
  // prefix range `candidates` was already filtered to.
  const exact = [];
  const rest = [];
  const hasQueryNorm = typeof queryNorm === 'string';
  for (const idx of base) {
    const g = groups[idx];
    if (hasQueryNorm && g && g.min <= queryNorm && queryNorm <= g.max) exact.push(idx);
    else rest.push(idx);
  }
  const rankedRest = rankByBounds(rest, bounds, viewport);

  if (!truncated) return [...exact, ...rankedRest]; // rule (a'): same set as `candidates`, reordered
  const remainingSlots = Math.max(0, cap - exact.length); // rule (b)
  return [...exact, ...rankedRest.slice(0, remainingSlots)];
}

/**
 * Per-row-group bounds for `selectCandidateGroups`' ranking, read straight
 * off already-fetched metadata and, when the handle came from a sidecar
 * (task 9's `planFromSidecar`, above), its DATA-DERIVED `computed_statistics`
 * and `geometry` blocks (task 12, spec-draft/parquet-sidecar.md §6.9) --
 * free either way, since `openRangeIndex` always fetches the footer (or its
 * sidecar stand-in) anyway, never an extra request.
 *
 * Three sources, each independently optional, each null-safe:
 *
 * - `minLevel`: the sidecar's `computed_statistics.level.min`, when
 *   present, is PREFERRED over the footer's own `level` statistics --
 *   it is read from the real data rather than whatever a writer happened
 *   to emit, so it is trusted first. Otherwise, the footer path: measured
 *   live (2027-01-01) against the published geoBoundaries names index, the
 *   footer DOES carry per-row-group `level` statistics (both
 *   `hyparquet-writer`'s and, apparently, whatever DuckDB build produced
 *   that catalog default to writing them) -- coarse (the index sorts by
 *   `name_norm`, not `level`, so `min_value` only ever came back `0` or `2`
 *   across that file's 35 groups) but real. Whether a given catalog's
 *   footer carries it at all is NOT assumed.
 * - `maxPopulation`: the sidecar's `computed_statistics.population.max`,
 *   when present. No footer-native counterpart exists for this at all (a
 *   footer's own statistics are keyed by column, and nothing computes a
 *   "max across all covered columns" figure), so this is the sidecar or
 *   nothing.
 * - `bbox`: the sidecar's `geometry.bbox`, when present -- a correct
 *   per-row-group covering whichever way it was produced (native footer
 *   `GeospatialStatistics`, re-encoded through `indexFromMetadata`, or a
 *   data-derived one from `--computed-bbox`; `geometry.derived` only says
 *   which, and `rankByBounds` has no reason to care).
 *
 * @param {{
 *   metadata?: { row_groups?: readonly object[] },
 *   groups?: readonly object[],
 *   computedStatistics?: Record<string, { min: (number|null)[], max: (number|null)[] }>,
 *   geometry?: { bbox?: (readonly number[]|null)[] },
 * }} handle
 * @returns {{ minLevel?: (number|null)[], maxPopulation?: (number|null)[], bbox?: (readonly number[]|null)[] } | null}
 *   `null` when NONE of the three sources above has anything to say at all
 *   (full-load handles, hand-built test handles, and a sidecar-planned
 *   handle whose document declared none of `level` statistics/
 *   `computed_statistics`/`geometry` all land here) -- a key is present
 *   only when its source has something to say, never an array of every
 *   entry `null`, which would be a bound source with nothing to say
 *   dressed up as one.
 */
export function footerLevelBounds(handle) {
  const groups = handle?.groups;
  if (!Array.isArray(groups)) return null;
  const n = groups.length;

  /** @type {(number|null)[] | null} */
  let minLevel = null;
  const computedLevel = handle?.computedStatistics?.level;
  if (Array.isArray(computedLevel?.min) && computedLevel.min.length === n) {
    minLevel = computedLevel.min; // preferred: read from the data, not the footer's own statistics
  } else {
    const rowGroups = handle?.metadata?.row_groups;
    if (Array.isArray(rowGroups) && rowGroups.length === n) {
      let anyFooter = false;
      const fromFooter = rowGroups.map((rg) => {
        const col = Array.isArray(rg?.columns) ? rg.columns.find((c) => c.meta_data?.path_in_schema?.join('.') === 'level') : undefined;
        const raw = col?.meta_data?.statistics?.min_value;
        if (raw === undefined || raw === null) return null;
        const v = typeof raw === 'bigint' ? Number(raw) : raw;
        if (typeof v !== 'number' || !Number.isFinite(v)) return null;
        anyFooter = true;
        return v;
      });
      if (anyFooter) minLevel = fromFooter;
    }
  }

  /** @type {(number|null)[] | null} */
  let maxPopulation = null;
  const computedPopulation = handle?.computedStatistics?.population;
  if (Array.isArray(computedPopulation?.max) && computedPopulation.max.length === n) {
    maxPopulation = computedPopulation.max;
  }

  /** @type {(readonly number[]|null)[] | null} */
  let bbox = null;
  const geometryBbox = handle?.geometry?.bbox;
  if (Array.isArray(geometryBbox) && geometryBbox.length === n) {
    bbox = geometryBbox;
  }

  if (minLevel === null && maxPopulation === null && bbox === null) return null;
  return {
    ...(minLevel !== null ? { minLevel } : {}),
    ...(maxPopulation !== null ? { maxPopulation } : {}),
    ...(bbox !== null ? { bbox } : {}),
  };
}

/**
 * Read one row group whole, projected onto the canonical schema.
 *
 * `searchRangeIndex` above answers "which rows start with this prefix",
 * which is the wrong question for address range matching: the row that
 * answers "2108 Blair Ave" is `"2106-2110 blair ave …"`, whose `name_norm`
 * starts with neither the query nor any prefix of it (see
 * `address-search.js`). That search needs the group's rows *unfiltered*,
 * so it can test each one against the range it encodes.
 *
 * Cached through `handle.groupCache` (`createGroupCache`, above) when the
 * handle carries one -- `openRangeIndex` always attaches one, so this is
 * the normal case; a handle built by hand (plenty of tests do, and a
 * couple of older call sites still can) simply gets the uncached read it
 * always got. The address ladder's repeated probes into the same
 * neighbourhood of the index are what originally motivated this (see
 * `Geocoder#_readAddressRangeGroup`, which now just delegates here), and
 * `searchRangeIndex` below shares the very same cache for the same
 * reason: consecutive keystrokes' candidate groups overlap heavily.
 *
 * Not itself an `async function`: the cache check-and-set has to happen
 * *before* the first `await`, synchronously, so two concurrent callers
 * asking for the same never-yet-cached group both see the same `set()`
 * result and share one in-flight read rather than issuing two. A failed
 * read's promise is evicted so the next call retries instead of replaying
 * the failure.
 * @param {ReturnType<typeof openRangeIndex> extends Promise<infer T> ? T : never} handle
 * @param {number} groupIndex
 * @returns {Promise<object[]>}
 */
export function readRangeGroup(handle, groupIndex) {
  const cache = handle.groupCache;
  if (!cache) return readRangeGroupUncached(handle, groupIndex);
  const cached = cache.get(groupIndex);
  if (cached) return cached;
  const promise = readRangeGroupUncached(handle, groupIndex).catch((err) => {
    // A failed read must not poison the cache: the next call should try
    // again, not replay the failure. Guarded (review finding #3): only
    // delete if THIS promise is still the one cached at this index -- a
    // slower failure arriving after a newer `set()` already replaced this
    // slot (e.g. a later call that raced ahead and already succeeded)
    // must not evict that newer, good entry.
    if (cache.get(groupIndex) === promise) cache.delete(groupIndex);
    throw err;
  });
  cache.set(groupIndex, promise);
  return promise;
}

/** The actual group read, with no cache involved -- `readRangeGroup`'s cache
 *  wrapper, and `searchRangeIndex`'s workers via `readRangeGroup` itself,
 *  are the only callers. */
async function readRangeGroupUncached(handle, groupIndex) {
  const { hyparquet, compressors } = await loadHyparquet();
  const g = handle.groups[groupIndex];
  if (!g) return [];
  const rows = await hyparquet.parquetReadObjects({
    file: handle.file,
    metadata: handle.metadata,
    rowStart: g.rowStart,
    rowEnd: g.rowEnd,
    compressors,
    // Task 5, "projected group reads": `handle.columns` (computed once by
    // `openRangeIndex`, see `rangeProjectionColumns`) -- absent on a
    // hand-built handle (several tests build one directly, never through
    // `openRangeIndex`), in which case `columns: undefined` reproduces
    // today's behavior exactly: hyparquet decodes every column.
    // `?.length` (not just truthiness) matters: hyparquet reads
    // `columns: []` as "decode nothing", not "no filter", so a truthy but
    // EMPTY array must fall through to the unprojected read too, the same
    // as `undefined` -- `rangeProjectionColumns` itself never produces one,
    // but this guard holds even if some other caller's hand-built handle
    // ever sets `columns: []` directly.
    ...(handle.columns?.length ? { columns: handle.columns } : {}),
  });
  const { featureIdColumn, defaultSource } = handle;
  if (featureIdColumn === 'feature_id' && defaultSource === undefined) return rows;
  return rows.map((r) => projectRow(r, { featureIdColumn, defaultSource }));
}

/** Bounded concurrency for `searchRangeIndex`'s row-group fetches
 *  (follow-up task 4, "range-mode query latency"), default `~4-6` per the
 *  task. See that function's doc comment for the measured before/after. */
export const DEFAULT_RANGE_GROUP_CONCURRENCY = 5;

/** How many candidate row groups `searchRangeIndex` will actually fetch
 *  for one query before giving up and reporting `truncated` (follow-up
 *  task 4). A prefix this unselective -- "a", "e", a single CJK
 *  character -- is not a case this function tries to answer completely;
 *  see that function's doc comment for the honest semantics. */
export const DEFAULT_RANGE_MAX_CANDIDATE_GROUPS = 24;

/**
 * Default size of the row-group LRU `openRangeIndex` attaches to a handle
 * (`createGroupCache`'s own default `maxEntries`, used whenever
 * `options.groupCacheSize` is not given to `openRangeIndex`).
 *
 * Code review on the task that introduced the shared cache (follow-up
 * "plain-search row-group cache") caught this: sizing it at exactly one
 * consumer's own per-query cap -- 24, for both `DEFAULT_RANGE_MAX_CANDIDATE_GROUPS`
 * above (plain search) and `DEFAULT_ADDRESS_MAX_GROUPS` (the address
 * ladder, address-search.js) -- means one unselective plain-search
 * keystroke can fill every slot and evict every group the address
 * ladder's very next probe needs, leaving it to start cold; a broad
 * address-ladder widening stage can do the same to plain search. Sizing
 * the shared cache at DOUBLE the larger of the two per-query caps means a
 * single query of either kind can fill at most half the cache, leaving
 * room for the other kind's groups to survive.
 *
 * Honest memory bound: this doubles the worst case this follow-up's
 * single shared cache introduced -- 24 decoded row groups held at once,
 * sized to match the one cache that existed before it (the address
 * ladder's own, separate from plain search's previous total absence of
 * one) -- to 48 decoded row groups held at once. That is double, not
 * free; stated here rather than left implicit in the `* 2` below.
 */
export const DEFAULT_GROUP_CACHE_SIZE = Math.max(DEFAULT_RANGE_MAX_CANDIDATE_GROUPS, DEFAULT_ADDRESS_MAX_GROUPS) * 2;

/**
 * Fetch only the row group(s) that can contain `prefix` and filter to an
 * exact prefix match.
 *
 * **Follow-up task 4, "range-mode query latency".** Measured live against
 * the published 5.6M-row Overture index (876 row groups, 6400 rows each):
 * the pre-follow-up version of this function fetched its candidate row
 * groups **sequentially**, one `await` at a time. Per-group latency there
 * is dominated by the HTTP round trip (~1.1-1.7s observed, essentially
 * flat regardless of row count per group -- decode time is not the
 * bottleneck), so a low-selectivity prefix spanning many candidate groups
 * paid that cost once *per group*: "san" (10 candidate groups) took
 * ~11.7s; "a" (37 candidate groups) took ~43.9s. Single-group queries
 * ("zur", "san jo") were already fast (<2s) and are essentially unchanged
 * below.
 *
 * Two changes fix this:
 *  1. **Bounded-concurrency fetches** (`options.concurrency`, default
 *     `DEFAULT_RANGE_GROUP_CONCURRENCY`): candidate groups are fetched
 *     `concurrency`-at-a-time instead of one at a time, via the same
 *     worker-pool pattern as `geometry-resolver.js`'s `firstMatch`
 *     (minus its "stop on first hit" early exit -- every candidate group
 *     here can hold real matches, so every one of them, up to the cap
 *     below, has to be read).
 *  2. **A documented cap** (`options.maxGroups`, default
 *     `DEFAULT_RANGE_MAX_CANDIDATE_GROUPS`): a prefix whose candidate
 *     groups exceed the cap only has its first `maxGroups` (by row-group
 *     order, which is ascending `name_norm` order -- the builder's own
 *     sort guarantee, design doc §6.3 -- so "first by sort order" is a
 *     real, meaningful subset, not an arbitrary one) actually fetched;
 *     the rest are never requested at all. The returned array's own
 *     `truncated` property (an own, non-enumerable `true`; absent
 *     otherwise) tells the caller this happened, honestly, instead of
 *     silently returning an incomplete answer that looks complete.
 *
 * `options.onBatch(rowsSoFar, info)`, when given, fires once after every
 * individual candidate group finishes (not once per `concurrency`-sized
 * wave -- a caller that only cares about "the first wave of
 * `concurrency` groups is in" or "every group is in" filters `info.
 * completed` itself). `rowsSoFar` is the *cumulative* matched-and-
 * projected rows across every group that has completed so far (a fresh
 * array each call, safe to retain); `info` is `{ completed, total,
 * truncated }` -- `total` is the number of groups actually being fetched
 * (post-cap), `completed` counts up to it, `truncated` is this query's
 * cap status, known up front and identical on every call. This is what
 * lets `Geocoder#search()`'s range-mode path resolve early with a
 * partial answer and stream in the rest -- see `geocoder.js`'s
 * `_searchRangeRowsFirstWave`/`_scheduleRangeCompletionWave`.
 *
 * `options.order` (task 11, "bounded selection in the client"), when
 * given, REPLACES both the cap-and-truncate step above and the read
 * order, wholesale: it is taken as the caller's own already-decided group
 * indexes, in the order they should be fetched -- normally
 * `selectCandidateGroups`'s own return value, computed against this same
 * query's `findCandidateGroups` result. `maxGroups` is then not consulted
 * at all (the caller's `order` already reflects whatever cap it applied,
 * and `selectCandidateGroups`'s rule (b) can legitimately hand back MORE
 * than a cap when every one of them is an exact-match group, so clamping
 * here again would be wrong). `truncated` is recomputed against it
 * (`order.length < allCandidates.length`) rather than reused from
 * whatever cap decision produced `order` -- this function's own honesty
 * about whether every candidate group was read, independent of how the
 * order was chosen. `options.onBatch`'s batches fire as each group's OWN
 * read completes, same as always: `order` changes which groups are read
 * and in what sequence they are STARTED, not the fact that concurrent
 * reads can finish out of that sequence.
 *
 * @param {ReturnType<typeof openRangeIndex> extends Promise<infer T> ? T : never} handle
 * @param {string} prefix
 * @param {{ concurrency?: number, maxGroups?: number, order?: number[], onBatch?: (rowsSoFar: object[], info: { completed: number, total: number, truncated: boolean }) => void }} [options]
 */
export async function searchRangeIndex(handle, prefix, options = {}) {
  const concurrency = options.concurrency ?? DEFAULT_RANGE_GROUP_CONCURRENCY;
  const maxGroups = options.maxGroups ?? DEFAULT_RANGE_MAX_CANDIDATE_GROUPS;

  const allCandidates = findCandidateGroups(handle.groups, prefix);
  let truncated;
  let candidateIdx;
  if (Array.isArray(options.order)) {
    candidateIdx = options.order;
    truncated = candidateIdx.length < allCandidates.length;
  } else {
    truncated = allCandidates.length > maxGroups;
    candidateIdx = truncated ? allCandidates.slice(0, maxGroups) : allCandidates;
  }

  let allRows = [];
  let completed = 0;
  let cursor = 0;

  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= candidateIdx.length) return;
      // `readRangeGroup` is the one shared read primitive (cached via
      // `handle.groupCache` when the handle carries one, see its doc
      // comment): already projected onto the canonical schema, so no
      // separate `projectRow` step is needed here. A keystroke whose
      // candidate groups overlap the previous one's pays for the overlap
      // only once.
      const rows = await readRangeGroup(handle, candidateIdx[i]);
      const matched = rows.filter((r) => r.name_norm && r.name_norm.startsWith(prefix));
      // Single-threaded JS: this read-then-write of `allRows`/`completed`
      // never straddles an `await`, so two workers can never interleave
      // in the middle of it -- no lock needed.
      allRows = allRows.concat(matched);
      completed += 1;
      options.onBatch?.(allRows.slice(), { completed, total: candidateIdx.length, truncated });
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, candidateIdx.length));
  await Promise.all(Array.from({ length: workerCount }, worker));

  if (truncated) Object.defineProperty(allRows, 'truncated', { value: true, enumerable: false, configurable: true });
  return allRows;
}
