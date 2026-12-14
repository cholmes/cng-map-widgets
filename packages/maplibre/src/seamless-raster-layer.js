// @cngeo/maplibre -- the seamless raster layer: a collection's tier ladder,
// wired to a real map's zoom.
//
// `@cngeo/stac`'s `seamlessTiers` decides the ladder; this puts it on a map
// and keeps it there as the view moves. It owns four things and nothing else:
//
//   1. WHICH TIERS ARE IN PLAY at the current zoom, and therefore which
//      LayerSpecs are in the `LayerManager` -- added and removed as the
//      reader zooms, in the manager's own stack so the layer panel, the
//      ordering rule and the attribution box all work unchanged.
//   2. ONE READ OF THE ITEM MIRROR serving both the footprint tier and the
//      item tier. They want the same rows (which items cover this view, in
//      the selection's order); reading twice would be two answers to one
//      question, and on a mirror with a single row group it would also be
//      twice the bytes.
//   3. THE BUDGET. The read is refused BEFORE a row is read when its plan
//      selects more row groups than the tier allows -- the plan is the only
//      thing that says a read's size in advance, and `onPlan` arrives before
//      any row, so a cancel there costs the footer and nothing else.
//   4. THE "NOW SHOWING" STATE, including whether what is on the map is
//      source data rather than an overview of it, and a link per scene. That
//      is the FTW ask, and the host renders it; this does not draw a pixel of
//      UI.
//
// WHAT IT DOES NOT OWN. The selection (that is the shared store, D4), the
// search (injected, as `imagery-search-model.js`'s is -- this package does
// not import `@cngeo/stac`), and which collection is drawn: a slice switch on
// a SERIES of slice collections changes the collection itself, which only the
// host can fetch, so this emits `slice` and waits for a new plan.

import { footprintsGeoJson, areaFromBounds } from './imagery-search-model.js';

const DEFAULT_MAX_ITEMS = 16;
const DEFAULT_MAX_ROW_GROUPS = 64;
const DEFAULT_FOOTPRINT_LIMIT = 2000;

/** The layer ids this layer owns, derived from the plan so two collections can be on one map. */
const idsFor = (plan) => ({
  footprints: `cng-seamless:${plan.id}:footprints`,
  item: (sceneId) => `cng-seamless:${plan.id}:item:${sceneId}`,
});

/**
 * @typedef {Object} SeamlessState
 * @property {number} zoom
 * @property {string[]} tiers        The tiers in play, lowest first.
 * @property {{ tier: string|null, source: boolean, line: string }} showing
 * @property {'idle'|'reading'|'ready'|'over-budget'|'error'} status
 * @property {object[]} scenes       The scenes covering the view, in the selection's order.
 * @property {object[]} items        What is drawn from the items: `{ id, title, href, layerId }`.
 * @property {number} footprints
 * @property {object|null} plan      The read's own plan, for a "what did this cost" line.
 * @property {any} error
 * @property {string|null} refused   Why the read was refused, when it was.
 */

/**
 * Put a ladder on a map.
 *
 * @param {Object} options
 * @param {any} options.map        A MapLibre map.
 * @param {import('./layer-manager.js').LayerManager} options.manager
 * @param {object} options.plan    A `seamlessTiers()` plan.
 * @param {object} options.store   A `createSelectionStore()`; the selection every tier reads.
 * @param {object} [options.search]  An `ImagerySearch` over the collection's item mirror, configured
 *   with `footprints: 'bbox'`. Required for the mirror-footprint and item tiers; without one those
 *   tiers report themselves unavailable rather than failing.
 * @param {number} [options.maxItems]
 * @param {number} [options.maxRowGroups]
 * @param {number} [options.footprintLimit]
 * @param {string} [options.footprintColor]
 * @returns {object}
 */
