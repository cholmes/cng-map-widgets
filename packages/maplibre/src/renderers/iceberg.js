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
//   4. A WORKING COPY, when `source.copy` asks for one. Then (1)-(3) still
//      hold, but the reading happens ONCE: `fillWorkingCopy` holds the rows
//      in memory, and every later move, filter, sort and extent change is
//      answered from them -- synchronously, with no network, and with exact
//      counts, because the copy is the denominator. The cost is paid up
//      front, which is why it is opt-in: `copy` absent or false leaves the
//      layer on the read-per-view path above, unchanged.

import { CngError } from '@cngeo/spec';
import { defaultGeojsonLayers } from './style-plan.js';
import { addPlan, removePlan, setPlanOpacity, setPlanVisible } from './style-layers.js';
import { creditSources } from '../layer-attribution.js';
import { loadIcebergReader, loadIcebergCopy } from '../iceberg-loader.js';
import { utmDefinition, KNOWN_UTM_CODES } from '../projections.js';
import { areaFromBounds } from '../imagery-search-model.js';

/** Features one read draws when the spec names no `maxFeatures`. */
export const DEFAULT_MAX_FEATURES = 5000;

/** How long panning must stop before the view is re-read. */
export const VIEW_DEBOUNCE_MS = 400;

/**
 * How often a read in flight may redraw what it has so far.
 *
 * Every mid-stream draw hands MapLibre the WHOLE growing FeatureCollection,
 * which it re-serializes and re-indexes: drawing on every batch is quadratic
 * in the features read, and a table of many small files spent more time
 * re-indexing than reading. The progressive draw is there so a long read does
 * not look broken, which one frame every so often serves just as well. The
 * final draw -- the result itself -- is never throttled.
 */
export const DRAW_THROTTLE_MS = 200;

/**
 * `working-copy.js`'s scope words. Repeated here rather than imported,
 * because the copy engine arrives lazily (see `iceberg-loader.js`) and these
 * are the values that come back ON the provenance object -- so a note can be
 * written, and tested, with no engine loaded at all.
 */
export const COPY_SCOPES = Object.freeze({ ENTIRE: 'entire', SUBSET: 'subset', SAMPLE: 'sample' });

/** Likewise `coversBbox`'s three answers. */
export const COPY_COVERAGE = Object.freeze({ INSIDE: 'inside', PARTIAL: 'partial', OUTSIDE: 'outside' });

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

/** Longitude folded back into [-180, 180]. */
const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

