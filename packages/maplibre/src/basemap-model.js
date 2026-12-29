// @cngeo/maplibre -- the headless half of `BasemapControl`.
//
// Holds the style list, the current pick, the satellite pairing (a style
// plus a COG drawn as its own LayerSpec) and the attribution -- so a
// `select()` can be tested in Node, with no DOM. Same split as
// `iceberg-model.js`/`catalog-search-model.js`: the model is where the
// decisions are, and the control is a rendering of `model.state`.
//
// `map.setStyle()` is fire-and-forget and drops every source and layer the
// manager did not just re-add (`LayerManager._rebuild()` puts the data
// layers back; a deck-backed one re-reads its network -- see the design
// doc's "What a switch costs"). The satellite imagery is drawn by the host's
// OWN `LayerManager`, as an ordinary `cog` LayerSpec added with
// `{ role: 'basemap' }`, so it is removed and re-added around the style
// swap exactly like any other layer would be.

import { CngError, LAYER_SPEC } from '@cngeo/spec';

const STYLE_BASE = 'https://tiles.portolan-sdi.org/basemaps/styles';

/**
 * The id every basemap's imagery layer is added under. Fixed, not derived
 * per descriptor, because at most one basemap entry ever exists at once --
 * see the re-select guard in `select()` below. It exists BECAUSE this id
 * never changes: `LayerManager.add()`'s duplicate-id guard runs before its
 * own "a second `role: 'basemap'` add replaces the first" logic, so adding
 * this id a second time while it is already in the stack throws
 * `LAYER_INVALID` (duplicate) rather than replacing anything.
 */
export const BASEMAP_IMAGERY_ID = 'cng-basemap-imagery';

/**
 * Five Portolan styles, served keyless from `tiles.portolan-sdi.org`.
 * `satellite` pairs `portolan-hybrid` -- an overlay that ships no imagery of
 * its own -- with the Sentinel-2 quarterly cloudless mosaic, read as a COG.
 * The quarter is pinned, not discovered: discovery would mean fetching the
 * mosaic collection's own JSON on every page load, for what the README
 * explains how to bump by hand instead.
 * @type {ReadonlyArray<{id: string, title: string, styleUrl: string, imagery?: {url: string, attribution: object[], sharpToZoom: number, note: string}}>}
 */
export const PORTOLAN_BASEMAPS = Object.freeze([
  { id: 'portolan-positron', title: 'Positron', styleUrl: `${STYLE_BASE}/portolan-positron.json` },
  { id: 'portolan-paper', title: 'Paper', styleUrl: `${STYLE_BASE}/portolan-paper.json` },
  { id: 'portolan-bright', title: 'Bright', styleUrl: `${STYLE_BASE}/portolan-bright.json` },
  { id: 'portolan-dark', title: 'Dark', styleUrl: `${STYLE_BASE}/portolan-dark.json` },
  {
    id: 'satellite',
    title: 'Satellite',
    styleUrl: `${STYLE_BASE}/portolan-hybrid.json`,
    imagery: {
      url: 'https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/mosaics/quarter=2025.Q4/overview.tif',
      attribution: [{ text: 'Copernicus Sentinel data 2017-2025', url: 'https://source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/' }],
      sharpToZoom: 9,
      note: 'Overview mosaic, sharp to about zoom 9.',
    },
  },
]);

/** The `cng-layer/1.0` LayerSpec for one descriptor's imagery. Only called when `descriptor.imagery` exists. */
function imagerySpecFor(descriptor) {
  return {
    spec: LAYER_SPEC,
    id: BASEMAP_IMAGERY_ID,
    title: descriptor.title,
    kind: 'cog',
    source: { url: descriptor.imagery.url },
    attribution: descriptor.imagery.attribution,
  };
}

/**
 * One line a panel can show for what the model is doing -- the
 * `icebergStatusOf`/`catalogStatusOf` pattern, except these two also carry
 * a `tone` so a panel can style a failure differently from the rest.
 * @param {any} state
 * @returns {{ tone: 'info'|'error', line: string }}
 */
export function basemapStatusOf(state) {
  if (state.status === 'failed') return { tone: 'error', line: state.error?.message ?? 'That basemap could not be loaded.' };
  if (state.status === 'loading') return { tone: 'info', line: 'Loading the basemap…' };
  // 'ready' carries `state.note` when the current pick is annotated (the
  // satellite's permanent zoom-9 note); 'idle' and a bare 'ready' have none.
  if (state.status === 'ready') return { tone: 'info', line: state.note ?? '' };
  return { tone: 'info', line: '' };
}

/**
 * The chooser's state machine: which style is on the map, the satellite
 * imagery paired with it, and what a switch is doing.
 *
 * @param {Object} options
 * @param {any} options.map A MapLibre map. `setStyle()` and one `style.load` drive a switch.
 * @param {any} options.manager The host's `LayerManager` -- the satellite imagery is added to it,
 *   with `{ role: 'basemap' }`, exactly as any other layer would be.
 * @param {ReadonlyArray<object>} [options.basemaps] Default: `PORTOLAN_BASEMAPS`. A host may pass
 *   any subset, or its own descriptors in the same shape.
 * @param {string|null} [options.initial] The style already on the map when the model is built.
 *   Recorded, never applied: the host is assumed to have set it itself, so the model never calls
 *   `setStyle()` or adds imagery on construction.
 * @param {{ setBasemapStyleUrl?: (url: string) => void }} [options.layerControl] Kept in step with
 *   the picked style, once it loads, so its vendored panel collapses the right basemap layers into
 *   one row (recipe/design doc §4).
 */