export function createSeamlessRasterLayer(options) {
  const { map, manager, store } = options;
  if (!map || !manager || !options.plan || !store) {
    throw new TypeError('createSeamlessRasterLayer needs { map, manager, plan, store }');
  }
  let plan = options.plan;
  let ids = idsFor(plan);
  const search = options.search ?? null;
  const maxItems = options.maxItems ?? plan.tiers.find((t) => t.tier === 'items')?.maxItems ?? DEFAULT_MAX_ITEMS;
  const budget = plan.tiers.find((t) => t.tier === 'footprints')?.budget ?? {};
  const maxRowGroups = options.maxRowGroups ?? budget.maxRowGroups ?? DEFAULT_MAX_ROW_GROUPS;
  const footprintLimit = options.footprintLimit ?? budget.limit ?? DEFAULT_FOOTPRINT_LIMIT;
  const color = options.footprintColor ?? '#e8590c';

  /** @type {Set<(state: SeamlessState, what: string) => void>} */
  const listeners = new Set();
  /** Layer ids this object put in the manager, so it never removes one a reader added. */
  const owned = new Set();
  let generation = 0;
  let destroyed = false;
  let started = false;
  /** The key of the last read actually performed, so a pan inside one tier does not re-read. */
  let lastReadKey = null;

  /** @type {SeamlessState} */
  const state = {
    zoom: typeof map.getZoom === 'function' ? map.getZoom() : 0,
    tiers: [],
    showing: { tier: null, source: false, line: '' },
    status: 'idle',
    scenes: [],
    items: [],
    footprints: 0,
    plan: null,
    error: undefined,
    refused: null,
  };

  const emit = (what) => {
    if (destroyed) return;
    for (const fn of [...listeners]) fn(state, what);
  };

  const activeTiers = () => plan.tiers.filter((t) => state.zoom >= t.minzoom && state.zoom <= t.maxzoom);

  /**
   * What a "now showing" indicator says. The rule is `@cngeo/stac`'s
   * `showingAt` -- it is a property of the ladder, not of the map -- with the
   * two counts only a live map knows.
   */
  const describeShowing = () => {
    const active = activeTiers();
    const drawing = active.filter((t) => t.tier !== 'footprints');
    const top = drawing[drawing.length - 1] ?? active[active.length - 1] ?? null;
    if (!top) {
      const lowest = plan.tiers[0];
      return { tier: null, source: false, line: lowest ? `Zoom in to ${lowest.minzoom} to see this collection.` : 'This collection has nothing to draw.' };
    }
    if (top.tier === 'items') {
      const n = state.items.length;
      return n > 0
        ? { tier: 'items', source: true, line: `Showing source data: ${n} ${n === 1 ? 'image' : 'images'} at full resolution.` }
        : { tier: 'items', source: false, line: state.status === 'reading' ? 'Finding the source images for this view…' : 'No source image covers this view.' };
    }
    if (top.tier === 'mosaic') {
      const source = state.zoom >= (plan.zooms.native ?? top.maxzoom);
      return { tier: 'mosaic', source, line: source ? 'Showing source data, rendered by the tile service.' : 'Showing the collection mosaic.' };
    }
    const n = state.footprints;
    return {
      tier: top.tier,
      source: false,
      line: n ? `Showing the overview; ${n} ${n === 1 ? 'image covers' : 'images cover'} this view.` : 'Showing the collection overview.',
    };
  };

  /** Add a spec this object owns, tolerating one that is already there. */
  async function own(spec) {
    if (owned.has(spec.id) && manager.get?.(spec.id)) return;
    owned.add(spec.id);
    try {
      await manager.add(spec);
    } catch (error) {
      if (error?.code === 'LAYER_INVALID' && error?.context?.reason === 'duplicate') return;
      owned.delete(spec.id);
      throw error;
    }
  }

  function disown(id) {
    if (!owned.has(id)) return;
    owned.delete(id);
    manager.remove(id);
  }

  /** The footprint layer, as a geojson LayerSpec. */
  const footprintSpec = (scenes) => ({
    spec: 'cng-layer/1.0',
    id: ids.footprints,
    title: `${plan.title} — footprints`,
    kind: 'geojson',
    source: { data: footprintsGeoJson(scenes, store.state.hovered) },
    style: { color },
    attribution: plan.attribution ?? [],
    group: plan.id,
  });

  /**
   * Make the map agree with the ladder at the current zoom. The one place
   * layers are added and removed.
   */
  async function sync(reason) {
    if (destroyed) return;
    const mine = ++generation;
    const current = () => mine === generation && !destroyed;
    const active = activeTiers();
    state.tiers = active.map((t) => t.tier);

    // Tiers that bring their own LayerSpec (a server mosaic, an overview COG,
    // footprint PMTiles) are a straight add/remove against the zoom range.
    for (const tier of plan.tiers) {
      if (!tier.spec) continue;
      if (active.includes(tier)) await own(tier.spec);
      else disown(tier.spec.id);
    }

    const wantsScenes = active.some((t) => (t.tier === 'footprints' && t.source === 'mirror') || t.tier === 'items');
    if (!wantsScenes) {
      disown(ids.footprints);
      for (const item of state.items) disown(item.layerId);
      Object.assign(state, { scenes: [], items: [], footprints: 0, status: 'idle', refused: null, plan: null });
      state.showing = describeShowing();
      emit(reason);
      return;
    }
    if (!search) {
      state.status = 'error';
      state.error = new TypeError('This ladder has a mirror tier but no search was given.');
      state.showing = describeShowing();
      emit(reason);
      return;
    }

    // ONE read for both tiers. Keyed so that panning within a view that has
    // already been answered does not read again: the key is the selection, the
    // rounded viewport, and whether the items tier is in play (which changes
    // nothing about the read, but does change what is drawn from it).
    const area = areaFromBounds(map.getBounds?.()?.toArray?.()?.flat?.());
    const key = JSON.stringify({ selection: store.key(), box: roundBox(area), zoom: Math.floor(state.zoom) });

    // A read's results belong to the VIEW it was asked for, not to the sync
    // that asked. `generation` cannot guard it: MapLibre fires `moveend` more
    // than once for one movement, and a second sync for the same view would
    // otherwise orphan the read in flight and then skip re-reading it,
    // because the key says the view is already answered. (That is exactly
    // what it did, and the view stayed empty.) So the read is guarded by its
    // own key: it stays valid while the view it belongs to is still the one
    // on screen, and the second sync hands the drawing to it.
    const alive = () => !destroyed && lastReadKey === key;
    if (key === lastReadKey && state.status === 'reading') {
      state.showing = describeShowing();
      emit(reason);
      return;
    }
    if (key !== lastReadKey) {
      lastReadKey = key;
      state.status = 'reading';
      state.refused = null;
      state.error = undefined;
      state.showing = describeShowing();
      emit(reason);
      let refused = false;
      try {
        const result = await search.search({
          area,
          ...(store.state.time ? { time: { ...store.state.time, closed: '[)' } } : {}),
          where: store.where(),
          ...(plan.selection.sort ? { sort: plan.selection.sort } : {}),
          limit: footprintLimit,
          footprints: 'bbox',
          onPlan: (readPlan) => {
            if (!alive()) return;
            state.plan = readPlan;
            // The budget, enforced where it can still save something: before
            // a row is read. A refused read costs the footer it was planned
            // from and nothing more.
            if (readPlan.rowGroups.selected > maxRowGroups) {
              refused = true;
              state.refused = `this view selects ${readPlan.rowGroups.selected} row groups of the item mirror, over the ${maxRowGroups} this tier allows — zoom in`;
              search.cancel?.();
            }
            emit('plan');
          },
        });
        if (!alive()) return;
        if (refused) {
          state.status = 'over-budget';
          state.scenes = [];
        } else if (!result?.superseded) {
          state.scenes = result.scenes;
          state.status = 'ready';
        }
      } catch (error) {
        if (!alive()) return;
        // A cancelled read is this object's own doing (a refusal, or a newer
        // sync): it is not a failure to report.
        if (refused || error?.code === 'CANCELLED') state.status = refused ? 'over-budget' : 'idle';
        else Object.assign(state, { status: 'error', error });
      }
      if (!alive()) return;
    }

    // Footprints: every scene the read found, for the tier that asked.
    if (active.some((t) => t.tier === 'footprints' && t.source === 'mirror') && state.scenes.length) {
      state.footprints = state.scenes.length;
      disown(ids.footprints);
      await own(footprintSpec(state.scenes));
    } else {
      state.footprints = active.some((t) => t.tier === 'footprints') ? state.scenes.length : 0;
      disown(ids.footprints);
    }

    // Items: the source data itself.
    const itemTier = active.find((t) => t.tier === 'items');
    const wanted = itemTier ? pickItems(state.scenes) : [];
    const keep = new Set(wanted.map((s) => ids.item(s.id)));
    for (const item of state.items) if (!keep.has(item.layerId)) disown(item.layerId);
    /** @type {object[]} */
    const drawn = [];
    for (const scene of wanted) {
      const layerId = ids.item(scene.id);
      try {
        const spec = await search.layerSpecFor(scene, itemTier.asset ? { asset: itemTier.asset } : {});
        // The key, not the generation: a sync for this same view may have run
        // (and bumped the generation) while this scene's asset was being
        // resolved, and it handed the drawing back to this one.
        if (!alive()) return;
        await own({ ...spec, id: layerId, group: plan.id });
        drawn.push({
          id: scene.id,
          title: spec.title,
          // The per-scene link the indicator shows: the item's own STAC
          // document where the row carries one, else the asset being drawn.
          href: scene.self ?? spec.source.url,
          layerId,
        });
      } catch (error) {
        if (!alive()) return;
        // One scene whose asset cannot be resolved must not take down the
        // tier: the others are still source data.
        state.error = error;
      }
    }
    state.items = drawn;
    state.showing = describeShowing();
    if (state.status === 'reading') state.status = 'ready';
    emit(reason);
  }

  /**
   * Which scenes the item tier draws.
   *
   * `mosaic:overlap: false` says the items of a slice TILE their area, so
   * every one in view is wanted and the cap is the only limit. `true` says
   * selection is the whole problem, so one scene is drawn: the reader's pick,
   * else the first in the selection's own order -- which is what
   * `mosaic:default.sortby` is for, and the search has already applied it.
   */
  function pickItems(scenes) {
    if (!scenes.length) return [];
    if (plan.mosaic.overlap) {
      const picked = store.state.scene ? scenes.find((s) => s.id === store.state.scene) : null;
      return [picked ?? scenes[0]];
    }
    return scenes.slice(0, maxItems);
  }

  const onMove = () => {
    const zoom = map.getZoom();
    const crossed = plan.tiers.some((t) => (state.zoom >= t.minzoom && state.zoom <= t.maxzoom) !== (zoom >= t.minzoom && zoom <= t.maxzoom));
    state.zoom = zoom;
    // A pan inside one tier still re-syncs: the viewport read is keyed, so an
    // unchanged view costs nothing, and a changed one is exactly what the
    // footprint and item tiers are for.
    void sync(crossed ? 'tiers' : 'view');
  };

  const offStore = store.on('change', (_, what) => {
    if (what === 'hovered') {
      // The hovered footprint is a property of the drawn GeoJSON, so it is
      // redrawn; nothing is read again.
      if (owned.has(ids.footprints) && state.scenes.length) {
        disown(ids.footprints);
        void own(footprintSpec(state.scenes));
      }
      emit('hovered');
      return;
    }
    if (what === 'scene') {
      void sync('scene');
      return;
    }
    // A new selection (conditions, slice, time, area) invalidates the read.
    lastReadKey = null;
    void sync(what);
  });

  const api = {
    state,
    get plan() {
      return plan;
    },

    /** Subscribe to `change`; the handler gets `(state, what)`. Returns the unsubscribe. */
    on(event, handler) {
      if (event !== 'change') throw new TypeError(`A seamless raster layer has no "${event}" event.`);
      listeners.add(handler);
      return () => listeners.delete(handler);
    },

    /** Put the ladder on the map and start following the view. Idempotent. */
    async start() {
      if (started || destroyed) return;
      started = true;
      map.on('moveend', onMove);
      state.zoom = map.getZoom();
      await sync('start');
    },

    /** Re-sync now (after `map.setStyle()`, or a host change this cannot see). */
    refresh() {
      lastReadKey = null;
      return sync('refresh');
    },

    /**
     * Draw another ladder -- a new slice of a SERIES of slice collections,
     * which is a different collection document and so a different plan. Every
     * layer this object owns is taken off first.
     */
    async setPlan(next) {
      for (const id of [...owned]) disown(id);
      plan = next;
      ids = idsFor(plan);
      lastReadKey = null;
      Object.assign(state, { scenes: [], items: [], footprints: 0, status: 'idle', plan: null, refused: null, error: undefined });
      if (started) await sync('plan');
    },

    /** The slice switcher's model: what to offer, and what is chosen. */
    slices() {
      const { mosaic, selection } = plan;
      return {
        property: mosaic.sliceProperty,
        type: mosaic.sliceType,
        series: mosaic.series,
        values: store.state.slices.length ? store.state.slices : mosaic.slices,
        selected: store.state.slice ?? selection.slice,
        // Where no property partitions this collection, the slice IS the
        // collection: switching means fetching another document, which is the
        // host's job, not a predicate this layer can change. `mosaic:series`
        // is the field that SAYS so, but a collection that declares neither
        // -- FTW's raster years today -- is in the same position, and a host
        // that knows the slices should be told to fetch rather than told
        // nothing.
        needsNewCollection: !mosaic.sliceProperty,
      };
    },

    /** Choose a slice. Goes through the store, so every view of it follows. */
    setSlice(slice) {
      store.setSlice(slice);
    },

    /** Pick a scene (`overlap: true` collections). */
    selectScene(id) {
      store.select(id);
    },

    /** Take every layer this object owns off the map and stop following the view. */
    destroy() {
      if (destroyed) return;
      destroyed = true;
      generation += 1;
      map.off('moveend', onMove);
      offStore();
      for (const id of [...owned]) disown(id);
      listeners.clear();
    },

    get destroyed() {
      return destroyed;
    },
  };
  return api;
}

/** A viewport box rounded to five decimal places, so a sub-metre pan is the same view. */
function roundBox(area) {
  const box = area?.bbox;
  return Array.isArray(box) ? box.map((n) => Number(n.toFixed(5))) : null;
}