/** `[w, s, e, n]` of what the map shows, clamped to the world. */
export function viewBbox(map) {
  const bounds = map.getBounds?.();
  if (!bounds) return null;
  const w = bounds.getWest();
  const e = bounds.getEast();
  const s = bounds.getSouth();
  const n = bounds.getNorth();
  if (![w, s, e, n].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const everywhere = [-180, Math.max(-90, s), 180, Math.min(90, n)];
  // A world-wrapping view (zoomed out past one world, or across the
  // antimeridian) is no narrowing at all, and a box with w > e would prune
  // every file. Read everywhere instead and let the limit bound it.
  if (e - w >= 360 || w > e) return everywhere;
  // Panning past the antimeridian leaves MapLibre's bounds ORDERED and out of
  // range -- west 170, east 190 for a view straddling 180 -- which passes both
  // guards above and used to be clamped to [170, 180]: half the view silently
  // dropped, the features in the other half never read, and the result still
  // reported `complete`. Wrap into range first, exactly as `areaFromBounds`
  // does on the copy path, so the two agree; a wrapped box that crosses the
  // antimeridian is then the "no narrowing" case above.
  if (w < -180 || e > 180) {
    const west = wrapLon(w);
    const east = wrapLon(e) === -180 ? 180 : wrapLon(e);
    if (west > east) return everywhere;
    return [west, Math.max(-90, s), east, Math.min(90, n)];
  }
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
    // `Infinity` passes through: it is the documented off-switch, and
    // `features()` reads it as one. Testing only `Number.isFinite` dropped it
    // here, so a spec that asked for no budget quietly got the default.
    ...(source.maxBytes === Infinity || (Number.isFinite(source.maxBytes) && source.maxBytes > 0) ? { maxBytes: source.maxBytes } : {}),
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

/**
 * What `source.copy` asks for, or null when the layer takes the ordinary
 * read-per-view path. `true` means "a copy, with the engine's own rails";
 * an object may narrow either rail.
 *
 * Opt-in on purpose. A copy pays for every row it holds up front, which is
 * the right trade for a table a reader is going to interrogate and the wrong
 * one for a glance at a 58-million-row table, so the spec has to say.
 * @param {Record<string, any>} source
 * @returns {{ budget?: number, maxRows?: number }|null}
 */
export function copyOptionsFrom(source) {
  const asked = source?.copy;
  if (asked !== true && (!asked || typeof asked !== 'object')) return null;
  const given = asked === true ? {} : asked;
  const positive = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  const budget = positive(given.budget);
  const maxRows = positive(given.maxRows);
  return {
    ...(budget === undefined ? {} : { budget }),
    ...(maxRows === undefined ? {} : { maxRows: Math.trunc(maxRows) }),
  };
}

/**
 * One GeoJSON feature from a copy's row and geometry. The row a `CopySource`
 * hands over already has the geometry taken out of it, so it IS the
 * properties object.
 */
export function featureFromCopyRow(row, geometry) {
  return { type: 'Feature', geometry: geometry ?? null, properties: row ?? {} };
}

/**
 * The sentence a copy-backed layer carries. It states the SCOPE of what is
 * held -- the whole table, the rows a filter selects, or a sample -- and then
 * what of that is in view.
 *
 * Scope first, counts second, because the counts alone cannot be read: "1,204
 * features" is the whole truth about a complete copy and a dangerous half of
 * it about a sample. And the two numbers are different KINDS of number: the
 * one from the copy is exact (the copy is the denominator), the table's own
 * total is whatever the snapshot summary reported, so it is never spelt as
 * though the copy had counted it.
 *
 * @param {{ complete: boolean, scope: string, rows: number, totalRows: number|null,
 *   totalRowsExact: boolean, reason: string|null }|null} provenance
 * @param {{ count: number, bounds: unknown }|null} [view]
 * @param {string|null} [coverage]
 */
export function copyNote(provenance, view, coverage) {
  if (!provenance) return null;
  const held = provenance.rows.toLocaleString();
  const shown = view ? `${view.count.toLocaleString()} of them in this view` : null;
  const tail = shown ? `. ${shown}` : '';

  if (coverage === COPY_COVERAGE.OUTSIDE) {
    return `This view is outside the ${held} rows that were read — move back, or refresh to read here.`;
  }
  // A view that reaches PAST what was read is the half-truth worth saying out
  // loud: what is drawn is real, and there is more where the view goes that
  // this copy does not hold. The model's own `copyStatusOf` has always said
  // it; this note said nothing, so the panel and the layer list disagreed.
  const past = coverage === COPY_COVERAGE.PARTIAL ? ' The view reaches past what was read — refresh to read it.' : '';
  if (provenance.scope === COPY_SCOPES.SAMPLE) {
    const reason = provenance.reason ?? `the first ${held} rows`;
    return `${reason} — a sample, not the whole table${tail}.${past}`;
  }
  if (!provenance.complete) {
    // Bounded by an area AND cut short: the boundary is on the map, but what
    // is inside it is still not all of it.
    const reason = provenance.reason ?? `${held} rows`;
    return `${reason} — not everything in this area was read${tail}.${past}`;
  }
  if (provenance.scope === COPY_SCOPES.ENTIRE) {
    return `The whole table: ${held} rows, held locally${tail}.${past}`;
  }
  return `Every row the filter selects: ${held}, held locally${tail}.${past}`;
}

/** @param {import('../layer-manager.js').RendererContext} ctx */
export function icebergRenderer(ctx) {
  const sourceId = `cng-layer-${ctx.slug}--data`;
  const spec = ctx.spec;
  const read = readOptionsFrom(spec.source);
  const copyOptions = copyOptionsFrom(spec.source);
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
  /** The one in-flight `open()`, shared by every caller. @type {Promise<any>|null} */
  let opening = null;
  let timer = null;
  let destroyed = false;
  let onMoveEnd = null;
  /** Has a read ever landed? What makes a basemap change free. */
  let loaded = false;
  /** When the source was last given data, for the progressive draw's throttle. */
  let lastDraw = 0;
  /** The copy engine + `icebergCopySource`, once loaded. Only on the copy path. */
  let copyMod = null;
  /** The copy itself, once a fill has landed. Null while one is running: the rows of a definition that is no longer current are not an answer to anything. */
  let held = null;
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

    // --- the working copy. All null on the read-per-view path, so a panel
    // can read `state.copy` without knowing which path a layer took.
    /** True when `source.copy` asked for one. */
    copying: Boolean(copyOptions),
    /** The copy's provenance: what is held, and what it does and does not claim. */
    copy: null,
    /** What the copy is a copy OF: `{ area, conditions }`, frozen. */
    definition: null,
    /** What is DRAWN, counted off the copy itself: `{ count, bounds }`. Exact. */
    view: null,
    /** 'inside' | 'partial' | 'outside': the map's view against the copy. */
    coverage: null,
    /** The LOCAL filter, applied at query time over the copy. Not the definition. */
    conditions: [],
    /** @type {{ column: string, direction?: 'asc'|'desc' }|null} */
    sort: null,
    /** Columns a local condition names that the copy does not hold: those rows match NOTHING. */
    missingColumns: [],
    /** Local conditions the predicate model cannot express; they match nothing too. */
    unsupportedConditions: [],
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
    lastDraw = Date.now();
    const data = { type: 'FeatureCollection', features };
    plan.sources[sourceId].data = data;
    const source = ctx.map.getSource?.(sourceId);
    if (source?.setData) source.setData(data);
  };

  /**
   * A mid-stream draw: the same thing, at most once per `DRAW_THROTTLE_MS`.
   * The features are kept in the caller's growing array either way, so a
   * skipped draw is only a frame not painted -- the next one, and the final
   * unthrottled `setData`, carry everything.
   */
  const drawProgress = (features) => {
    if (Date.now() - lastDraw < DRAW_THROTTLE_MS) return false;
    setData(features);
    return true;
  };

  /**
   * Re-read when panning stops. Shared by `add()` and `setFollowView(true)`.
   *
   * With a copy in hand this is where the whole thing pays off: the move is
   * answered from memory, synchronously, with NO network at all -- no
   * debounce either, because there is nothing to debounce. Only a layer with
   * no copy (or one whose first fill has not landed yet) falls through to the
   * debounced re-read.
   */
  const wireMoveEnd = () => {
    if (onMoveEnd || destroyed) return;
    onMoveEnd = () => {
      if (destroyed) return;
      if (held) {
        // A layer that does NOT follow the view draws the same features
        // wherever the map is, so rebuilding them -- re-querying the copy and
        // handing MapLibre an identical FeatureCollection -- buys a reader
        // nothing. Only the coverage sentence is about where the map is
        // looking, and that is one cheap test.
        if (state.followView) redraw();
        else refreshCoverage();
        emit();
        return;
      }
      if (copyOptions) return; // a fill is running; it will draw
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

  /**
   * Stop everything this renderer owns. `cancel()` is exactly this, and
   * `remove()` is this plus the two things only a real removal does.
   */
  function teardown() {
    destroyed = true;
    clearTimeout(timer);
    timer = null;
    reading?.abort();
    reading = null;
    opening = null;
    unwireMoveEnd();
    if (!localRef) table?.close?.();
    table = null;
    held = null;
  }

  /**
   * The table, opened once.
   *
   * ONE in-flight open, shared: `table` is still null while the first
   * `openIcebergTable` is in flight, so a `moveend` (or a snapshot change, or
   * a refresh) during a slow open used to start a second one -- two open
   * tables of which only the last was ever closed. And a layer removed during
   * the open closed a `table` that was still null, leaving the one that
   * resolved afterwards open for ever: so the renderer checks whether it is
   * still alive before keeping what it opened, and closes it if it is not.
   */
  async function open() {
    if (table) return table;
    if (opening) return opening;
    opening = openTable().finally(() => {
      opening = null;
    });
    return opening;
  }

  async function openTable() {
    if (spec.source.local === true) {
      const provided = PROVIDED.get(spec.source.ref);
      if (!provided) {
        throw new CngError(
          `"${spec.title}" is a dropped Iceberg table, which only the page that read it can draw. Drop it again. (No table was provided under "${spec.source.ref}".)`,
          'ICEBERG_READER_UNAVAILABLE',
          { retryable: false, context: { id: spec.id, ref: spec.source.ref } },
        );
      }
      if (destroyed) throw new CngError('This Iceberg layer was removed while its table was being opened.', 'CANCELLED', { retryable: false, context: { id: spec.id } });
      table = provided;
    } else {
      const stac = await loadIcebergReader();
      const opened = await stac.openIcebergTable(spec.source.url, { crsDefinitions: crsDefinitions() });
      // The layer may have been removed while that was in flight. `teardown()`
      // closed a `table` that was still null, so closing it here is the only
      // thing that releases it.
      if (destroyed) {
        opened.close?.();
        throw new CngError('This Iceberg layer was removed while its table was being opened.', 'CANCELLED', { retryable: false, context: { id: spec.id } });
      }
      table = opened;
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
    lastDraw = 0; // the first batch of a read always draws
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
          for (const f of batch) drawn.push(f); // not push(...batch): a batch can be one whole data file
          // Throttled: the result's own `setData` below always runs, so
          // nothing read is ever left undrawn by skipping a frame here.
          drawProgress(drawn);
          state.progress = { features: drawn.length };
          emit();
        },
      });
      // After the staleness check, not before it: a superseded read that
      // blanked `progress` on its way out wiped the live read's own count.
      if (controller.signal.aborted || destroyed) return;
      state.progress = null;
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

  /* ---------------------------------------------------------------- *
   * The working copy: one read, then everything is local.
   * ---------------------------------------------------------------- */

  /**
   * The row rail this fill is bounded by -- the engine's own default when the
   * spec names none.
   *
   * It was `Infinity`, which quietly turned off the "first fill is sized to
   * the table" rule for `copy: true` (the common case: `copyOptionsFrom(true)`
   * is `{}`), so a 58-million-row table that declares its row count was taken
   * for a copy of the WHOLE table rather than of the view. `fillWorkingCopy`
   * clamps to `COPY_MAX_ROWS` regardless; reading the same number here is what
   * makes the decision above agree with it.
   */
  function rowRail() {
    if (copyOptions?.maxRows !== undefined) return copyOptions.maxRows;
    const engineDefault = copyMod?.COPY_MAX_ROWS;
    return Number.isFinite(engineDefault) ? engineDefault : Infinity;
  }

  /**
   * Draw the copy, as the local filter and the view select it, and say
   * exactly what that is.
   *
   * Everything here is synchronous and exact. `queryCopy` is the one
   * evaluator -- the null rules a reader sees in this filter are the ones a
   * download would apply -- and `count` is a real count, because the copy is
   * the denominator. `coverage` is the honesty rail beside it: a copy that
   * was cut short answers PARTIAL for a view its boundary geometrically
   * contains, so a reader is never told "this is everything" when it is not.
   */
  function redraw() {
    if (!held || !copyMod) return;
    const viewed = viewBbox(ctx.map);
    const query = copyMod.queryCopy(held, {
      // The view narrows what is DRAWN only when the layer follows it; the
      // coverage question below is asked either way, because "has the view
      // left what I hold" is worth answering whether or not it is filtering.
      ...(state.followView && viewed ? { bbox: viewed } : {}),
      conditions: state.conditions,
      ...(state.sort ? { sort: state.sort } : {}),
    });
    setData(query.indexes.map((i) => featureFromCopyRow(copyMod.copyRowAt(held, i), copyMod.copyGeometryAt(held, i))));
    state.view = { count: query.count, bounds: query.bounds };
    state.missingColumns = query.missingColumns ?? [];
    state.unsupportedConditions = query.unsupported ?? [];
    state.copy = held.provenance;
    state.coverage = copyMod.coversBbox(held, viewed ?? [-180, -90, 180, 90]);
    ctx.note(copyNote(held.provenance, state.view, state.coverage) ?? '');
  }

  /**
   * The coverage half of `redraw()`, for a move that cannot change which
   * features are drawn: a copy-backed layer with `followView` false draws
   * everything it holds wherever the map is, so the only thing a pan can
   * change is whether the view has left what was read.
   */
  function refreshCoverage() {
    if (!held || !copyMod) return;
    const viewed = viewBbox(ctx.map);
    const coverage = copyMod.coversBbox(held, viewed ?? [-180, -90, 180, 90]);
    if (coverage === state.coverage) return;
    state.coverage = coverage;
    ctx.note(copyNote(held.provenance, state.view, state.coverage) ?? '');
  }

  /**
   * Fill the copy: the one network action on this path, and after `add()`
   * only a new definition or a new snapshot asks for another.
   *
   * Batches are drawn as they arrive, through a wrapper around the source's
   * `read` rather than a second reader: the engine's own `onBatch` is called
   * with every batch exactly as it would have been, and the wrapper draws the
   * same rows beside it under the same row rail the engine clamps to.
   */
  async function fillCopy({ first = false, definition: asked = null } = {}) {
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    const stale = () => controller.signal.aborted || destroyed;
    state.status = 'loading';
    state.error = null;
    lastDraw = 0; // the first batch of a fill always draws
    emit();
    try {
      if (!copyMod) copyMod = await loadIcebergCopy();
      await open();
      if (stale()) return;
      state.schema = table.schema({ snapshotId: state.snapshotId, geometryColumn: read.geometryColumn });
      if (!state.extent) {
        try {
          state.extent = await table.extent({ snapshotId: state.snapshotId, geometryColumn: read.geometryColumn });
        } catch {
          /* bounds are a convenience; a failure here must not fail the layer */
        }
      }
      if (stale()) return;

      // `createCopyDefinition` is the only thing that may call a definition
      // valid, so every path -- the first fill, a refill under a new
      // definition, a snapshot change that re-takes the current one -- goes
      // through it here, once the engine is in hand.
      //
      // The FIRST fill of a table nobody has narrowed is sized to the table.
      // A table that fits under the row rail is taken whole, and then every
      // view is free and every count is the table's own. A table that does
      // not fit is taken for the VIEW instead: copying the whole of a
      // 58-million-row table would spend both rails on an arbitrary first
      // slice and hand back a `sample` of unknown position, where the same
      // read bounded by a box prunes files by their manifest bounds and row
      // groups by their own, and comes back a `subset` the reader can see the
      // edge of. Nothing is invented either way -- `rowCount` is the
      // snapshot summary's own number, and when the table does not state one
      // the view is the safer assumption.
      const definition = copyMod.createCopyDefinition(asked ?? state.definition ?? firstDefinition());
      // Another definition -- or another snapshot, which is another table --
      // is not what the rows in hand are a copy of. Drop them BEFORE the read
      // rather than mixing the two, and leave what is on the map alone until
      // the first batch of the new fill replaces it.
      held = null;
      state.view = null;
      state.coverage = null;
      const maxRows = rowRail();
      /** @type {object[]} */
      const drawn = [];
      state.progress = { features: 0, rows: 0, bytes: 0 };

      const base = copyMod.icebergCopySource(table, {
        snapshotId: state.snapshotId,
        // OMITTED when the spec names none, never passed as `[]`: the source
        // reads a given `fields` as the projection, and an empty array is a
        // projection of nothing -- a copy with no attribute columns, which
        // every local filter and sort would then find missing. Absent means
        // "every scalar column", which is what a copy is for.
        ...(read.fields.length ? { fields: read.fields } : {}),
        ...(read.geometryColumn ? { geometryColumn: read.geometryColumn } : {}),
        ...(read.maxBytes ? { maxBytes: read.maxBytes } : {}),
      });
      /** The underlying read's own facts, captured on the way back. */
      let tableFacts = null;
      const streaming = {
        id: base.id,
        describe: () => base.describe(),
        read: async (request) => {
          const outcome = await base.read({
            ...request,
            onBatch: async (batch) => {
              if (!stale()) {
                const rows = batch?.rows ?? [];
                const geometries = batch?.geometries ?? [];
                // The same clamp `fillWorkingCopy` applies, so what is drawn
                // mid-read is never more than the copy will hold.
                const allowance = Math.max(0, maxRows - drawn.length);
                for (let i = 0; i < Math.min(rows.length, allowance); i++) {
                  drawn.push(featureFromCopyRow(rows[i], geometries[i] ?? null));
                }
                // Throttled, like the read path's: `redraw()` at the end of
                // the fill is the authority on what is drawn, and it always
                // runs.
                drawProgress(drawn);
              }
              return request.onBatch(batch);
            },
          });
          tableFacts = outcome?.table ?? null;
          return outcome;
        },
      };

      const filled = await copyMod.fillWorkingCopy(streaming, definition, {
        ...(copyOptions.budget === undefined ? {} : { budget: copyOptions.budget }),
        ...(copyOptions.maxRows === undefined ? {} : { maxRows: copyOptions.maxRows }),
        signal: controller.signal,
        onProgress: (progress) => {
          if (stale()) return;
          state.progress = { features: drawn.length, rows: progress.rows, bytes: progress.bytes };
          emit();
        },
      });
      if (stale()) return;

      held = filled.copy;
      // A copy is still a read of a table, and what that read cost and
      // pruned belongs on the same field a read-per-view layer reports it on:
      // a panel should not have to ask which path a layer took to find out
      // how many files were skipped.
      state.result = tableFacts;
      state.definition = definition;
      state.progress = null;
      state.rowCount = held.provenance.totalRows ?? state.rowCount;
      loaded = true;
      state.status = 'ready';
      // The authority on what is drawn is the copy, not the batches: the
      // query applies the local filter and the sort the batches know nothing
      // about, and it is where the exact counts come from.
      redraw();
      emit();
    } catch (cause) {
      if (stale()) return;
      const error =
        cause instanceof CngError
          ? cause
          : new CngError(`The Iceberg table "${spec.title}" could not be copied: ${cause?.message ?? cause}`, 'ICEBERG_READ_FAILED', { cause, context: { id: spec.id, url: spec.source.url } });
      state.status = 'error';
      state.error = error;
      state.progress = null;
      emit();
      if (first) throw error;
    } finally {
      if (reading === controller) reading = null;
    }
  }

  /**
   * What the first fill of this layer is a copy OF: the whole table when it
   * fits under the row rail, otherwise the view the map is looking at.
   *
   * `source.rowCount` (or the snapshot summary, once the table is open) is
   * the only input, and an absent one means "assume it is big". The byte rail
   * still bounds whichever is chosen -- a table of 45 rows in 554 MB fits the
   * row rail and will still stop on bytes, and say so.
   */
  function firstDefinition() {
    // `state.rowCount` and not `read.rowCount`: `readOptionsFrom` describes a
    // READ and carries no row count, so asking it for one was always
    // `undefined` and the spec's own `source.rowCount` was never consulted.
    // The state carries it -- from the spec at construction, from the snapshot
    // summary once the table is open.
    const rows = Number.isFinite(state.rowCount) ? state.rowCount : table?.rowCount?.(state.snapshotId) ?? null;
    if (rows !== null && rows <= rowRail()) return {};
    // `viewBbox` and not the raw bounds: a world-wrapping or antimeridian
    // view is no narrowing at all, and a box with w > e would prune every
    // file in the table.
    const box = viewBbox(ctx.map);
    return box ? { area: areaFromBounds(box) } : {};
  }

  /** One read of whichever kind this layer is. */
  const reload = (options = {}) => (copyOptions ? fillCopy(options) : load(options));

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
    /** The copy itself, for a panel that wants to read rows out of it. Null until a fill lands. */
    get copy() {
      return held;
    },
    /**
     * Time travel. An id the table does not have reads the current snapshot.
     * On the copy path this refills: another snapshot is another table, and
     * its rows are not the ones in hand.
     */
    setSnapshot(id) {
      const next = id === null || id === undefined ? null : String(id);
      if (next === state.snapshotId) return Promise.resolve();
      state.snapshotId = table ? table.resolveSnapshotId(next) : next;
      return reload().catch(() => {});
    },
    /**
     * Follow the map's view, or show everything held. With a copy this costs
     * nothing: it is which rows are drawn, not which rows were read.
     */
    setFollowView(on) {
      const next = Boolean(on);
      if (next === state.followView) return Promise.resolve();
      state.followView = next;
      // A copy keeps listening either way: see `add()`.
      if (next || copyOptions) wireMoveEnd();
      else unwireMoveEnd();
      if (held) {
        redraw();
        emit();
        return Promise.resolve();
      }
      return reload().catch(() => {});
    },
    /**
     * The local filter over the copy: a `Condition[]` from `@cngeo/spec`.
     * Synchronous, exact, and no network -- which is the point of holding the
     * rows at all. It is NOT the copy's definition: narrowing what was READ
     * is `updateCopy`.
     *
     * Refused with no copy, rather than recorded and quietly not applied: a
     * filter a reader set and cannot see the effect of is the failure this
     * whole model exists to avoid.
     * @param {readonly object[]} conditions
     */
    setConditions(conditions) {
      if (!copyOptions) {
        throw new CngError(
          `"${spec.title}" has no working copy, so conditions cannot be filtered locally. Add \`copy: true\` to its source, or narrow the read with updateCopy().`,
          'COPY_INVALID',
          { retryable: false, context: { id: spec.id, field: 'source.copy' } },
        );
      }
      state.conditions = [...(conditions ?? [])];
      redraw();
      emit();
    },
    /**
     * Sort what is drawn, by a column of the copy. Local, like the filter. A
     * sort on a column the copy does not hold is read order, unchanged --
     * unlike a filter, an unapplied sort hides no row it should have shown.
     * @param {{ column: string, direction?: 'asc'|'desc' }|null} sort
     */
    setSort(sort) {
      // Same refusal as `setConditions`, for the same reason and because
      // AGENTS.md states it as one rule for both: a sort a reader sets on a
      // layer with no copy was recorded, shown by the panel, and never
      // applied to anything.
      if (!copyOptions) {
        throw new CngError(
          `"${spec.title}" has no working copy, so it cannot be sorted locally. Add \`copy: true\` to its source.`,
          'COPY_INVALID',
          { retryable: false, context: { id: spec.id, field: 'source.copy' } },
        );
      }
      state.sort = sort?.column ? { column: sort.column, direction: sort.direction === 'desc' ? 'desc' : 'asc' } : null;
      if (held) {
        redraw();
        emit();
      }
    },
    /**
     * Take the copy again under a new definition: the ONE network action
     * after the first fill. The old rows are dropped rather than mixed in --
     * they are a copy of a different question.
     * @param {{ area?: object|null, conditions?: readonly object[] }} [definition]
     */
    updateCopy(definition = {}) {
      if (!copyOptions) {
        throw new CngError(
          `"${spec.title}" has no working copy to update. Add \`copy: true\` to its source.`,
          'COPY_INVALID',
          { retryable: false, context: { id: spec.id, field: 'source.copy' } },
        );
      }
      return fillCopy({
        definition: { area: definition.area ?? null, conditions: definition.conditions ?? [] },
      }).catch(() => {});
    },
    /** Read again: after a failure, or to pick up a new view. */
    refresh: () => reload().catch(() => {}),
    retry: () => reload().catch(() => {}),
  };

  return {
    async add(mapState) {
      addPlan(ctx.map, plan, mapState);
      // A basemap change brings us back here with the features already in
      // hand (see `setData`): re-adding the plan has redrawn them, and
      // reading the table again over the network would buy nothing.
      if (!loaded) await reload({ first: true });
      // A copy-backed layer listens for movement even when it does not FOLLOW
      // the view: coverage is a question about where the map is looking, and
      // a reader who has panned off the copy needs to be told so whether or
      // not the view is also filtering.
      if (state.followView || copyOptions) wireMoveEnd();
    },
    remove() {
      // Everything `cancel()` tears down, plus the two things only a real
      // removal does: a cancelled add is still listed (its session may still
      // be subscribed to, and the manager calls `remove()` after it settles),
      // and its plan may not be on the map yet.
      teardown();
      listeners.clear();
      removePlan(ctx.map, plan);
    },
    // Called instead of remove() while the first read is still in flight:
    // the bytes of a table nobody wants any more are bytes spent for nothing.
    // Listeners are deliberately kept -- the manager calls `remove()` once the
    // abandoned add settles, and that is where they go.
    cancel: teardown,
    setVisible: (visible) => setPlanVisible(ctx.map, plan, visible),
    setOpacity: (opacity) => setPlanOpacity(ctx.map, plan, opacity),
    styleLayerIds: () => plan.layers.map((l) => l.id),
    handle: () => session,
  };
}
