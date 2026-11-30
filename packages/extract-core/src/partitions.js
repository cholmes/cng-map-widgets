// @cngeo/extract-core -- partition enumeration + the partition-level
// pruning cascade (design doc §2.1 PartitionEnumeration, §2.7 step 1-2,
// O9).
//
// Enumeration ('how the browser learns the actual partition values, since
// it cannot list an object-storage prefix over HTTP') is implemented for
// 'declared', 'values', 'collection-mirror' and a bounded 'stac-items'
// (O9's "bounded concurrency of 8, hard cap of 200 item fetches"). Not
// exercised against a live catalog in this experiment's tests/demo (the
// demo's datasets are single-file `parquet` sources); covered instead by a
// synthetic-listing unit test.

import { CngError, bboxesIntersect } from '@cngeo/spec';
import { loadHyparquet } from './cdn.js';
import { remoteByteLength } from './parquet-io.js';

const STAC_ITEM_CONCURRENCY = 8;
const STAC_ITEM_CAP = 200;

// Substitute `*` segments of a hive glob with concrete partition values,
// in `keys` order. The glob already spells out the literal `key=` prefix
// itself (a 'year=' directory holding a fixed 'data.parquet' file, per
// design doc section 2.7's worked example), so only the value is
// substituted -- not `key=value` again. Only usable when the glob has
// exactly one `*` per declared key and no other wildcard (a fixed
// filename per partition); a glob with an extra wildcard for the
// filename itself (the real FIRMS glob has a second one, for the file
// name within each year directory) cannot be resolved this way and needs
// a 'collection-mirror'/'stac-items' enumeration instead, which supplies
// the concrete file URL per part.
// @param {string} glob @param {import('./types.js').PartitionKey[]} keys @param {(string|number)[]} values
function fillGlob(glob, keys, values) {
  let i = 0;
  return glob.replace(/\*/g, () => {
    const value = values[i];
    i += 1;
    return String(value);
  });
}

function cartesian(arrays) {
  return arrays.reduce((acc, arr) => acc.flatMap((combo) => arr.map((v) => [...combo, v])), [[]]);
}

/**
 * @param {import('./types.js').HivePartitionedSource|import('./types.js').StacGeoparquetSource} source
 * @param {{ fetch?: typeof fetch, signal?: AbortSignal, collectionDocument?: object }} [options]
 *   `collectionDocument`: for a `stac-items` enumeration, the collection JSON
 *   already fetched (by `resolveDataset`, or by the caller itself) -- used in
 *   place of fetching `enumeration.collectionUrl` again. See `resolveDataset`'s
 *   doc comment; `planRequest`/`describeDataset` both forward it automatically.
 * @returns {Promise<{ parts: import('./types.js').DatasetPart[], requests: number }>}
 */
