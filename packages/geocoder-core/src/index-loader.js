// @cngeo/geocoder-core -- index manifest + parquet loading.
//
// Reuses the proven hyparquet patterns from
// experiments/e1-search-index/public/lib/{approach-full-load,approach-range-request}.js:
// a full-load path (fetch once, decode, in-memory binary search) and a
// range-request path (footer-only, then range-read matching row groups).
// `auto` picks between them per design doc §3.2 / §6.3 item 8.

import { CngError, bboxesIntersect } from '@cngeo/spec';
import { loadHyparquet } from './cdn.js';
import { DEFAULT_ADDRESS_MAX_GROUPS } from './address-search.js';
import { CONTRACT_COLUMNS } from './types.js';

const REQUIRED_COLUMNS = ['name', 'name_norm', 'level', 'country', 'feature_id', 'source', 'bbox'];
// The optional half of `CONTRACT_COLUMNS` (types.js), derived rather than
// restated: that list is the single authoritative one, and the only one
// anything ENFORCES -- it is the projection every range-mode group read
// asks `parquetReadObjects` for (`rangeProjectionColumns` below). A
// contributor adding a column adds it there; this derivation follows.
//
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
export const OPTIONAL_COLUMNS = Object.freeze(CONTRACT_COLUMNS.filter((col) => !REQUIRED_COLUMNS.includes(col)));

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
  if (isAcceptedIndexSpec(doc.spec)) return doc;
  if (isStacGazetteerCollection(doc)) {
    return normalizeStacGazetteerCollection(doc, url);
  }
  throw new CngError('Index manifest has an unrecognized spec version.', 'INDEX_SCHEMA_MISMATCH', {
    context: { spec: doc.spec, type: doc.type },
  });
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
 * @param {{ featureIdColumn?: string, defaultSource?: string, byteLength?: number, groupCacheSize?: number, rangeEncodingColumns?: readonly string[] }} [options] see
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
 */
export async function openRangeIndex(parquetUrl, fetchImpl, initialFetchSize = 65_536, options = {}) {
  const { hyparquet } = await loadHyparquet();
  const t0 = performance.now();
  const featureIdColumn = options.featureIdColumn ?? 'feature_id';

  // `geoparquet: false` for consistency with geometry-resolver.js (this
  // index file has no geometry column per design doc §6.1, so it's
  // defensive rather than load-bearing here). Also fixes a pre-existing
  // bug: `initialFetchSize` must be passed inside the options object --
  // `parquetMetadataAsync(file, initialFetchSize)` silently dropped it
  // (destructuring `{ initialFetchSize }` from a bare number yields
  // `undefined`), so the range path was always using hyparquet's default
  // 512KB speculative footer fetch, not the tuned 64KB this function
  // documents (design doc §6.3 item 9).
  const openFooter = async (byteLength) => {
    const f = await hyparquet.asyncBufferFromUrl({ url: parquetUrl, fetch: fetchImpl, byteLength, requestInit: { cache: 'no-store' } });
    return { file: f, metadata: await hyparquet.parquetMetadataAsync(f, { initialFetchSize, geoparquet: false }) };
  };
  const declaredSize = options.byteLength;
  let file;
  let metadata;
  try {
    ({ file, metadata } = await openFooter(declaredSize));
  } catch (cause) {
    // A declared `index.size` hyparquet trusts: a stale (too small) one
    // makes the footer parse fail with a plain `Error` -- "footer != PAR1",
    // or a metadata length past the end of the buffer -- where probing for
    // the real length would have worked. So retry exactly once without it
    // (hyparquet then HEADs for the true length, as it did before the
    // manifest's size was threaded through at all); only a second failure
    // is real.
    if (declaredSize === undefined) {
      throw new CngError(`Couldn't read the index parquet footer at ${parquetUrl}.`, 'INDEX_FETCH_FAILED', { cause, context: { url: parquetUrl, declaredSize } });
    }
    try {
      ({ file, metadata } = await openFooter(undefined));
    } catch (retryCause) {
      throw new CngError(
        `Couldn't read the index parquet footer at ${parquetUrl}, with or without the manifest's declared index.size.`,
        'INDEX_FETCH_FAILED',
        { cause: retryCause, context: { url: parquetUrl, declaredSize } },
      );
    }
  }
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
 * `maxEntries` is normalized (`normalizeGroupCacheSize`): `0` disables the
 * cache outright -- every read goes straight through, including two
 * concurrent reads of the same group -- `Infinity` is unbounded by design,
 * any other finite value `>= 1` is floored, and anything else (`NaN`, a
 * negative, a non-number) falls back to the default rather than growing
 * without bound (`NaN >= NaN` is false, so an unclamped `NaN` never evicted)
 * or behaving as a one-entry cache (`0`, unclamped, evicted on every set).
 * @param {number} [maxEntries]
 * @returns {{ get(index: number): Promise<object[]>|undefined, set(index: number, promise: Promise<object[]>): void, delete(index: number): void }}
 */
export function createGroupCache(maxEntries = DEFAULT_GROUP_CACHE_SIZE) {
  const limit = normalizeGroupCacheSize(maxEntries);
  const map = new Map();
  if (limit === 0) {
    return { get: () => undefined, set: () => {}, delete: () => {} };
  }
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
      if (!map.has(index) && map.size >= limit) {
        map.delete(map.keys().next().value);
      }
      map.set(index, promise);
    },
    delete(index) {
      map.delete(index);
    },
  };
}

