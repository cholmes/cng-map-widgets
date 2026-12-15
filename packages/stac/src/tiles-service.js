// @cngeo/stac -- resolving a server-rendered raster tileset for a collection,
// against a Portolan tiles service (tiles.portolan-sdi.org).
//
// This is the client half of that service's raster contract
// (docs/contracts.md §8, §18; issues #36 G4 and #41), and it is deliberately
// a SMALL, exact reading of it:
//
//   - `lookup/{prefix}.json` -- one shard of an href-keyed index, `{prefix}`
//     being the first two lowercase hex characters of the SHA-256 digest of
//     the href's UTF-8 bytes, hashed EXACTLY as the document stores it. The
//     whole `lookup.json` is the fallback where no digest is available
//     (`crypto.subtle` needs a secure context).
//   - `by_raster_href` -- a map from a publisher URL to a LIST of typed
//     records `{ id, kind: 'cog'|'cog-mosaic'|'zarr', asset_key?, presets }`.
//     The key for a `cog-mosaic` is the collection's ITEM-MIRROR URL, which
//     is the only URL a client can hold for one (a mosaic's own href is null
//     by construction). A record with no preset has no tiles, no TileJSON and
//     no route: it is dropped here rather than resolved to a dead end.
//   - `/raster/{id}/{preset}/tilejson.json` -- a static TileJSON with
//     `tiles`, `minzoom`, `maxzoom`, `bounds`, `attribution`, `tileSize`
//     (always 256) and `portolan:source`, and NO `vector_layers`.
//
// WHY A SECOND IMPLEMENTATION, when portolan-browser's `tileServer.js`
// already has one (its PR #176). That one is inside a Vue app and reaches
// into its own caches and its own "unusable archive" bookkeeping; this one is
// framework-free and is what a plain page gets. They must not DIVERGE, so:
// the strict checks are the same three (a document with `vector_layers` is
// refused, a document with no `tiles` is refused, and `portolan:source` must
// equal the href the record was resolved under), and a host that already has
// the browser's resolver passes it in as `options.resolve` rather than paying
// for this one -- see `seamlessTiers`.
//
// The `portolan:source` check is the one that matters most and is the
// easiest to leave out: the service documents its ids as sticky rather than
// derivable, so a stale lookup shard can name a tileset that has since been
// rebuilt from a different asset. Drawing it would put another publisher's
// pixels on the map under this collection's attribution.

import { LAYER_SPEC, validateLayerSpec } from '@cngeo/spec';

const trimSlash = (url) => String(url ?? '').replace(/\/+$/, '');

/** The kinds of raster record the service publishes. Anything else is left alone, not guessed at. */
export const RASTER_KINDS = Object.freeze(['cog', 'cog-mosaic', 'zarr']);

/** The whole-index lookup document. */
export const lookupUrl = (baseUrl) => `${trimSlash(baseUrl)}/lookup.json`;

/** One shard of the href index. `prefix` is two lowercase hex characters. */
export const shardUrl = (baseUrl, prefix) => `${trimSlash(baseUrl)}/lookup/${prefix}.json`;

/**
 * The TileJSON of one preset of one raster tileset.
 *
 * The id is NOT percent-encoded, which matters: the service's raster ids have
 * the shape `{catalog}/{collection}/mosaic/{asset}/{slice}`, and its route
 * takes those slashes as path segments. Encoding them would ask for
 * `/raster/a%2Fb/...`, which is a different path. portolan-browser's
 * `tileServer.js` builds the same URL the same way, and the service documents
 * its ids as sticky rather than derivable, so they are already path-safe.
 */
export const rasterTilejsonUrl = (baseUrl, id, preset) => `${trimSlash(baseUrl)}/raster/${id}/${preset}/tilejson.json`;

/**
 * The shard that holds an href: the first two lowercase hex characters of the
 * SHA-256 digest of its UTF-8 bytes.
 *
 * Returns null where the Web Crypto digest is unavailable -- `crypto.subtle`
 * needs a secure context, so a page served over plain HTTP has none, and a
 * caller then reads the whole lookup document instead.
 * @param {string} href
 * @returns {Promise<string|null>}
 */
