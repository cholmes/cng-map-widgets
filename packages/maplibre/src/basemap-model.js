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
//
// `select()` fetches and parses the style document itself, rather than
// handing `setStyle()` a bare URL: that is what turns a 200-status HTML
// error page (a proxy or a misconfigured host in front of
// `tiles.portolan-sdi.org`) into an ordinary failure instead of a
// `style.load` that would never fire -- and it saves MapLibre a second
// download of the same document. By the time `setStyle()` runs, `style` is
// already a parsed object, so the wait for `style.load` afterwards is
// raced only against a backstop timeout, not MapLibre's generic `error`
// event -- see that race, in `select()` below, for why.

import { CngError, LAYER_SPEC } from '@cngeo/spec';

const STYLE_BASE = 'https://tiles.portolan-sdi.org/basemaps/styles';

/**
 * How long `select()` waits for `style.load` after calling `map.setStyle()`
 * before giving up on its own. This is the ONLY other way the wait settles:
 * MapLibre's generic `error` event is deliberately not raced against it
 * (see `select()`'s comment on that race for why), so this is a backstop
 * for a `style.load` that never arrives at all, not a primary signal --
 * which is why it is minutes, not seconds: a slow tile host should not turn
 * into a reported failure while the real load is still in flight.
 */
export const STYLE_LOAD_SAFETY_MS = 60_000;