export async function enumeratePartitions(source, options = {}) {
  if (source.parts && source.parts.length > 0) return { parts: source.parts, requests: 0 };

  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const glob = source.glob;
  const keys = source.keys ?? [];
  const enumeration = source.enumeration;

  if (!enumeration || enumeration.kind === 'declared') {
    const valueLists = keys.map((k) => {
      if (!k.values) {
        throw new CngError(
          `Partition key "${k.name}" has no declared values and no other enumeration was given.`,
          'DATASET_UNRESOLVED',
          { context: { key: k.name } },
        );
      }
      return k.values;
    });
    const combos = keys.length ? cartesian(valueLists) : [[]];
    const parts = combos.map((values) => ({
      url: fillGlob(glob, keys, values),
      keys: Object.fromEntries(keys.map((k, i) => [k.name, values[i]])),
    }));
    return { parts, requests: 0 };
  }

  if (enumeration.kind === 'values') {
    const res = await fetchImpl(enumeration.url, { signal: options.signal });
    if (!res.ok) throw new CngError(`Partition values fetch failed: HTTP ${res.status}`, 'DATASET_UNRESOLVED', { context: { status: res.status } });
    const tuples = await res.json();
    const parts = tuples.map((tuple) => {
      const values = Array.isArray(tuple) ? tuple : keys.map((k) => tuple[k.name]);
      return { url: fillGlob(glob, keys, values), keys: Object.fromEntries(keys.map((k, i) => [k.name, values[i]])) };
    });
    return { parts, requests: 1 };
  }

  if (enumeration.kind === 'collection-mirror') {
    const { hyparquet, compressors } = await loadHyparquet();
    // The size by a ranged request, not hyparquet's own HEAD: see
    // remoteByteLength (a mirror on GitHub Pages is otherwise unreadable).
    const byteLength = await remoteByteLength(enumeration.url, fetchImpl, { signal: options.signal });
    const file = await hyparquet.asyncBufferFromUrl({ url: enumeration.url, byteLength, fetch: fetchImpl, requestInit: { cache: 'no-store', signal: options.signal } });
    // `geoparquet: false` for the same reason as parquet-io.js's
    // openParquetFile: a collection-mirror is itself a STAC-GeoParquet
    // file and may carry a `geo`-tagged footprint geometry column.
    // `partFromMirrorRow` doesn't currently read that column, but a
    // stray auto-decode shouldn't silently change what `parquetReadObjects`
    // hands back here either.
    const metadata = await hyparquet.parquetMetadataAsync(file, { geoparquet: false });
    // `utf8: false` alongside `geoparquet: false` -- see parquet-io.js's
    // readRows() for why both are needed together.
    const rows = await hyparquet.parquetReadObjects({ file, metadata, compressors, utf8: false });
    const parts = rows.map((row) => partFromMirrorRow(row, keys, enumeration.url));
    return { parts, requests: 1 };
  }

  if (enumeration.kind === 'stac-items') {
    return enumerateStacItems(enumeration.collectionUrl, keys, fetchImpl, options.signal, options.collectionDocument);
  }

  if (enumeration.kind === 'bucket-listing') {
    return enumerateBucketListing(enumeration.endpoint, enumeration.prefix, fetchImpl, options.signal);
  }

  throw new CngError(`Unsupported partition enumeration kind: ${enumeration.kind}`, 'DATASET_UNRESOLVED');
}

/** The one `spec` value an index asset may advertise for this client to consider it. */
const INDEX_ASSET_SPEC = 'cng-pqidx/1.0';

/**
 * The index asset of one data asset, bound by key (design doc §8).
 *
 * `roles` containing `index` is what makes it findable without knowing a key
 * convention (and `metadata` beside it keeps any other STAC client from
 * mistaking it for data). **`cng:indexes` is the binding and it is
 * required**, not inferred from the key: the live 2026 Sentinel-2 item has
 * five assets with `roles: ["data"]` and an index beside only one of them,
 * which is exactly the case a naming convention gets wrong.
 * `cng:index_spec`, when present, lets a client skip an index whose major
 * version it does not speak without fetching it.
 *
 * @param {Record<string, any>} assets the item's (or mirror row's) assets
 * @param {string} dataKey the key of the data asset this part is
 * @returns {any|undefined} the index asset, if there is one for that key
 */
function indexAssetFor(assets, dataKey) {
  for (const asset of Object.values(assets ?? {})) {
    if (!asset || typeof asset !== 'object') continue;
    if (!Array.isArray(asset.roles) || !asset.roles.includes('index')) continue;
    if (asset['cng:indexes'] !== dataKey) continue;
    const spec = asset['cng:index_spec'];
    if (spec !== undefined && spec !== INDEX_ASSET_SPEC) continue;
    if (typeof asset.href !== 'string' || !asset.href) continue;
    return asset;
  }
  return undefined;
}

/**
 * Fill an `indexNaming` template from a part's URL. `{stem}` is the URL
 * minus its final extension, `{name}` the file's basename minus its
 * extension, `{parent}` the last directory segment (`year=2025`). The last
 * two exist so an index can be named for a part that lives on ANOTHER host,
 * which is how this is tested against live data before any publisher
 * republishes.
 * @param {string} template @param {string} partUrl @returns {string|null}
 */
