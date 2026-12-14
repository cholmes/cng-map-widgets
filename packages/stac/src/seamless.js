// @cngeo/stac -- seamlessTiers: the rendering ladder for one raster
// collection, decided from its document (plus, optionally, a tiles service).
//
// The question this answers is the plan's D2: "given this collection, what
// does a map draw at each zoom so that a reader never has to visit an item to
// see full resolution?" The answer is an ORDERED LADDER of tiers, each one a
// LayerSpec (or the instructions to make one) with the zoom range it owns and
// the reason it is there. `@cngeo/maplibre`'s `createSeamlessRasterLayer`
// puts the ladder on a map; everything that DECIDES the ladder is here, with
// no DOM and no map library, so the rules are unit-testable and a Vue, an
// OpenLayers or a QGIS host can reuse them.
//
// THE FOUR TIERS, and the rule that selects each:
//
//   a. `mosaic`     -- ONE server-rendered XYZ source per slice. Resolvable
//      when the tiles service holds a `cog-mosaic` record for this
//      collection's item-mirror URL. For a wall-to-wall collection this tier
//      is the WHOLE ladder: the service advertises z0 -> a GSD-derived
//      maxzoom and renders the collection's overview COG itself below the
//      item-index floor, so one MapLibre raster source is already seamless
//      and the client needs no tier logic at all (server contract, #36 G3).
//      That is the single most important consequence of this whole design,
//      and it is why `seamless: true` is reported separately: the client's
//      job for the best-published class of catalog is to get out of the way.
//
//   b. `overview`   -- the collection's own overview COG, drawn client-side
//      by the existing deck.gl path. The low-zoom tier when there is no
//      server mosaic.
//
//   c. `footprints` -- where there is no overview: footprint PMTiles if the
//      collection publishes them, else budget-capped viewport-filtered reads
//      of the item mirror through the same query core the scene search uses.
//      "The fallback is a first-class experience, not an error state."
//
//   d. `items`      -- the items' own COGs for the viewport, from `itemZoom`
//      up, capped. This is the tier that closes "they never have to visit
//      individual items to see full resolution".
//
// WHAT IS DELIBERATELY NOT HERE. No fetching of the collection (the caller
// has it), no reading of a COG header, and no count of the item mirror. The
// one network call this makes is the tiles-service lookup for tier (a), and
// it is skipped entirely when no service is configured -- so with no
// `tilesService` this function is as synchronous-in-spirit as
// `layersFromCollection`, and as cheap.

import { CngError, LAYER_SPEC, validateLayerSpec } from '@cngeo/spec';
import { layersFromCollection } from './layers-from-collection.js';
import { mosaicProfile, resolveSelection } from './mosaic.js';
import { resolveMosaicTileset } from './tiles-service.js';
import { isTiffType } from './media-type.js';
import { httpUrl } from './url.js';

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasRole = (a, role) => Array.isArray(a?.roles) && a.roles.includes(role);

/** Earth's equatorial circumference in metres, as the tiles service uses it. */
const CIRCUMFERENCE = 40075016.686;

/** Most item COGs drawn at once. The existing client-side cap, kept. */
export const DEFAULT_MAX_ITEMS = 16;

/**
 * Most row groups a footprint read may select before it is refused as
 * over-budget. The plan says this before a row is read, which is why it is
 * the budget's unit: a read's bytes are not knowable in advance, but the
 * number of row groups it will open is.
 *
 * 64 is chosen from the two ends of the measured range: FTW 2024's mirror is
 * ONE row group (14,593 items, 19.98 MB), so every footprint read of it is
 * inside this; Sentinel-2's 31.5M-row archive is far outside it at any
 * viewport, which is the correct answer for a collection the plan's §2 table
 * marks "no server mosaic, by design".
 */
export const DEFAULT_MAX_ROW_GROUPS = 64;

/** Most footprints one read delivers. */
export const DEFAULT_FOOTPRINT_LIMIT = 2000;