/**
 * The id every basemap's imagery layer is added under. Fixed, not derived
 * per descriptor, because at most one basemap entry ever exists at once --
 * see the re-select guard in `select()` below. It is also what makes the
 * model's own imagery identifiable: `select()` and `destroy()` remove THIS
 * id, not "whatever holds `role: 'basemap'`", so a basemap a host added
 * itself is left alone.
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
  // 'ready' and 'idle' both carry `state.note` when the current pick is
  // annotated (the satellite's permanent zoom-9 note). 'idle' is included
  // because `initial` sets that note at construction: returning '' for it
  // meant the note of the style already on the map was never shown until
  // the first pick, which is the one moment it has nothing to say.
  if (state.status === 'ready' || state.status === 'idle') return { tone: 'info', line: state.note ?? '' };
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
 *   `setStyle()` or adds imagery on construction. A descriptor that carries `imagery` is therefore
 *   NOT a valid `initial` unless the host added that imagery itself (as `BASEMAP_IMAGERY_ID`, with
 *   `{ role: 'basemap' }`): the model would report it as current over a map with no COG on it.
 *   Adding it here instead is not an option -- `createBasemapModel` is synchronous, and
 *   `manager.add()` is not.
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
  /** Tears down the in-flight `style.load` wait, if there is one: set while that promise is
   *  pending, cleared when it settles. `destroy()` calls it, because `destroyed = true` only
   *  stops the WRITES -- the listener and the safety timer would otherwise stay attached for up
   *  to `STYLE_LOAD_SAFETY_MS` on a model destroyed mid-switch (`timer.unref()` covers Node; a
   *  browser has no equivalent). */
  let abandonStyleWait = null;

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
     * manager.
     *
     * Re-selecting the id already current, and already `'ready'`, is a
     * no-op (see `BASEMAP_IMAGERY_ID`'s comment for why that collision
     * would otherwise be real, not hypothetical). The `status === 'ready'`
     * half of that check matters: if the current pick's imagery failed to
     * add, `current` has already moved to `id` (below) even though the pick
     * as a whole is `'failed'` -- and picking it again must retry, not
     * silently no-op forever.
     * @param {string} id
     * @returns {Promise<any>} the model's state once settled
     */
    async select(id) {
      if (destroyed) return modelState();
      if (id === state.current && state.status === 'ready') return modelState();
      const descriptor = byId(id);
      if (!descriptor) return modelState();

      token += 1;
      const mine = token;
      const stale = () => destroyed || mine !== token;

      state.status = 'loading';
      state.error = null;
      emit();

      let style;
      try {
        const response = await fetch(descriptor.styleUrl, { method: 'GET' });
        if (!response.ok) {
          // A 404 (or any non-OK response) RESOLVES rather than throws, so
          // it is turned into a throw here to join the same `catch` below --
          // which is what leaves the previous basemap in place: nothing
          // past this point runs, in particular `setStyle()` never does.
          throw new CngError(`${descriptor.title} could not be loaded (HTTP ${response.status})`, 'LAYER_LOAD_FAILED', {
            retryable: true,
            context: { status: response.status, url: descriptor.styleUrl },
          });
        }
        // `response.ok` says nothing about the BODY: a proxy or a
        // misconfigured host in front of `tiles.portolan-sdi.org` can
        // answer 200 with an HTML error page. Parsing it here, rather than
        // handing the URL straight to `map.setStyle()` and trusting it,
        // turns that case into the same `LAYER_LOAD_FAILED` (a JSON parse
        // failure) instead of a `style.load` that would never arrive.
        style = await response.json();
      } catch (cause) {
        if (stale()) return modelState();
        state.status = 'failed';
        state.error =
          cause instanceof CngError ? cause : new CngError(`${descriptor.title} could not be loaded: ${cause?.message ?? cause}`, 'LAYER_LOAD_FAILED', { cause, retryable: true });
        emit();
        return modelState();
      }
      if (stale()) return modelState();

      // The outgoing imagery (if any) is removed BEFORE the style swap, not
      // after: `setStyle()` drops every source and layer the manager did not
      // itself just re-add, so an imagery layer left in the stack across the
      // swap would be re-added by `_rebuild()` and then removed again a
      // moment later -- a visible flash of the old quarter's mosaic under
      // the new style, plus a wasted read of it.
      //
      // Only the entry whose id is `BASEMAP_IMAGERY_ID` -- the one THIS
      // model added -- is removed, never "whatever currently holds
      // `role: 'basemap'`". A host is invited to add a basemap of its own
      // with that role (see `LayerManager.add`'s docs), and the broader
      // match silently deleted it on the first pick, with nothing put back.
      const outgoing = manager.list().find((entry) => entry.id === BASEMAP_IMAGERY_ID);
      if (outgoing) manager.remove(outgoing.id);

      // `setStyle()` fires `style.load` once the style is applied. It can
      // ALSO fire MapLibre's generic `error` event for something that has
      // nothing to do with whether THIS style applies -- deck.gl's overlay
      // raises one ("Cannot add layer deck-maplibre-layer-group-before:...
      // before non-existing layer") while re-adding itself during a style
      // swap, and `style.load` still follows moments later. An earlier
      // version of this code raced `style.load` against that `error` event
      // too and treated it as "could not be applied", which is why a COLD
      // pick of the satellite basemap -- the only descriptor with a
      // deck-drawn layer -- reported `failed` about 8 times out of 11 even
      // though the style was genuinely on the map by the time `select()`
      // reported it. Listening for `error` here is not needed to avoid a
      // hang: `style` above is already a fetched, parsed JSON object, so
      // the failure modes that listener was once added to catch -- a fetch
      // error, a non-OK response, an HTML body that will not parse as JSON
      // -- are all already caught above, before `setStyle()` is ever
      // called, and none of them can surface as a MapLibre `error` event.
      // What is left is the timeout below: a pure backstop for a
      // `style.load` that never arrives for some other reason. If that ever
      // happens, this still resolves `false` rather than hanging forever --
      // just after `STYLE_LOAD_SAFETY_MS`, not immediately.
      const loaded = await new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          map.off('style.load', onLoad);
          abandonStyleWait = null;
          resolve(ok);
        };
        const onLoad = () => finish(true);
        const timer = setTimeout(() => finish(false), STYLE_LOAD_SAFETY_MS);
        if (typeof timer.unref === 'function') timer.unref();
        abandonStyleWait = () => finish(false);
        map.on('style.load', onLoad);
        map.setStyle(style);
      });
      if (stale()) return modelState();
      if (!loaded) {
        // `current` moves to `id` here for the SAME reason the imagery-add
        // `catch` below moves it (read that comment for the whole of it):
        // by the time this branch is reached the old basemap is definitively
        // gone -- its imagery was removed a few lines above and `setStyle()`
        // has already been handed this descriptor's style document. Leaving
        // `current` pointed at the old one would make the next pick of
        // either one wrong, and would have the button and the checked row
        // name a basemap that is no longer on the map. Only the WAIT failed;
        // the swap itself was committed. `note` follows `current` for the
        // same reason.
        state.current = id;
        state.note = descriptor.imagery?.note ?? null;
        state.status = 'failed';
        state.error = new CngError(`${descriptor.title} could not be applied.`, 'LAYER_LOAD_FAILED', { retryable: true, context: { url: descriptor.styleUrl } });
        emit();
        return modelState();
      }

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
          // layer missing, is what makes that visible instead. `current`
          // still moves to `id`, because the style really is what is on the
          // map now: leaving it pointed at the OLD basemap would make the
          // next pick of either one wrong -- re-picking the old one would
          // no-op (nothing to do, it says, when the map shows something
          // else entirely), and re-picking THIS one again would never get
          // past the `status === 'ready'` guard either way since the status
          // here is `'failed'`. The style-load timeout above advances
          // `current` for exactly this reason too: both are "the old basemap
          // is gone, only the thing after the swap failed".
          state.current = id;
          state.status = 'failed';
          state.error = cause instanceof CngError ? cause : new CngError(String(cause?.message ?? cause), 'LAYER_LOAD_FAILED', { cause, retryable: false });
          state.note = `${descriptor.title}'s imagery could not be drawn on this browser: ${state.error.message}`;
          emit();
          return modelState();
        }
      }
      // The last stale check, and the one that is easiest to leave out:
      // `manager.add()` of the satellite's COG is by far the longest await in
      // this function -- on a page whose only deck-drawn layer IS the
      // satellite basemap, it loads the deck.gl bundle too, so a cold pick
      // can sit here for seconds. A newer pick that lands meanwhile has
      // already removed this add's layer (an entry is spliced into the stack
      // synchronously, before `_add()`'s first await, so the newer
      // `select()`'s `list().find(role === 'basemap')` always sees it) and
      // has already put its own style on the map. Falling through to the
      // writes below would then report THIS descriptor as current and ready
      // over the other one's style, with no imagery anywhere -- and, worse,
      // the `id === state.current && status === 'ready'` guard at the top
      // would make re-picking it a permanent no-op.
      if (stale()) return modelState();

      state.current = id;
      state.status = 'ready';
      state.error = null;
      state.note = descriptor.imagery?.note ?? null;
      emit();
      return modelState();
    },

    /**
     * Stop the model: drop its listeners, abandon any `style.load` wait, and
     * take the imagery layer the model owns (`BASEMAP_IMAGERY_ID`) off the
     * host's `LayerManager`. That last part is not housekeeping: the adapter
     * keeps a `role: 'basemap'` entry out of the layer panel's rows, so a
     * satellite layer left behind by a destroyed model is on the map, in no
     * panel row, and with no model left to remove it -- in an SPA that
     * unmounts the chooser but keeps the map, it goes on reading tiles on
     * every pan. The style itself is left where it is: the host's map, the
     * host's business.
     */
    destroy() {
      destroyed = true;
      listeners.clear();
      // The manager may already be destroyed (a host tearing the map down
      // in either order), and `remove()` on a destroyed one is a no-op --
      // but `list()` still has to be reachable, hence the guard.
      try {
        if (manager.list().some((entry) => entry.id === BASEMAP_IMAGERY_ID)) manager.remove(BASEMAP_IMAGERY_ID);
      } catch {
        /* a manager already gone takes its layers with it */
      }
      // Drops the `style.load` listener and the safety timer a switch in
      // flight still holds. The wait resolves `false`, which the `stale()`
      // check right after it swallows -- nothing is written either way.
      abandonStyleWait?.();
    },
  };
}