function fillIndexNaming(template, partUrl) {
  if (typeof partUrl !== 'string' || !partUrl) return null;
  let url;
  try {
    url = new URL(partUrl);
  } catch {
    return null; // not a URL we can read: nothing is guessed from it
  }
  const segments = url.pathname.split('/').filter(Boolean);
  const file = segments[segments.length - 1] ?? '';
  const name = file.replace(/\.[^.]*$/, '');
  const parent = segments.length >= 2 ? segments[segments.length - 2] : '';
  const stem = partUrl.replace(/\.[^./]*$/, '');
  return template.replaceAll('{stem}', stem).replaceAll('{name}', name).replaceAll('{parent}', parent);
}

/**
 * The published `cng-pqidx/1.0` index of one part, or `null` for "there is
 * none, do not look" (design doc §8). Nothing here ever makes a request, and
 * nothing guesses unless a descriptor opted in: a 404 probe on every part of
 * every dataset that publishes no index is the cost the whole discovery
 * design exists to avoid.
 *
 * In precedence order:
 *
 *   1. `part.indexUrl` -- set by enumeration from the item's own index asset,
 *      or written by hand on a `parquet-set` part. An explicit `null` is an
 *      answer ("there is none"), not a gap.
 *   2. `source.indexes[part.url]` -- a map from part URL to index URL. The
 *      escape hatch for a PARTITIONED source, whose parts a caller never
 *      writes itself because enumeration produces them, and the thing that
 *      makes the feature testable against a catalog that declares no indexes
 *      yet.
 *   3. `source.indexUrl` -- the sibling form, for `kind: 'parquet'` alone.
 *      For a part set it would be ambiguous (which part?), so it is ignored
 *      there rather than quietly applied to the first.
 *   4. `source.indexNaming` -- an opt-in template. **The one mechanism here
 *      that can 404**, which is why it is never a default: it exists for a
 *      catalog whose item documents cannot be edited.
 *
 * @param {import('./types.js').DatasetPart} part
 * @param {any} source a RESOLVED `DatasetDescriptor.source`
 * @returns {string|null}
 */
export function indexUrlForPart(part, source) {
  if (part?.indexUrl !== undefined) return part.indexUrl ?? null;
  const fromMap = source?.indexes?.[part?.url];
  if (typeof fromMap === 'string' && fromMap) return fromMap;
  if (source?.indexes && part?.url in source.indexes) return source.indexes[part.url] ?? null;
  if (source?.kind === 'parquet' && source.indexUrl !== undefined) return source.indexUrl ?? null;
  if (typeof source?.indexNaming === 'string' && source.indexNaming) return fillIndexNaming(source.indexNaming, part?.url);
  return null;
}

/**
 * The path forms an absolute URI could be compared by, most specific first.
 *
 * Two forms, because the same file's `s3://` and `https://` spellings put
 * the bucket in different places: source.coop serves `s3://ftw/x/y.parquet`
 * at `https://data.source.coop/ftw/x/y.parquet`, so the s3 URI's *host* is
 * the http URL's first path segment. Comparing "host included" catches
 * that pairing; "host dropped" catches an alternate on the same host under
 * a different domain. Pure.
 * @param {string} uri
 * @returns {string[]}
 */