/**
 * The WebMercator zoom whose nominal ground resolution is closest to `gsd`.
 *
 * The same formula the tiles service applies to decide a mosaic's `maxzoom`
 * (`probe.zoom_from_gsd`: `circumference · cos(latitude) / (256 · 2**zoom)`),
 * written here so the client and the server agree about what "native
 * resolution" means for one collection rather than each inventing a number.
 * `latitude` is where the gsd was measured; omitted, the equatorial form is
 * used, which is what a collection-level `summaries.gsd` is.
 *
 * @param {number} gsd Ground sample distance in METRES, as STAC defines it.
 * @param {{ latitude?: number }} [options]
 * @returns {number|null} null when `gsd` is not a usable positive number.
 */
export function zoomFromGsd(gsd, options = {}) {
  const metres = Number(gsd);
  if (!Number.isFinite(metres) || metres <= 0) return null;
  const latitude = Number.isFinite(options.latitude) ? options.latitude : 0;
  const cos = Math.cos((Math.abs(latitude) * Math.PI) / 180);
  if (!(cos > 0)) return null;
  const zoom = Math.round(Math.log2((CIRCUMFERENCE * cos) / (256 * metres)));
  return Math.min(24, Math.max(0, zoom));
}

/** The finest (smallest) gsd a collection declares, in metres, or null. */
function gsdOf(collection) {
  const summary = collection?.summaries?.gsd;
  const values = [];
  if (Array.isArray(summary)) values.push(...summary.map(Number));
  else if (isObject(summary)) values.push(Number(summary.minimum));
  else if (summary !== undefined) values.push(Number(summary));
  // A collection with no `gsd` summary may still say it per band, which is
  // where FTW and most raster-extension publishers put it.
  for (const asset of Object.values(isObject(collection?.item_assets) ? collection.item_assets : {})) {
    for (const band of Array.isArray(asset?.bands) ? asset.bands : []) {
      const res = Number(band?.['raster:spatial_resolution']);
      if (Number.isFinite(res)) values.push(res);
    }
  }
  const usable = values.filter((n) => Number.isFinite(n) && n > 0);
  return usable.length ? Math.min(...usable) : null;
}

/** The centre latitude of a collection's first spatial extent, for the gsd conversion. */
function centreLatitude(collection) {
  const b = collection?.extent?.spatial?.bbox?.[0];
  if (!Array.isArray(b)) return undefined;
  const box = b.length === 6 ? [b[0], b[1], b[3], b[4]] : b;
  const [, south, , north] = box;
  if (!Number.isFinite(south) || !Number.isFinite(north)) return undefined;
  // The MIDPOINT, not the extreme: a collection spanning -56 to 81 degrees
  // has no one latitude, and the middle is the honest single number. The
  // server makes this choice per ROW, which it can and a document cannot.
  return (south + north) / 2;
}

/**
 * Which collection-level COG is the overview for `slice`.
 *
 * Assets that declare a DIFFERENT `mosaic:slice` are out of the running
 * entirely -- they are another slice's pixels. Among what is left the order
 * is: an asset whose `mosaic:slice` is this slice (a per-slice overview --
 * the extension allows `mosaic:slice` on an asset for exactly this), then one
 * with role `overview`, then any collection-level GeoTIFF. A thumbnail is
 * never one: it is a picture of the data, not the data.
 *
 * Returns `{ asset, why }`, or `{ asset: null, reason }` with a sentence for
 * the ladder's `skipped` -- "every overview here belongs to another slice" is
 * a different thing from "there is no overview", and a reader deserves to be
 * told which.
 */
