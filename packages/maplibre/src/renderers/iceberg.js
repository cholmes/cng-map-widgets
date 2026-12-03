// @cngeo/maplibre -- renderer for `iceberg` layers: an Apache Iceberg table,
// read in the browser by `@cngeo/stac` (over icebird) and drawn as a MapLibre
// GeoJSON source with the default fill/line/circle style.
//
// It is a GeoJSON renderer with a reader in front of it, and three things
// that the plain `geojson` renderer has no need for:
//
//   1. A SESSION. An Iceberg table has a history, and a user wants to move
//      through it, so the renderer exposes a handle (`manager.handle(id)`,
//      the same seam the timeline uses) with the snapshot list, the current
//      snapshot, `setSnapshot()`, and `refresh()`. Changing the snapshot
//      re-reads and swaps the source's data: the map IS the time machine.
//   2. THE VIEW. A table can hold 58 million rows (the testbed's FIRMS
//      table), so what is read is bounded by `maxFeatures` and, when
//      `source.followView` is not false, narrowed to the map's own bounds --
//      which lets whole data files be skipped from their manifest bounds
//      before anything is opened. A `moveend` re-read is debounced and the
//      one in flight is aborted, because panning fires a lot of them.
//   3. HONESTY. When what is drawn is a sample rather than the table, the
//      layer carries a `note` saying so ("the first 5,000 of 519,723 rows"),
//      which the layer panel and the Iceberg control both show. A feature
//      count that is really a limit is the one bug this widget could ship
//      that nobody would notice.

import { CngError } from '@cngeo/spec';
import { defaultGeojsonLayers } from './style-plan.js';
import { addPlan, removePlan, setPlanOpacity, setPlanVisible } from './style-layers.js';
import { creditSources } from '../layer-attribution.js';
import { loadIcebergReader } from '../iceberg-loader.js';
import { utmDefinition, KNOWN_UTM_CODES } from '../projections.js';

/** Features one read draws when the spec names no `maxFeatures`. */
export const DEFAULT_MAX_FEATURES = 5000;

/** How long panning must stop before the view is re-read. */
export const VIEW_DEBOUNCE_MS = 400;

const EMPTY = { type: 'FeatureCollection', features: [] };

/**
 * Tables the page already has open, by the `source.ref` a local spec names.
 * The one way a layer can be drawn from `File` objects rather than a URL: a
 * dropped table folder is read with no upload, so there is nothing to put in
 * a spec, and a spec must stay plain data.
 * @type {Map<string, any>}
 */
const PROVIDED = new Map();

/**
 * Hand an already-open `IcebergTable` to the renderer under `ref`, for a
 * spec of the form `{ local: true, ref }`. `IcebergControl` does this for a
 * dropped table; call it yourself to draw a table you opened.
 * @param {string} ref
 * @param {any} table An `IcebergTable` from `@cngeo/stac`.
 * @returns {() => void} Forget it again (after `manager.remove()`).
 */
export function provideIcebergTable(ref, table) {
  PROVIDED.set(ref, table);
  return () => PROVIDED.delete(ref);
}

/** What `provideIcebergTable` holds, for a test or a panel. */
export function providedIcebergTable(ref) {
  return PROVIDED.get(ref) ?? null;
}

/**
 * The proj4 definitions this package already generates, by code, so a table
 * in a UTM zone draws without `@cngeo/stac` asking a third party (epsg.io)
 * for a definition on the path to the first feature. 221 codes, from a table
 * of eight rows -- see projections.js.
 */
function crsDefinitions() {
  /** @type {Record<string, string>} */
  const out = {};
  for (const code of KNOWN_UTM_CODES) {
    const def = utmDefinition(code);
    if (def) out[`EPSG:${code}`] = def;
  }
  return out;
}