function candidatePaths(uri) {
  const noScheme = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[?#].*$/, '');
  const firstSlash = noScheme.indexOf('/');
  const hostDropped = firstSlash === -1 ? '/' : noScheme.slice(firstSlash);
  return [`/${noScheme}`, hostDropped];
}

function isAbsoluteUri(href) {
  return typeof href === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(href);
}

/** Every `alternate` href a STAC asset may carry, in declaration order. */
function alternateHrefs(asset) {
  const alternate = asset?.alternate;
  if (!alternate || typeof alternate !== 'object') return [];
  return Object.values(alternate)
    .map((entry) => entry?.href)
    .filter((href) => typeof href === 'string' && href);
}

/**
 * The absolute URL of a collection-mirror row's data file.
 *
 * A mirror row is a STAC Item serialized into a parquet row, and a STAC
 * Item's asset hrefs are relative to *that item's own* canonical URL --
 * which a parquet row, unlike a JSON document, does not inherently know.
 * stac-geoparquet therefore says mirror hrefs SHOULD be absolute, but real
 * catalogs publish relative ones: Fields of the World's 2019 mirror
 * (`.../vector/2019/items.parquet`) stores `./utm01.parquet` for an item
 * whose canonical URL is `.../vector/2019/zone=01/utm01.json`.
 *
 * Before this function existed, that bare `./utm01.parquet` was handed
 * straight to `fetch`. In Node that throws `Failed to parse URL`; in a
 * browser it silently resolves against the *page's* location, so every
 * part read hit `http://localhost:8081/utm01.parquet` and the whole
 * estimate failed as DATASET_UNRESOLVED ("this dataset's files could not
 * be read") -- a generic network error for what is really an unresolved
 * relative href. `enumerateStacItems` below already carries the same
 * lesson in its own comment; the mirror path never got it.
 *
 * Resolution order, most authoritative first:
 *
 *  1. An already-absolute href -- nothing to do.
 *  2. The row's own `self` link: the canonical STAC answer to "where does
 *     this item live", and what a conformant mirror carries.
 *  3. An `alternate` href (`alternate.s3.href` is the Portolan/source.coop
 *     norm) whose path runs through the mirror's own directory. `alternate`
 *     means "the same file, another scheme or endpoint", so the part of its
 *     path *below* the mirror directory is the file's path below the
 *     collection -- `zone=01/utm01.parquet` for FTW. This recovers the hive
 *     directory that the relative href dropped.
 *  4. Plain document-relative resolution against the mirror's own URL. The
 *     previous behaviour's evident intent, and at worst an honest 404 that
 *     names a real URL instead of a string `fetch` cannot parse.
 *
 * @param {object} row a decoded mirror row
 * @param {string|undefined} mirrorUrl the mirror parquet's own absolute URL
 * @returns {string|undefined}
 */
export function resolveMirrorPartUrl(row, mirrorUrl) {
  const asset = row?.assets?.data;
  const href = row?.href ?? row?.url ?? asset?.href ?? row?.['assets.data.href'];
  if (typeof href !== 'string' || !href) return href ?? undefined;
  if (isAbsoluteUri(href)) return href;

  const selfLink = (row?.links ?? []).find((l) => l?.rel === 'self')?.href;
  if (isAbsoluteUri(selfLink)) {
    try {
      return new URL(href, selfLink).toString();
    } catch { /* fall through */ }
  }

  if (mirrorUrl) {
    const mirrorDir = mirrorUrl.replace(/[^/]*$/, '');
    let mirrorDirPath;
    try {
      mirrorDirPath = new URL(mirrorDir).pathname;
    } catch {
      mirrorDirPath = null;
    }
    if (mirrorDirPath) {
      for (const alt of alternateHrefs(asset)) {
        if (!isAbsoluteUri(alt)) continue;
        for (const altPath of candidatePaths(alt)) {
          const at = altPath.indexOf(mirrorDirPath);
          if (at === -1) continue;
          const belowCollection = altPath.slice(at + mirrorDirPath.length);
          if (!belowCollection) continue;
          try {
            return new URL(belowCollection, mirrorDir).toString();
          } catch { /* fall through */ }
        }
      }
    }
    try {
      return new URL(href, mirrorUrl).toString();
    } catch { /* fall through */ }
  }

  return href;
}

/** A mirror row's `assets`, which stac-geoparquet may store as a struct or as a JSON string. */
function mirrorAssets(row) {
  const raw = row?.assets;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return raw && typeof raw === 'object' ? raw : undefined;
}

/** Best-effort mapping of a collection-mirror (STAC-GeoParquet) row to a DatasetPart. */
function partFromMirrorRow(row, keys, mirrorUrl) {
  const url = resolveMirrorPartUrl(row, mirrorUrl);
  const assets = mirrorAssets(row);
  // The SAME "which asset is plainly a slice" rule a STAC item's assets get
  // (finding 2b: this used to hardcode the key `'data'`). A mirror row with
  // only one data-shaped asset -- every fixture and every real mirror this
  // package has seen -- still resolves to that same key; this only matters
  // once a mirror row carries more than one, the way a STAC item can.
  const { chosen, skipped } = selectDataAssets(assets);
  const dataKey = chosen[0]?.[0] ?? 'data';
  // The same per-part index binding a STAC item carries (§8). A mirror row's
  // hrefs are relative to the ITEM's own URL, which the row does not
  // inherently know -- `resolveMirrorPartUrl` is the whole of that problem --
  // so the index href is resolved against the data file's resolved URL,
  // which is the directory it is published beside.
  const indexAsset = indexAssetFor(assets, dataKey);
  let indexUrl;
  if (indexAsset && url) {
    try {
      indexUrl = new URL(indexAsset.href, url).toString();
    } catch {
      indexUrl = undefined;
    }
  }
  const bbox = Array.isArray(row.bbox)
    ? /** @type {[number,number,number,number]} */ (row.bbox)
    : row.bbox
      ? [row.bbox.xmin, row.bbox.ymin, row.bbox.xmax, row.bbox.ymax]
      : undefined;
  const start = row.start_datetime ?? row.datetime ?? null;
  const end = row.end_datetime ?? row.datetime ?? null;
  const partKeys = {};
  for (const k of keys) if (row[k.name] !== undefined) partKeys[k.name] = row[k.name];
  // A mirror row usually repeats its hive key as a column -- but FTW's does
  // not (its `zone` lives only in the item's directory), and until the URL
  // above resolved to a real path there was nothing to read it back from.
  // Same fallback `stac-items` parts get, for the same reason: without it
  // an explicit `filter.partitions` silently matches every part.
  const resolvedKeys = Object.keys(partKeys).length ? partKeys : (url ? keysFromHiveUrl(url, keys) : undefined);
  return {
    url,
    keys: resolvedKeys,
    bbox,
    rowCount: row.row_count ?? row['table:row_count'],
    bytes: row.file_size ?? row.bytes,
    interval: start || end ? [start, end] : undefined,
    ...(indexUrl ? { indexUrl } : {}),
    ...(skipped.length > 0 ? { notes: [{ code: DATA_ASSET_SKIPPED, url: url ?? mirrorUrl, assets: skipped.map(([k]) => k) }] } : {}),
  };
}

/**
 * Recover a part's hive partition key values from its own URL (the
 * `name=value` path segments every hive layout writes), the same way an
 * S3/filesystem reader would. A `stac-items`-enumerated part never carries
 * `keys` otherwise -- unlike `collection-mirror` rows, a STAC Item has no
 * reason to repeat its own hive directory as a property -- so without this,
 * `partitionPruneCascade`'s explicit `filter.partitions` stage (the "just
 * year=2024 regardless of what the time filter implies" escape hatch,
 * design doc §2.2) silently does nothing for a `stac-items`-enumerated
 * source: `p.keys` is `undefined` on every part, and that stage's `if
 * (!p.keys) return true` treats "we don't know" as "it passes" for every
 * part. Found while exercising `partitions:` filters against the real
 * FIRMS/s2-stac-geoparquet catalogs for this package's E6 stress test.
 * @param {string} url @param {import('./types.js').PartitionKey[]} keys
 * @returns {Record<string, string|number>|undefined}
 */
function keysFromHiveUrl(url, keys) {
  if (!keys || keys.length === 0) return undefined;
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  const found = {};
  for (const match of pathname.matchAll(/([^/=]+)=([^/]+)/g)) {
    found[match[1]] = match[2];
  }
  const partKeys = {};
  for (const k of keys) {
    if (!(k.name in found)) continue;
    const raw = found[k.name];
    partKeys[k.name] = k.type === 'int32' || k.type === 'int64' || k.type === 'float64' ? Number(raw) : raw;
  }
  return Object.keys(partKeys).length ? partKeys : undefined;
}

/**
 * @param {string} collectionUrl
 * @param {import('./types.js').PartitionKey[]} keys
 * @param {typeof fetch} fetchImpl
 * @param {AbortSignal|undefined} signal
 * @param {object} [collectionDocument] Already-fetched collection JSON; skips the fetch of `collectionUrl` (fix for the
 *   page-load / `resolveDataset` double fetch -- see `enumeratePartitions`'s doc comment).
 */
async function enumerateStacItems(collectionUrl, keys, fetchImpl, signal, collectionDocument) {
  let collection = collectionDocument;
  let requests = 0;
  if (collection === undefined) {
    const res = await fetchImpl(collectionUrl, { signal });
    if (!res.ok) throw new CngError(`Collection fetch failed: HTTP ${res.status}`, 'DATASET_UNRESOLVED', { context: { status: res.status, url: collectionUrl } });
    collection = await res.json();
    requests = 1;
  }
  const itemLinks = (collection.links ?? []).filter((l) => l.rel === 'item').slice(0, STAC_ITEM_CAP);
  const parts = new Array(itemLinks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < itemLinks.length) {
      const i = cursor++;
      // STAC item `href`s are routinely relative to the document that links
      // them (every real catalog we tested against -- firms-catalog,
      // s2-stac-geoparquet -- publishes "./year=2026/2026.json" style
      // hrefs), so resolve against `collectionUrl` before fetching. A bare
      // `fetch(itemLinks[i].href)` either throws (Node, no base URL) or
      // silently resolves against the wrong document (a browser resolves a
      // relative URL against the *page's* location, not the collection
      // JSON's), so every item fetch 404s against a real collection.
      const itemUrl = new URL(itemLinks[i].href, collectionUrl).toString();
      const itemRes = await fetchImpl(itemUrl, { signal });
      requests += 1;
      if (!itemRes.ok) continue;
      const item = await itemRes.json();
      parts[i] = partsFromStacItem(item, itemUrl, keys);
    }
  }
  await Promise.all(Array.from({ length: Math.min(STAC_ITEM_CONCURRENCY, itemLinks.length) }, worker));
  // One item can be several parts, so the slots are flattened in item order:
  // a part list stays stable across calls, which `partListingKey` and every
  // `est.files` count depend on.
  return { parts: parts.flat().filter(Boolean), requests };
}