/** @param {unknown} maxEntries @returns {number} the clamped entry limit; see `createGroupCache`. */
export function normalizeGroupCacheSize(maxEntries) {
  if (maxEntries === Infinity) return Infinity;
  if (maxEntries === 0) return 0;
  if (typeof maxEntries === 'number' && Number.isFinite(maxEntries) && maxEntries >= 1) return Math.floor(maxEntries);
  return DEFAULT_GROUP_CACHE_SIZE;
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
 * off already-fetched metadata -- free, since `openRangeIndex` always
 * fetches the footer anyway, never an extra request.
 *
 * Three sources, each independently optional, each null-safe:
 *
 * - `minLevel`: the footer's own per-row-group `level` statistics.
 *   Measured live (2027-01-01) against the published geoBoundaries names
 *   index, the footer DOES carry them (both `hyparquet-writer`'s and,
 *   apparently, whatever DuckDB build produced that catalog default to
 *   writing them) -- coarse (the index sorts by `name_norm`, not `level`,
 *   so `min_value` only ever came back `0` or `2` across that file's 35
 *   groups) but real. Whether a given catalog's footer carries it at all
 *   is NOT assumed.
 * - `maxPopulation`: `handle.computedStatistics.population.max`, when a
 *   handle carries one. No footer-native counterpart exists (a footer's
 *   own statistics are keyed by column, and nothing computes a "max across
 *   all covered columns" figure), so absent that block this is nothing.
 * - `bbox`: `handle.geometry.bbox`, when a handle carries one -- a correct
 *   per-row-group covering however it was produced.
 *
 * The last two are read defensively rather than produced by this package:
 * `openRangeIndex` sets neither, so in practice they are `undefined` on
 * every handle this file builds, and a host that supplies its own handle
 * is the only way they are populated.
 *
 * @param {{
 *   metadata?: { row_groups?: readonly object[] },
 *   groups?: readonly object[],
 *   computedStatistics?: Record<string, { min: (number|null)[], max: (number|null)[] }>,
 *   geometry?: { bbox?: (readonly number[]|null)[] },
 * }} handle
 * @returns {{ minLevel?: (number|null)[], maxPopulation?: (number|null)[], bbox?: (readonly number[]|null)[] } | null}
 *   `null` when NONE of the three sources above has anything to say at all
 *   (full-load handles and hand-built test handles land here) -- a key is
 *   present only when its source has something to say, never an array of
 *   every entry `null`, which would be a bound source with nothing to say
 *   dressed up as one.
 */
/** A level bound as a finite `number`, or `null`. `bigint` is what hyparquet
 *  decodes an `INT64` column to, and `applyTier`'s comparator subtracts. */
function toFiniteLevel(raw) {
  const v = typeof raw === 'bigint' ? Number(raw) : raw;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function footerLevelBounds(handle) {
  const groups = handle?.groups;
  if (!Array.isArray(groups)) return null;
  const n = groups.length;

  /** @type {(number|null)[] | null} */
  let minLevel = null;
  const computedLevel = handle?.computedStatistics?.level;
  if (Array.isArray(computedLevel?.min) && computedLevel.min.length === n) {
    // A supplied data-derived bound wins over the footer's own statistics
    // -- but it is host-supplied, so it gets the same coercion the footer
    // branch below gives its own raw values: a `bigint` (what hyparquet
    // decodes an `INT64` `level` column to) reaches `applyTier`'s
    // `a.score - b.score` comparator and throws `TypeError: Cannot convert
    // a BigInt value to a number`, and a non-finite entry would order
    // arbitrarily.
    const coerced = computedLevel.min.map(toFiniteLevel);
    if (coerced.some((v) => v !== null)) minLevel = coerced;
  }
  if (minLevel === null) {
    const rowGroups = handle?.metadata?.row_groups;
    if (Array.isArray(rowGroups) && rowGroups.length === n) {
      let anyFooter = false;
      const fromFooter = rowGroups.map((rg) => {
        const col = Array.isArray(rg?.columns) ? rg.columns.find((c) => c.meta_data?.path_in_schema?.join('.') === 'level') : undefined;
        const v = toFiniteLevel(col?.meta_data?.statistics?.min_value);
        if (v !== null) anyFooter = true;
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
 * Honest memory bound, which is worse than "double" for the common page.
 * Plain search had NO cache at all before this follow-up: a page that only
 * ever runs plain search goes from 0 retained row groups to as many as 48 --
 * on the published 5.6M-row Overture index, 6,400 rows a group, that is
 * ~307,000 decoded rows held in memory, not a doubling of anything. Only
 * the address ladder, which did have a 24-entry cache of its own, sees the
 * literal doubling the `* 2` below reads as. Host pages that never search
 * addresses should size this down with `GeocoderOptions.groupCacheSize`.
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