export async function shardPrefix(href) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof TextEncoder === 'undefined') return null;
  try {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(href));
    return new Uint8Array(digest)[0].toString(16).padStart(2, '0');
  } catch {
    return null;
  }
}

/** One index entry as this client uses it, or null for one it cannot use. */
function rasterRecord(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { id, kind } = entry;
  if (typeof id !== 'string' || !id || !RASTER_KINDS.includes(kind)) return null;
  const presets = Array.isArray(entry.presets) ? entry.presets.filter((p) => typeof p === 'string' && p) : [];
  // The tile route is `/raster/{id}/{preset}/{z}/{x}/{y}.png`: a preset is not
  // optional and there is no default to fall back on.
  if (!presets.length) return null;
  return { id, kind, presets, assetKey: typeof entry.asset_key === 'string' ? entry.asset_key : null };
}

async function fetchJson(url, fetchImpl, signal) {
  try {
    const res = await fetchImpl(url, signal ? { signal } : undefined);
    if (!res.ok) return null;
    const doc = await res.json();
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    // An unreachable tiles service is not an error in a map: it is one fewer
    // tier. Every caller here treats null as "the service holds nothing".
    return null;
  }
}

/**
 * The raster records the service holds for one publisher URL, in index order,
 * with the unusable ones dropped. `[]` means it renders nothing for this URL,
 * which is the common answer.
 *
 * A shard is AUTHORITATIVE for its own prefix: an href a loaded shard does not
 * list is an href the service does not hold, and the whole index is not read
 * to check. A shard that loads without a `by_raster_href` key at all is a
 * service older than the raster branch, and the whole index lacks that key for
 * the same reason -- so that too is an empty answer, not a reason to fetch a
 * national-scale document. (portolan-browser's `loadSourceIndex` takes exactly
 * this position, and its `missingIsEmpty` is this paragraph.)
 *
 * @param {string} baseUrl The service's base URL.
 * @param {string} href The publisher URL to resolve: an item-mirror URL for a mosaic, an asset URL for a COG.
 * @param {{ fetch?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<{ id: string, kind: string, presets: string[], assetKey: string|null }[]>}
 */
export async function resolveRasterRecords(baseUrl, href, options = {}) {
  if (!baseUrl || typeof href !== 'string' || !href) return [];
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const prefix = await shardPrefix(href);
  let index = null;
  if (prefix) {
    const shard = await fetchJson(shardUrl(baseUrl, prefix), fetchImpl, options.signal);
    if (shard) index = shard.by_raster_href ?? {};
  }
  if (index === null) {
    const whole = await fetchJson(lookupUrl(baseUrl), fetchImpl, options.signal);
    index = whole?.by_raster_href ?? null;
  }
  const entries = index && typeof index === 'object' ? index[href] : null;
  if (!Array.isArray(entries)) return [];
  return entries.map(rasterRecord).filter(Boolean);
}

/**
 * The fields a MapLibre raster source needs, read out of a raster TileJSON, or
 * null for a document that cannot back one.
 *
 * Refused: a document naming `vector_layers` (it is a vector tileset, and
 * drawing it as a raster source would ask for `.png` tiles of an `.mvt`
 * route), and one with no tile templates.
 * @param {unknown} doc
 * @returns {{ tiles: string[], tileSize: number, minzoom?: number, maxzoom?: number, bounds?: number[], attribution?: string, source?: string }|null}
 */
export function rasterTilejsonFields(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const d = /** @type {Record<string, any>} */ (doc);
  if (Array.isArray(d.vector_layers) && d.vector_layers.length > 0) return null;
  const tiles = Array.isArray(d.tiles) ? d.tiles.filter((t) => typeof t === 'string' && t) : [];
  if (!tiles.length) return null;
  /** @type {any} */
  // The service bakes 256-pixel tiles and states it in every document;
  // MapLibre's own default is 512, so the fallback has to be written down
  // rather than left out.
  const fields = { tiles, tileSize: typeof d.tileSize === 'number' ? d.tileSize : 256 };
  for (const field of ['minzoom', 'maxzoom']) if (typeof d[field] === 'number') fields[field] = d[field];
  if (Array.isArray(d.bounds) && d.bounds.length === 4 && d.bounds.every((n) => typeof n === 'number' && Number.isFinite(n))) fields.bounds = d.bounds;
  if (typeof d.attribution === 'string') fields.attribution = d.attribution;
  if (typeof d['portolan:source'] === 'string') fields.source = d['portolan:source'];
  return fields;
}