/** The one `spec` value an estimate warning uses for a silently-passed-over data-role asset (finding 2a). */
const DATA_ASSET_SKIPPED = 'data-asset-skipped';

/**
 * Choose which asset(s) of one STAC item (or collection-mirror row) are
 * PARTS of one table, and which OTHER `data`-role parquet assets were
 * passed over as a result -- shared by `partsFromStacItem` (one item -> N
 * parts) and `partFromMirrorRow` (one row -> one part) so the two paths
 * cannot disagree about what counts as a slice.
 *
 * `chosen`: every asset entry `[key, asset]` this item/row contributes as a
 * part. See `partsFromStacItem`'s doc comment for the full rule.
 *
 * `skipped`: a `data`-role asset that is ALSO plainly parquet but was not
 * chosen, because a different asset qualified as a slice and this one
 * carries a role beyond `data` (e.g. `['data', 'aggregate']`). This is the
 * case the selection rule cannot tell from "a different product" (FIRMS'
 * `aggregate-r5`/`aggregate-r8` beside `data`) without false positives, so
 * rather than guess it is reported as a note instead of silently dropped.
 *
 * @param {Record<string, any>|undefined} assets
 * @returns {{ chosen: [string, any][], skipped: [string, any][] }}
 */
function selectDataAssets(assets) {
  const entries = Object.entries(assets ?? {}).filter(([, a]) => a && typeof a === 'object' && typeof a.href === 'string' && a.href);
  const dataEntries = entries.filter(([, a]) => Array.isArray(a.roles) && a.roles.includes('data'));
  const looksParquet = (a) => /parquet/i.test(a.type ?? '') || /\.(parquet|pq)$/i.test(a.href.split(/[?#]/)[0]);
  const slices = dataEntries.filter(([, a]) => a.roles.length === 1 && looksParquet(a));
  const chosen = slices.length > 0 ? slices : dataEntries.length > 0 ? dataEntries.slice(0, 1) : entries.slice(0, 1);
  const skipped = slices.length > 0 ? dataEntries.filter(([, a]) => a.roles.length !== 1 && looksParquet(a)) : [];
  return { chosen, skipped };
}

/**
 * The parts of ONE STAC item: one per asset whose `roles` include `data`.
 *
 * **Every such asset, not the first.** The live Sentinel-2 C1 item for 2026
 * has five -- `data` (the year's archive, folded periodically) and `live`,
 * `live-09`, `live-10`, `live-11` (rolling monthly tails, rewritten daily) --
 * and they are DISJOINT: each live part is built with `--exclude-ids-from`
 * the archive, so it holds rows the archive does not. Keeping only the first
 * meant a search could not return any scene acquired since the last fold,
 * and said nothing about it: `part-time` pruned against the ITEM's declared
 * interval, which includes the missing days, while the one file read stopped
 * two months earlier (spec-draft/parquet-sidecar.md §14).
 *
 * An asset's own `start_datetime`/`end_datetime`/`datetime` is its part's
 * interval when it declares one -- which the real item does, for four of its
 * five assets, and which is the whole reason a November window can now be
 * narrowed to the file that holds November. An asset that declares none
 * falls back to the item's span, so it can never be pruned away wrongly; it
 * is simply read when it might not have needed to be.
 *
 * **"Every data asset" is narrower than it sounds, and has to be.** A
 * `data` role alone does not make two files two slices of ONE table: the
 * FIRMS detections item publishes `data` (the detections) beside
 * `aggregate-r5` and `aggregate-r8`, all three parquet with a `data` role,
 * and they are different tables with different schemas -- reading them as
 * parts of one dataset would be nonsense, not a bigger answer. The
 * discriminator used here is that an asset which is **plainly and only
 * data** (`roles` is exactly `['data']`) and is **plainly parquet** (by
 * media type or extension) is a slice; an asset that carries a further,
 * more specific role is declaring itself a different product
 * (`['data', 'aggregate']`), and an asset of another format is not a part
 * at all. Sentinel-2's five live assets each carry exactly `['data']`.
 *
 * When nothing qualifies, the long-standing behaviour is kept exactly: the
 * first `data`-role asset, else the first asset of any kind -- both
 * order-dependent, and known to be so. So this can only ever ADD parts
 * where several files declare themselves plainly as slices of one table.
 *
 * An item with no `data` role at all keeps the long-standing fallback of its
 * first asset, which is order-dependent and known to be so.
 *
 * @param {any} item @param {string} itemUrl @param {import('./types.js').PartitionKey[]} keys
 * @returns {import('./types.js').DatasetPart[]}
 */
function partsFromStacItem(item, itemUrl, keys) {
  const { chosen, skipped } = selectDataAssets(item.assets);
  const itemStart = item.properties?.datetime ?? item.properties?.start_datetime ?? null;
  const itemEnd = item.properties?.datetime ?? item.properties?.end_datetime ?? null;
  const out = [];
  // Two asset KEYS can resolve to the identical file (`./items.parquet` and
  // `items.parquet` are the same path against the same item URL): keeping
  // both would read every row of that file twice, silently. Dedupe by the
  // RESOLVED url, keeping the first declared.
  const seenUrls = new Set();
  for (const [key, asset] of chosen) {
    // Same relative-href problem one level down: an asset href is relative
    // to the *item's* URL, not the collection's.
    let partUrl;
    try {
      partUrl = new URL(asset.href, itemUrl).toString();
    } catch {
      continue;
    }
    if (seenUrls.has(partUrl)) continue;
    seenUrls.add(partUrl);
    const indexAsset = indexAssetFor(item.assets, key);
    out.push({
      url: partUrl,
      bbox: item.bbox,
      interval: [asset.datetime ?? asset.start_datetime ?? itemStart, asset.datetime ?? asset.end_datetime ?? itemEnd],
      keys: keysFromHiveUrl(partUrl, keys),
      ...(indexAsset ? { indexUrl: new URL(indexAsset.href, itemUrl).toString() } : {}),
    });
  }
  // The skipped-asset note (finding 2a): attached to the first part this
  // item produced, never repeated per part, so a 5-asset Sentinel-2-shaped
  // item with one skipped asset reports it once, not five times.
  if (skipped.length > 0 && out.length > 0) {
    out[0].notes = [...(out[0].notes ?? []), { code: DATA_ASSET_SKIPPED, url: itemUrl, assets: skipped.map(([key]) => key) }];
  }
  return out;
}

async function enumerateBucketListing(endpoint, prefix, fetchImpl, signal) {
  const url = `${endpoint}?list-type=2&prefix=${encodeURIComponent(prefix)}`;
  const res = await fetchImpl(url, { signal });
  if (!res.ok) throw new CngError(`Bucket listing failed: HTTP ${res.status}`, 'DATASET_UNRESOLVED', { context: { status: res.status, url } });
  const xml = await res.text();
  const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
  return { parts: keys.map((key) => ({ url: new URL(key, endpoint).toString() })), requests: 1 };
}

/**
 * Partition-level pruning cascade (design doc §2.7 steps 1-2): explicit
 * `filter.partitions` first, then bbox/time against each part's own
 * declared `bbox`/`interval` (when present).
 * @param {import('./types.js').DatasetPart[]} parts
 * @param {import('@cngeo/spec').BBox[]|null} areaBBoxes
 * @param {import('./types.js').TimeFilter|undefined} time
 * @param {Readonly<Record<string, import('./types.js').PartitionValueFilter>>|undefined} explicitPartitions
 * @returns {{ selected: import('./types.js').DatasetPart[], stages: import('./types.js').PruneStage[] }}
 */
export function partitionPruneCascade(parts, areaBBoxes, time, explicitPartitions) {
  /** @type {import('./types.js').PruneStage[]} */
  const stages = [];
  let current = parts;

  if (explicitPartitions && Object.keys(explicitPartitions).length > 0) {
    const before = current.length;
    current = current.filter((p) => {
      if (!p.keys) return true;
      return Object.entries(explicitPartitions).every(([k, pf]) => {
        const v = p.keys[k];
        if (v === undefined) return true;
        if (pf.op === 'all') return true;
        if (pf.op === 'in') return pf.values.includes(v);
        if (pf.op === 'between') return v >= pf.low && v <= pf.high;
        return true;
      });
    });
    stages.push({ stage: 'partition', before, after: current.length, basis: `partition:keys explicit filter on ${Object.keys(explicitPartitions).join(', ')}` });
  }

  if (time && (time.start || time.end)) {
    const before = current.length;
    const startMs = time.start ? Date.parse(time.start) : -Infinity;
    const endMs = time.end ? Date.parse(time.end) : Infinity;
    const next = current.filter((p) => {
      if (!p.interval) return true;
      const [s, e] = p.interval;
      const partStart = s ? Date.parse(s) : -Infinity;
      const partEnd = e ? Date.parse(e) : Infinity;
      return partEnd >= startMs && partStart <= endMs;
    });
    if (next.length !== before) stages.push({ stage: 'part-time', before, after: next.length, basis: `time window overlaps part interval` });
    current = next;
  }

  if (areaBBoxes) {
    const before = current.length;
    const next = current.filter((p) => {
      if (!p.bbox) return true;
      return areaBBoxes.some((abox) => bboxesIntersect(p.bbox, abox));
    });
    if (next.length !== before || parts.some((p) => p.bbox)) {
      stages.push({ stage: 'part-bbox', before, after: next.length, basis: 'part bbox ∩ area bboxes' });
    }
    current = next;
  }

  return { selected: current, stages };
}