export function createBasemapModel(options = {}) {
  const { map, manager, basemaps = PORTOLAN_BASEMAPS, layerControl } = options;
  if (!map) throw new CngError('createBasemapModel needs a map', 'LAYER_INVALID', { retryable: false, context: { field: 'map' } });
  if (!manager) throw new CngError('createBasemapModel needs a LayerManager', 'LAYER_INVALID', { retryable: false, context: { field: 'manager' } });

  const listeners = new Set();
  let destroyed = false;
  /** Bumped on every `select()` that actually runs; a resolution that is no longer the latest
   *  drops instead of writing to `state` -- the same pattern `createIcebergModel.resolve()` uses
   *  with its `AbortController`, except there is no fetch here to abort, only stale writes to stop. */
  let token = 0;

  const byId = (id) => basemaps.find((b) => b.id === id);
  const initial = options.initial ?? null;

  const state = {
    current: initial,
    basemaps,
    /** 'idle' | 'loading' | 'ready' | 'failed' */
    status: 'idle',
    note: byId(initial)?.imagery?.note ?? null,
    /** @type {CngError|null} */
    error: null,
  };

  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener(modelState());
      } catch {
        /* a listener that throws must not break the model */
      }
    }
  };

  const modelState = () => ({ ...state, basemaps: [...state.basemaps] });

  return {
    get state() {
      return modelState();
    },
    /** @param {(state: any) => void} listener @returns {() => void} unsubscribe */
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * Switch basemaps. Safe to call again before the last one finishes --
     * the superseded one never writes to `state` or touches the map or the
     * manager. Re-selecting the id already current is a no-op (see
     * `BASEMAP_IMAGERY_ID`'s comment for why that collision would otherwise
     * be real, not hypothetical).
     * @param {string} id
     * @returns {Promise<any>} the model's state once settled
     */
    async select(id) {
      if (destroyed || id === state.current) return modelState();
      const descriptor = byId(id);
      if (!descriptor) return modelState();

      token += 1;
      const mine = token;
      const stale = () => destroyed || mine !== token;

      state.status = 'loading';
      state.error = null;
      emit();

      let response;
      try {
        response = await fetch(descriptor.styleUrl, { method: 'GET' });
      } catch (cause) {
        if (stale()) return modelState();
        state.status = 'failed';
        state.error =
          cause instanceof CngError ? cause : new CngError(`${descriptor.title} could not be loaded: ${cause?.message ?? cause}`, 'LAYER_LOAD_FAILED', { cause, retryable: true });
        emit();
        return modelState();
      }
      // A 404 (or any non-OK response) RESOLVES rather than throws -- so this
      // is checked separately, before `setStyle()` is ever reached. That is
      // what leaves the previous basemap on the map: nothing downstream of
      // this check runs.
      if (!response.ok) {
        if (stale()) return modelState();
        state.status = 'failed';
        state.error = new CngError(`${descriptor.title} could not be loaded (HTTP ${response.status})`, 'LAYER_LOAD_FAILED', {
          retryable: true,
          context: { status: response.status, url: descriptor.styleUrl },
        });
        emit();
        return modelState();
      }
      if (stale()) return modelState();

      // The outgoing imagery (if any) is removed BEFORE the style swap, not
      // after: `setStyle()` drops every source and layer the manager did not
      // itself just re-add, and the new descriptor's imagery -- when it has
      // any -- carries the SAME fixed id, which `add()` would otherwise
      // refuse as a duplicate the moment this model tried to add it back.
      const outgoing = manager.list().find((entry) => entry.role === 'basemap');
      if (outgoing) manager.remove(outgoing.id);

      await new Promise((resolve) => {
        map.once('style.load', resolve);
        map.setStyle(descriptor.styleUrl);
      });
      if (stale()) return modelState();

      // The panel's row-collapsing needs the style url the moment it is on
      // the map, independent of whether the satellite's imagery goes on to
      // load -- it is about the STYLE's own layers, not the COG beside it.
      layerControl?.setBasemapStyleUrl?.(descriptor.styleUrl);

      if (descriptor.imagery) {
        try {
          // Added AFTER the style load resolves, never before: `setStyle()`
          // would otherwise drop it along with everything else.
          await manager.add(imagerySpecFor(descriptor), { role: 'basemap' });
        } catch (cause) {
          if (stale()) return modelState();
          // The style itself DID load -- the map is not blank -- but with no
          // imagery under it, satellite would silently become a blank hybrid
          // overlay. Reporting `failed` here, rather than `ready` with a
          // layer missing, is what makes that visible instead.
          state.status = 'failed';
          state.error = cause instanceof CngError ? cause : new CngError(String(cause?.message ?? cause), 'LAYER_LOAD_FAILED', { cause, retryable: false });
          state.note = `${descriptor.title}'s imagery could not be drawn on this browser: ${state.error.message}`;
          emit();
          return modelState();
        }
      }

      state.current = id;
      state.status = 'ready';
      state.error = null;
      state.note = descriptor.imagery?.note ?? null;
      emit();
      return modelState();
    },

    destroy() {
      destroyed = true;
      listeners.clear();
    },
  };
}