/** `[w, s, e, n]` of what the map shows, clamped to the world. */
export function viewBbox(map) {
  const bounds = map.getBounds?.();
  if (!bounds) return null;
  const w = bounds.getWest();
  const e = bounds.getEast();
  const s = bounds.getSouth();
  const n = bounds.getNorth();
  if (![w, s, e, n].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  // A world-wrapping view (zoomed out past one world, or across the
  // antimeridian) is no narrowing at all, and a box with w > e would prune
  // every file. Read everywhere instead and let the limit bound it.
  if (e - w >= 360 || w > e) return [-180, Math.max(-90, s), 180, Math.min(90, n)];
  return [Math.max(-180, w), Math.max(-90, s), Math.min(180, e), Math.min(90, n)];
}

/**
 * What a reader should be told to draw, from a spec's source. Split out so
 * the model and the tests can read it without a map.
 * @param {Record<string, any>} source
 */
export function readOptionsFrom(source) {
  return {
    limit: Number.isFinite(source.maxFeatures) && source.maxFeatures > 0 ? Math.trunc(source.maxFeatures) : DEFAULT_MAX_FEATURES,
    ...(Number.isFinite(source.maxBytes) && source.maxBytes > 0 ? { maxBytes: source.maxBytes } : {}),
    fields: Array.isArray(source.fields) ? source.fields.filter((f) => typeof f === 'string') : [],
    geometryColumn: typeof source.geometryColumn === 'string' ? source.geometryColumn : undefined,
  };
}

/**
 * The sentence a layer carries when what is drawn is not the whole table.
 * Null when it is.
 * @param {any} result A `features()` result.
 */
export function sampleNote(result) {
  if (!result) return null;
  const { counts } = result;
  // A column the table HAS and the map cannot draw (a MAP, a struct) is
  // worth one clause: it vanished silently until the testbed's
  // osm-airfield-features.source_tags showed how easily that is missed.
  const unusable = result.unusableFields?.length
    ? ` ${result.unusableFields.length === 1 ? 'Column' : 'Columns'} ${result.unusableFields.join(', ')} cannot be drawn (not a number, string or boolean).`
    : '';
  // Nothing in view is the one count a bare number explains badly: "0
  // features" reads as an empty table, and the table may hold millions
  // somewhere else. Say which it is.
  if (counts.features === 0 && result.complete) {
    return counts.rowsAvailable
      ? `Nothing in this view. The table holds ${counts.rowsAvailable.toLocaleString()} rows elsewhere — zoom to it.`
      : 'Nothing in this view.';
  }
  if (result.complete) {
    return counts.filesPruned > 0 ? `${counts.features.toLocaleString()} features; ${counts.filesPruned} of ${counts.filesTotal} data files skipped by their bounds` : null;
  }
  // A read the BYTE budget stopped is a different story from one the row
  // limit stopped, and the difference is what a reader needs to act on:
  // "the first 2 of 45 rows" sounds like a bug until you know those two rows
  // were 30 MB. `reason` is already that sentence.
  if (result.budgetStopped) return `${result.reason} — zoom in, or raise the byte budget`;
  const of = counts.rowsAvailable ? ` of ${counts.rowsAvailable.toLocaleString()} rows` : '';
  return `Showing the first ${counts.features.toLocaleString()} features${of} — a sample, not the whole table`;
}

/** @param {import('../layer-manager.js').RendererContext} ctx */
export function icebergRenderer(ctx) {
  const sourceId = `cng-layer-${ctx.slug}--data`;
  const spec = ctx.spec;
  const read = readOptionsFrom(spec.source);
  const followView = spec.source.followView !== false;
  /** Set for a dropped table: the page owns it, so this renderer must not close it. */
  const localRef = spec.source.local === true ? spec.source.ref : null;

  const plan = {
    sources: creditSources({ [sourceId]: { type: 'geojson', data: EMPTY } }, spec.attribution),
    layers: defaultGeojsonLayers({ slug: ctx.slug, source: sourceId }),
  };

  /** @type {any} */
  let table = null;
  /** @type {AbortController|null} */
  let reading = null;
  let timer = null;
  let destroyed = false;
  let onMoveEnd = null;
  /** Has a read ever landed? What makes a basemap change free. */
  let loaded = false;
  const listeners = new Set();

  const state = {
    status: 'idle',
    /** @type {CngError|null} */
    error: null,
    snapshots: [],
    snapshotId: typeof spec.source.snapshotId === 'string' || typeof spec.source.snapshotId === 'number' ? String(spec.source.snapshotId) : null,
    /** The table's schema at the snapshot being read. */
    schema: null,
    /** The last read's result, minus the features. */
    result: null,
    /** While a read is in flight: what has been drawn so far, or null. */
    progress: null,
    followView,
    url: spec.source.url ?? null,
    local: Boolean(localRef),
    title: spec.title,
    rowCount: Number.isFinite(spec.source.rowCount) ? spec.source.rowCount : null,
    maxBytes: read.maxBytes ?? null,
    /** `[w, s, e, n]` of the whole table, from the manifests -- what to frame the map on. */
    extent: Array.isArray(spec.bbox) ? [...spec.bbox] : null,
    tableId: typeof spec.source.tableId === 'string' ? spec.source.tableId : null,
    limit: read.limit,
  };

  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener({ ...state });
      } catch {
        /* a listener that throws must not break the read */
      }
    }
  };

  /**
   * Draw a read's features, and remember them ON THE PLAN. The plan is what
   * `addPlan` hands MapLibre, and `map.setStyle()` drops every added source:
   * the manager then calls `add()` again, and without this the layer would
   * come back EMPTY (and, before `add()` learnt to skip a read it has
   * already done, would re-read the table over the network to fill it).
   */
  const setData = (features) => {
    const data = { type: 'FeatureCollection', features };
    plan.sources[sourceId].data = data;
    const source = ctx.map.getSource?.(sourceId);
    if (source?.setData) source.setData(data);
  };

  /** Re-read when panning stops. Shared by `add()` and `setFollowView(true)`. */
  const wireMoveEnd = () => {
    if (onMoveEnd || destroyed) return;
    onMoveEnd = () => {
      if (destroyed) return;
      clearTimeout(timer);
      timer = setTimeout(() => load(), VIEW_DEBOUNCE_MS);
    };
    ctx.map.on('moveend', onMoveEnd);
  };

  const unwireMoveEnd = () => {
    if (!onMoveEnd) return;
    ctx.map.off('moveend', onMoveEnd);
    onMoveEnd = null;
  };

  async function open() {
    if (table) return table;
    if (spec.source.local === true) {
      const provided = PROVIDED.get(spec.source.ref);
      if (!provided) {
        throw new CngError(
          `"${spec.title}" is a dropped Iceberg table, which only the page that read it can draw. Drop it again. (No table was provided under "${spec.source.ref}".)`,
          'ICEBERG_READER_UNAVAILABLE',
          { retryable: false, context: { id: spec.id, ref: spec.source.ref } },
        );
      }
      table = provided;
    } else {
      const stac = await loadIcebergReader();
      table = await stac.openIcebergTable(spec.source.url, { crsDefinitions: crsDefinitions() });
    }
    state.snapshots = table.snapshots;
    state.snapshotId = table.resolveSnapshotId(state.snapshotId);
    if (state.rowCount === null) state.rowCount = table.rowCount(state.snapshotId);
    return table;
  }

  /** One read. Rejects with a CngError; an abort resolves quietly. */
  async function load({ first = false } = {}) {
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    state.status = 'loading';
    state.error = null;
    emit();
    try {
      await open();
      if (controller.signal.aborted || destroyed) return;
      state.schema = table.schema({ snapshotId: state.snapshotId, geometryColumn: read.geometryColumn });
      // From the manifests, which the read below needs anyway. A dropped
      // table is the case this exists for: it can be anywhere on earth, and
      // the first read, narrowed to a view it is not in, would correctly
      // draw nothing at all.
      if (!state.extent) {
        try {
          state.extent = await table.extent({ snapshotId: state.snapshotId, geometryColumn: read.geometryColumn });
        } catch {
          /* bounds are a convenience; a failure here must not fail the layer */
        }
      }
      const bbox = state.followView ? viewBbox(ctx.map) : null;
      // Drawn as they arrive, file by file. A table of 15 MB rows takes ten
      // seconds a file, and a map that shows nothing until the last one is a
      // map that looks broken. `state.progress` carries the running count so
      // a panel can say what is happening rather than just "Reading…".
      const drawn = [];
      const result = await table.features({
        ...read,
        ...(bbox ? { bbox } : {}),
        snapshotId: state.snapshotId,
        signal: controller.signal,
        onFeatures: (batch) => {
          if (controller.signal.aborted || destroyed) return;
          drawn.push(...batch);
          setData(drawn);
          state.progress = { features: drawn.length };
          emit();
        },
      });
      state.progress = null;
      if (controller.signal.aborted || destroyed) return;
      setData(result.features);
      loaded = true;
      const { features: _features, ...rest } = result;
      state.result = rest;
      state.rowCount = result.counts.rowsAvailable ?? state.rowCount;
      state.status = 'ready';
      // Always set it, '' included: a later read that IS the whole table has
      // to clear the sample warning of an earlier one, or the panel keeps
      // saying "0 features, 1 file skipped" over a map full of features.
      ctx.note(sampleNote(result) ?? '');
      emit();
    } catch (cause) {
      if (controller.signal.aborted || destroyed) return;
      const error =
        cause instanceof CngError
          ? cause
          : new CngError(`The Iceberg table "${spec.title}" could not be read: ${cause?.message ?? cause}`, 'ICEBERG_READ_FAILED', { cause, context: { id: spec.id, url: spec.source.url } });
      state.status = 'error';
      state.error = error;
      emit();
      // The FIRST read is the layer's `add()`: let it reject, so the manager
      // marks the layer as failed and the panel says why. A later read -- a
      // snapshot change, a pan -- must not take the layer down: the error is
      // in `state` for the control to show, and what was drawn stays drawn.
      if (first) throw error;
    } finally {
      if (reading === controller) reading = null;
    }
  }

  /**
   * The session a control drives this layer with: `manager.handle(id)`.
   * Everything on it is safe to call at any time; a read in flight is
   * aborted by the next one.
   *
   * ONE object per renderer, not one per `handle()` call. A control
   * subscribes through it and has to be able to tell "the same layer's
   * session" from "a new renderer for a layer that was removed and added
   * again" -- which is the documented way to retry a layer. A fresh facade
   * each call makes those indistinguishable, so a panel either re-subscribes
   * for ever or keeps a subscription to the renderer that is gone.
   */
  const session = {
    get state() {
      return { ...state };
    },
    /** The table itself, for a UI that wants more than the state carries. Null before the first read. */
    get table() {
      return table;
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Time travel. An id the table does not have reads the current snapshot. */
    setSnapshot(id) {
      const next = id === null || id === undefined ? null : String(id);
      if (next === state.snapshotId) return Promise.resolve();
      state.snapshotId = table ? table.resolveSnapshotId(next) : next;
      return load().catch(() => {});
    },
    /** Follow the map's view, or read from everywhere (bounded by the limit). */
    setFollowView(on) {
      const next = Boolean(on);
      if (next === state.followView) return Promise.resolve();
      state.followView = next;
      if (next) wireMoveEnd();
      else unwireMoveEnd();
      return load().catch(() => {});
    },
    /** Read again: after a failure, or to pick up a new view. */
    refresh: () => load().catch(() => {}),
    retry: () => load().catch(() => {}),
  };

  return {
    async add(mapState) {
      addPlan(ctx.map, plan, mapState);
      // A basemap change brings us back here with the features already in
      // hand (see `setData`): re-adding the plan has redrawn them, and
      // reading the table again over the network would buy nothing.
      if (!loaded) await load({ first: true });
      if (state.followView) wireMoveEnd();
    },
    remove() {
      destroyed = true;
      clearTimeout(timer);
      reading?.abort();
      unwireMoveEnd();
      if (!localRef) table?.close?.();
      table = null;
      listeners.clear();
      removePlan(ctx.map, plan);
    },
    // Called instead of remove() while the first read is still in flight:
    // the bytes of a table nobody wants any more are bytes spent for nothing.
    cancel() {
      destroyed = true;
      clearTimeout(timer);
      reading?.abort();
      unwireMoveEnd();
      if (!localRef) table?.close?.();
      table = null;
    },
    setVisible: (visible) => setPlanVisible(ctx.map, plan, visible),
    setOpacity: (opacity) => setPlanOpacity(ctx.map, plan, opacity),
    styleLayerIds: () => plan.layers.map((l) => l.id),
    handle: () => session,
  };
}