function overviewAssetOf(collection, slice) {
  const entries = Object.entries(isObject(collection?.assets) ? collection.assets : {})
    .filter(([, a]) => isObject(a) && !hasRole(a, 'thumbnail'))
    .map(([key, a]) => ({ key, ...a }));
  const all = entries.filter((a) => isTiffType(a.type) || hasRole(a, 'overview'));
  if (!all.length) return { asset: null, reason: 'the collection publishes no overview COG' };

  // An asset that declares a `mosaic:slice` belongs to THAT slice. Drawing
  // one under another slice is not a near miss -- it is a different year's
  // pixels, labelled as this year's. So a mismatching asset is removed here
  // rather than reached by any later fallback.
  const cogs = all.filter((a) => a['mosaic:slice'] === undefined || a['mosaic:slice'] === slice);
  const sliced = slice === null || slice === undefined ? null : cogs.find((a) => a['mosaic:slice'] === slice);
  if (sliced) return { asset: sliced, why: 'per-slice overview asset' };
  const byRole = cogs.find((a) => hasRole(a, 'overview'));
  if (byRole) return { asset: byRole, why: 'overview-role asset' };
  if (cogs.length) return { asset: cogs[0], why: 'the collection’s only GeoTIFF asset' };
  return {
    asset: null,
    reason: `the collection’s overview COGs all belong to another slice (${all.map((a) => JSON.stringify(a['mosaic:slice'])).join(', ')})`,
  };
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * @typedef {Object} SeamlessTier
 * @property {'mosaic'|'overview'|'footprints'|'items'} tier
 * @property {string} source   Where the pixels (or the shapes) come from: `server`, `cog`, `pmtiles`, `mirror`, `items`.
 * @property {number} minzoom  The zoom this tier starts at, inclusive.
 * @property {number} maxzoom  The zoom it stops at, inclusive.
 * @property {string} why      Why the ladder has it, in words -- the sentence a "showing" indicator reads from.
 * @property {import('@cngeo/spec').LayerSpec} [spec]   A layer the host can add as it stands (tiers a, b, c-pmtiles).
 * @property {object} [items]  For the tiers that read the item mirror: `{ url, kind, collectionUrl }`.
 * @property {object} [budget] For the footprint tier: `{ maxRowGroups, limit }`.
 * @property {number} [maxItems]
 * @property {string} [asset]  For the item tier: the item asset key to draw.
 *
 * @typedef {Object} SeamlessPlan
 * @property {string} id
 * @property {string} title
 * @property {string} collectionUrl
 * @property {import('./mosaic.js').MosaicProfile} mosaic
 * @property {import('./mosaic.js').MosaicSelection} selection
 * @property {SeamlessTier[]} tiers        Bottom-of-the-ladder first (lowest zoom first).
 * @property {{ native: number|null, item: number, footprint: number }} zooms
 * @property {boolean} seamless            True when ONE source covers every zoom: a server mosaic over a
 *   wall-to-wall collection. The client then has no tier logic to do.
 * @property {{ tier: string, reason: string }[]} skipped   Tiers the ladder has NOT got, and why.
 * @property {object[]} attribution
 */

/**
 * Assemble the ladder for a raster collection.
 *
 * @param {Record<string, any>} collection A STAC Collection.
 * @param {{
 *   baseUrl: string,
 *   tilesService?: { baseUrl?: string, preset?: string, resolve?: Function } | string | null,
 *   asset?: string,
 *   slice?: string|number|null,
 *   slices?: (string|number)[],
 *   itemZoom?: number,
 *   overviewZoom?: number,
 *   footprintZoom?: number,
 *   maxZoom?: number,
 *   maxItems?: number,
 *   maxRowGroups?: number,
 *   footprintLimit?: number,
 *   fetch?: typeof fetch,
 *   signal?: AbortSignal,
 * }} options
 *   `baseUrl` is the collection document's own absolute URL (required, as
 *   `layersFromCollection`'s is: Portolan collections use relative hrefs).
 *   `tilesService` is a base URL, `{ baseUrl, preset }`, or `{ resolve }` --
 *   a host that already has a resolver (portolan-browser's `tileServer.js`)
 *   passes it rather than paying for this package's own.
 *   `overviewZoom` is the overview COG's OWN native zoom, when the host has
 *   read its header; it is what `itemZoom` is derived from when given.
 * @returns {Promise<SeamlessPlan>}
 * @throws {CngError} `LAYER_INVALID` for a non-collection or a missing `baseUrl`
 *   (from `layersFromCollection`).
 */
export async function seamlessTiers(collection, options = {}) {
  const layers = layersFromCollection(collection, { baseUrl: options.baseUrl });
  const scenes = layers.find((l) => l.kind === 'scenes');
  const pmtiles = layers.find((l) => l.kind === 'pmtiles-vector');
  const attribution = layers[0]?.attribution ?? [];
  const collectionUrl = httpUrl(options.baseUrl);

  const mosaic = mosaicProfile(collection, { asset: options.asset });
  const selection = resolveSelection(mosaic, { slice: options.slice, slices: options.slices });

  // --- the zoom ladder ------------------------------------------------------
  const native = zoomFromGsd(gsdOf(collection), { latitude: centreLatitude(collection) });
  const maxZoom = options.maxZoom ?? 22;
  // Where the items' own pixels take over. From the overview's real native
  // zoom when the host has read it; otherwise six levels below the items'
  // native zoom, which is where a single-file overview of a whole collection
  // runs out in practice (FTW 2024, measured: items are 2.5 m => native z16,
  // and its overview COG is 262,144 px wide => its own native z10). Stated as
  // a heuristic, overridable, and reported in `zooms` so a host can show it.
  const itemZoom = clamp(
    Math.trunc(options.itemZoom ?? (options.overviewZoom !== undefined ? options.overviewZoom + 1 : (native ?? 18) - 6)),
    1,
    maxZoom,
  );

  /** @type {SeamlessTier[]} */
  const tiers = [];
  /** @type {{ tier: string, reason: string }[]} */
  const skipped = [];
  const itemsUrl = scenes?.source?.items?.kind === 'parquet' ? scenes.source.items.url : null;
  const itemsRef = scenes
    ? { url: itemsUrl, kind: scenes.source.items.kind, collectionUrl: scenes.source.collectionUrl }
    : null;

  // One rule, one number, declared before the first path that can return:
  // `plan()` reports `zooms.footprint` and the footprint tier uses it as
  // `minzoom`, and they are the same variable so they cannot say different
  // things. An earlier version computed the plan's copy with its own
  // expression, and reported `itemZoom - 3` for a ladder whose footprints
  // really started at z0.
  const footprintZoomFor = (under) => clamp(Math.trunc(options.footprintZoom ?? (under ? itemZoom - 3 : 0)), 0, itemZoom);
  // The seamless path returns with a mosaic under them and no tier built;
  // every other path reassigns this once `hasOverview` is known.
  let footprintZoom = footprintZoomFor(true);

  // --- tier (a): the server mosaic -----------------------------------------
  const resolved = await resolveServerMosaic(itemsUrl, mosaic, options);
  if (resolved) {
    const fields = resolved.fields;
    tiers.push({
      tier: 'mosaic',
      source: 'server',
      minzoom: fields.minzoom ?? 0,
      maxzoom: fields.maxzoom ?? maxZoom,
      why: `one server-rendered mosaic (${resolved.record.id}, preset “${resolved.preset}”)`,
      spec: validateLayerSpec({
        spec: LAYER_SPEC,
        id: `${collection.id}:mosaic`,
        title: `${layers[0]?.title ?? collection.id} — mosaic`,
        kind: 'raster-tiles',
        source: {
          tiles: fields.tiles,
          tileSize: fields.tileSize,
          ...(fields.minzoom === undefined ? {} : { minzoom: fields.minzoom }),
          ...(fields.maxzoom === undefined ? {} : { maxzoom: fields.maxzoom }),
          ...(fields.bounds ? { bounds: fields.bounds } : {}),
          ...(fields.attribution ? { attribution: fields.attribution } : {}),
        },
        ...(layers[0]?.bbox ? { bbox: layers[0].bbox } : {}),
        ...(scenes?.temporal ? { temporal: scenes.temporal } : {}),
        attribution,
        group: collection.id,
      }),
      record: resolved.record,
      preset: resolved.preset,
      tilejson: resolved.tilejson,
    });
  } else if (!itemsUrl) {
    skipped.push({ tier: 'mosaic', reason: 'the collection publishes no item-mirror URL to resolve a mosaic by' });
  } else if (!options.tilesService) {
    skipped.push({ tier: 'mosaic', reason: 'no tiles service was given' });
  } else {
    skipped.push({ tier: 'mosaic', reason: 'the tiles service holds no mosaic for this collection' });
  }

  // A wall-to-wall collection with a server mosaic IS the whole ladder: the
  // service renders the overview below the item-index floor and the GSD-derived
  // ceiling above it, so there is nothing left for the client to switch
  // between. An `overlap: true` collection is different -- a mosaic there is a
  // base, and picking a scene is still the point -- so its ladder goes on.
  const seamless = tiers.length > 0 && mosaic.overlap === false;
  if (seamless) {
    skipped.push({ tier: 'overview', reason: 'the server mosaic renders the overview itself, below its item-index floor' });
    skipped.push({ tier: 'footprints', reason: 'the items of this collection tile their area (mosaic:overlap false): there is nothing to pick between' });
    skipped.push({ tier: 'items', reason: 'the server mosaic reaches the items’ own native resolution' });
    return plan();
  }

  // --- tier (b): the overview COG ------------------------------------------
  const overview = tiers.length ? null : overviewAssetOf(collection, selection.slice);
  const overviewUrl = overview?.asset ? httpUrl(overview.asset.href, options.baseUrl) : null;
  if (overviewUrl) {
    tiers.push({
      tier: 'overview',
      source: 'cog',
      minzoom: 0,
      // One zoom of overlap with the item tier, so the switch never shows a
      // blank frame while the first item COGs open.
      maxzoom: itemZoom,
      why: `the collection’s ${overview.why}, drawn in the browser`,
      spec: validateLayerSpec({
        spec: LAYER_SPEC,
        id: `${collection.id}:overview`,
        title: overview.asset.title || `${layers[0]?.title ?? collection.id} — overview`,
        kind: 'cog',
        source: { url: overviewUrl },
        ...(layers[0]?.bbox ? { bbox: layers[0].bbox } : {}),
        ...(scenes?.temporal ? { temporal: scenes.temporal } : {}),
        attribution,
        group: collection.id,
      }),
    });
  } else if (!tiers.length) {
    skipped.push({ tier: 'overview', reason: overview?.reason ?? 'the collection publishes no overview COG' });
  }

  // --- tier (c): footprints -------------------------------------------------
  const hasOverview = tiers.some((t) => t.tier === 'overview' || t.tier === 'mosaic');
  // With an overview (or a mosaic) under them, footprints are an index to the
  // source data and belong near the zoom it appears at. With nothing under
  // them they are the low-zoom tier, and start at the top of the world.
  footprintZoom = footprintZoomFor(hasOverview);
  if (pmtiles && scenes) {
    // A raster collection that also publishes vector tiles is publishing its
    // own footprint index: cheap at any scale, and the first rung of the
    // no-overview fallback.
    tiers.push({
      tier: 'footprints',
      source: 'pmtiles',
      minzoom: footprintZoom,
      maxzoom: maxZoom,
      why: 'the collection’s own footprint vector tiles',
      spec: pmtiles,
    });
  } else if (itemsRef) {
    tiers.push({
      tier: 'footprints',
      source: 'mirror',
      minzoom: footprintZoom,
      maxzoom: maxZoom,
      why: 'footprints read from the item mirror for the view',
      items: itemsRef,
      budget: {
        maxRowGroups: options.maxRowGroups ?? DEFAULT_MAX_ROW_GROUPS,
        limit: options.footprintLimit ?? DEFAULT_FOOTPRINT_LIMIT,
      },
    });
  } else {
    skipped.push({ tier: 'footprints', reason: 'the collection publishes neither footprint vector tiles nor an item mirror' });
  }

  // --- tier (d): the items' own COGs ---------------------------------------
  const itemAsset = mosaic.asset ?? scenes?.source?.displayAsset ?? null;
  if (itemsRef && itemAsset) {
    tiers.push({
      tier: 'items',
      source: 'items',
      minzoom: itemZoom,
      maxzoom: maxZoom,
      why: 'the items’ own COGs, for the scenes in view',
      items: itemsRef,
      maxItems: options.maxItems ?? DEFAULT_MAX_ITEMS,
      asset: itemAsset,
    });
  } else {
    skipped.push({
      tier: 'items',
      reason: itemsRef ? 'no item asset key is declared (mosaic:assets, or an item_assets entry with role visual)' : 'the collection publishes no item mirror',
    });
  }

  return plan();

  function plan() {
    return {
      id: collection.id,
      title: layers[0]?.title ?? collection.id,
      collectionUrl,
      mosaic,
      selection,
      tiers,
      zooms: { native, item: itemZoom, footprint: footprintZoom },
      seamless,
      skipped,
      attribution,
    };
  }
}

/** Tier (a)'s resolution, with the host's own resolver preferred over this package's. */
async function resolveServerMosaic(itemsUrl, mosaic, options) {
  const service = options.tilesService;
  if (!service || !itemsUrl) return null;
  const config = typeof service === 'string' ? { baseUrl: service } : service;
  const args = { assetKey: mosaic.asset, preset: config.preset ?? null, fetch: options.fetch, signal: options.signal };
  try {
    if (typeof config.resolve === 'function') {
      const resolved = await config.resolve(itemsUrl, args);
      // A host resolver answers in this package's own shape or not at all:
      // half a record would draw a layer with no tiles.
      return resolved?.fields?.tiles?.length ? resolved : null;
    }
    if (!config.baseUrl) return null;
    return await resolveMosaicTileset(config.baseUrl, itemsUrl, args);
  } catch (cause) {
    // A tiles service that is down is one fewer tier, never a collection that
    // cannot be drawn. Anything that is NOT about the network -- a programming
    // error in a host's own resolver -- is still the host's to see.
    if (cause instanceof CngError || cause?.name === 'AbortError' || cause?.name === 'TypeError') return null;
    throw cause;
  }
}

/** The tiers that should be on the map at `zoom`, bottom first. */
export function tiersAtZoom(plan, zoom) {
  return (plan?.tiers ?? []).filter((t) => zoom >= t.minzoom && zoom <= t.maxzoom);
}

/**
 * What a "now showing" indicator should say at `zoom`: which tier is the
 * TOP one in play, and whether that tier is source data (the items' own
 * pixels, or a mosaic that reaches their native resolution) rather than an
 * overview of it.
 *
 * `options.items` is how many item COGs the host actually has on the map, so
 * the indicator can say "showing source data" only once some is really there
 * -- a zoom threshold alone would promise it one frame early.
 *
 * @param {SeamlessPlan} plan
 * @param {number} zoom
 * @param {{ items?: number, footprints?: number }} [options]
 * @returns {{ tier: string|null, source: boolean, line: string }}
 */
export function showingAt(plan, zoom, options = {}) {
  const active = tiersAtZoom(plan, zoom);
  const drawing = active.filter((t) => t.tier !== 'footprints');
  const top = drawing[drawing.length - 1] ?? active[active.length - 1] ?? null;
  if (!top) {
    const lowest = (plan?.tiers ?? [])[0];
    return { tier: null, source: false, line: lowest ? `Zoom in to ${lowest.minzoom} to see this collection.` : 'This collection has nothing to draw.' };
  }
  const items = options.items ?? 0;
  if (top.tier === 'items') {
    return items > 0
      ? { tier: 'items', source: true, line: `Showing source data: ${items} ${items === 1 ? 'image' : 'images'} at full resolution.` }
      : { tier: 'items', source: false, line: 'Loading the source images for this view…' };
  }
  if (top.tier === 'mosaic') {
    // A server mosaic reaches the items' own native resolution, so at the top
    // of its range it IS the source data -- just rendered elsewhere.
    const source = zoom >= (plan.zooms.native ?? top.maxzoom);
    return { tier: 'mosaic', source, line: source ? 'Showing source data, rendered by the tile service.' : 'Showing the collection mosaic.' };
  }
  const footprints = options.footprints ?? 0;
  return {
    tier: top.tier,
    source: false,
    line: footprints ? `Showing the overview; ${footprints} ${footprints === 1 ? 'image covers' : 'images cover'} this view.` : 'Showing the collection overview.',
  };
}