/**
 * Load one raster TileJSON. `null` for anything that cannot back a source.
 * @param {string} url
 * @param {{ fetch?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function loadRasterTilejson(url, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const doc = await fetchJson(url, fetchImpl, options.signal);
  return doc ? rasterTilejsonFields(doc) : null;
}

/**
 * The preset to ask for: the caller's choice where the record offers it, else
 * the record's first, which the service lists in the order it means them tried.
 * @param {{ presets: string[] }|null} record @param {string|null} [preferred]
 */
export function rasterPreset(record, preferred = null) {
  if (!record?.presets?.length) return null;
  return preferred && record.presets.includes(preferred) ? preferred : record.presets[0];
}

/**
 * Resolve ONE server-rendered tileset of a single COG the service holds: the
 * record, the preset and the TileJSON fields, with `portolan:source` checked
 * against the href it was resolved under, exactly as `resolveMosaicTileset`
 * does for a mosaic.
 *
 * The href here is the COG'S OWN URL -- a collection-level asset, typically
 * one with `roles: ['overview']`: a single file depicting the whole
 * collection. That is the one kind of COG the service's index keys. **A
 * per-ITEM asset href is not keyed** (checked against the live index on
 * 2026-12-15: nine scene hrefs across Sentinel-2, NAIP and OpenAerialMap, all
 * absent), so a scene is still drawn from its own bytes by the client and
 * this function answers null for one.
 *
 * @param {string} baseUrl
 * @param {string} href The COG's published URL.
 * @param {{ assetKey?: string|null, preset?: string|null, fetch?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<{ record: object, preset: string, fields: object, tilejson: string }|null>}
 */
export async function resolveCogTileset(baseUrl, href, options = {}) {
  const records = await resolveRasterRecords(baseUrl, href, options);
  const wanted = options.assetKey ?? null;
  const record = records.find((r) => r.kind === 'cog' && (!wanted || !r.assetKey || r.assetKey === wanted));
  if (!record) return null;
  const preset = rasterPreset(record, options.preset);
  const tilejson = rasterTilejsonUrl(baseUrl, record.id, preset);
  const fields = await loadRasterTilejson(tilejson, options);
  if (!fields) return null;
  // The same strict check as a mosaic's, and for the same reason: a stale
  // shard can name a tileset rebuilt from another publisher's file.
  if (fields.source !== undefined && fields.source !== href) return null;
  return { record, preset, fields, tilejson };
}

/**
 * Resolve ONE server-rendered mosaic for a collection's item mirror: the
 * record, the preset, and the TileJSON fields, with `portolan:source` checked
 * against the href it was resolved under.
 *
 * `options.assetKey` is the item asset the mosaic must depict
 * (`mosaic:assets[0]`): one item mirror carries one mosaic per COG item asset
 * key, so without this a two-asset collection would draw whichever came
 * first. A record whose `asset_key` is absent is accepted for any asset -- the
 * service omits the field rather than writing null, and for a single-asset
 * collection there is nothing to disambiguate.
 *
 * @param {string} baseUrl
 * @param {string} itemsUrl The collection's `collection-mirror` URL.
 * @param {{ assetKey?: string|null, preset?: string|null, fetch?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<{ record: object, preset: string, fields: object, tilejson: string }|null>}
 */
export async function resolveMosaicTileset(baseUrl, itemsUrl, options = {}) {
  const records = await resolveRasterRecords(baseUrl, itemsUrl, options);
  const wanted = options.assetKey ?? null;
  const record = records.find((r) => r.kind === 'cog-mosaic' && (!wanted || !r.assetKey || r.assetKey === wanted));
  if (!record) return null;
  const preset = rasterPreset(record, options.preset);
  const tilejson = rasterTilejsonUrl(baseUrl, record.id, preset);
  const fields = await loadRasterTilejson(tilejson, options);
  if (!fields) return null;
  // The strict check. `portolan:source` is the publisher URL the service read,
  // and the service documents it as the SAME string the lookup keys the record
  // under; a mismatch means the index and the document disagree about what
  // this tileset renders, and the safe reading of that is "no mosaic".
  if (fields.source !== undefined && fields.source !== itemsUrl) return null;
  return { record, preset, fields, tilejson };
}

/**
 * The `source` of a `raster-tiles` LayerSpec, from a raster TileJSON's
 * fields: the one place that mapping is written down, so a mosaic tier
 * (`seamlessTiers`) and a swapped-over collection COG (`preferServerTiles`)
 * cannot describe the same document differently.
 *
 * The tile templates themselves go in, not the TileJSON's URL: a LayerSpec is
 * self-contained, and handing MapLibre the document URL would cost a second
 * fetch of it per layer.
 * @param {{ tiles: string[], tileSize: number, minzoom?: number, maxzoom?: number, bounds?: number[], attribution?: string }} fields
 */
export function rasterTilesSource(fields) {
  return {
    tiles: fields.tiles,
    tileSize: fields.tileSize,
    ...(fields.minzoom === undefined ? {} : { minzoom: fields.minzoom }),
    ...(fields.maxzoom === undefined ? {} : { maxzoom: fields.maxzoom }),
    ...(fields.bounds ? { bounds: fields.bounds } : {}),
    // An empty string is what the service sends for "no credit of its own",
    // and MapLibre would render it as an empty attribution entry.
    ...(fields.attribution ? { attribution: fields.attribution } : {}),
  };
}

/**
 * Draw what the tiles service already renders, instead of reading it in the
 * browser: every `cog` layer whose file the service holds becomes a
 * `raster-tiles` layer of the same id, title, extent and credit.
 *
 * Takes the layers `layersFromCollection` produced, so the decision of WHAT a
 * collection shows stays in one place and this only changes HOW one of them
 * is drawn. Everything else -- vector tiles, the scenes table, anything the
 * service does not hold -- is passed through untouched, which is the point:
 * **this never takes a layer away**. A service that is down, or that holds
 * nothing, leaves the list exactly as it came in.
 *
 * What the live service holds, measured 2026-12-15 against the three
 * collections `examples/imagery-search` searches: one file, NAIP's
 * `overview_national` national overview COG. Sentinel-2 C1 L2A and
 * OpenAerialMap have nothing in the index at all -- not their item mirrors,
 * not their collection documents, and not one of the nine per-scene hrefs
 * sampled from them.
 *
 * @param {import('@cngeo/spec').LayerSpec[]} layers
 * @param {{ tilesService?: string|null, preset?: string|null, fetch?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<{ layers: import('@cngeo/spec').LayerSpec[], moved: { id: string, url: string, tilesetId: string, preset: string, tilejson: string }[], kept: { id: string, url: string }[] }>}
 */
export async function preferServerTiles(layers, options = {}) {
  const list = Array.isArray(layers) ? layers : [];
  const baseUrl = options.tilesService;
  const moved = [];
  const kept = [];
  if (!baseUrl) return { layers: list, moved, kept: list.filter((l) => l?.kind === 'cog').map((l) => ({ id: l.id, url: l.source?.url })) };
  const out = [];
  for (const layer of list) {
    if (layer?.kind !== 'cog' || typeof layer.source?.url !== 'string') {
      out.push(layer);
      continue;
    }
    const resolved = await resolveCogTileset(baseUrl, layer.source.url, options);
    if (!resolved) {
      kept.push({ id: layer.id, url: layer.source.url });
      out.push(layer);
      continue;
    }
    moved.push({ id: layer.id, url: layer.source.url, tilesetId: resolved.record.id, preset: resolved.preset, tilejson: resolved.tilejson });
    out.push(
      validateLayerSpec({
        ...layer,
        spec: LAYER_SPEC,
        kind: 'raster-tiles',
        source: rasterTilesSource(resolved.fields),
      }),
    );
  }
  return { layers: out, moved, kept };
}
