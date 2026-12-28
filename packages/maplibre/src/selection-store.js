// @cngeo/maplibre -- the selection/filter store: ONE model of "which rows of
// this collection's item mirror are we talking about", shared by every view
// of it.
//
// This is plan D4 made into an object. A collection's item mirror is read by
// three things at once -- the seamless raster layer's footprint and item
// tiers, the scene-query UX (`ImagerySearchControl`), and a reader's own
// query panel (`QueryBuilderControl`) -- and the plan is explicit that
// "divergence (different filter semantics, different caps, different column
// handling) is treated as a bug". The way to not diverge is to not have three
// models: this one holds the selection, and the three are views of it.
//
// WHAT IS IN IT, and nothing else:
//   - `conditions`  the reader's editable rows (`@cngeo/spec`'s model);
//   - `baseWhere`   the publisher's own rule, as predicates, for the part of
//                   it that has no row form (an OR, an IN, a BETWEEN);
//   - `slice`       which time slice of the collection;
//   - `area`, `time` the spatial and temporal window;
//   - `scene`       which scene is picked, for an `overlap: true` collection;
//   - `hovered`     which scene the pointer is over.
//
// And one derived thing, `filter()`, which is the ONE compile: the published
// rule as `base`, the reader's conditions ANDed onto it by
// `filterFromConditions({ base })` -- the composition seam that exists in
// `conditions.js` for exactly this -- plus the slice test, the area and the
// time. Everything that reads the mirror reads that filter. A view that built
// its own would be the bug the plan names.
//
// NO DOM, NO MAP LIBRARY, NO FETCH -- the same shape and the same reason as
// `imagery-search-model.js`, which this sits beside: it is in this package
// because the two controls that consume it are, and it imports nothing they
// do not already have.

import { conditionsKey, filterFromConditions, completeConditions, describeConditions, describeWhere } from '@cngeo/spec';

/** What changed, so a view can skip work. */
export const SELECTION_EVENTS = Object.freeze(['conditions', 'slice', 'area', 'time', 'scene', 'hovered', 'columns']);

const isEmpty = (v) => v === undefined || v === null || v === '';

/**
 * @typedef {Object} SelectionState
 * @property {object[]} conditions
 * @property {object[]} baseWhere
 * @property {string|number|null} slice
 * @property {(string|number)[]} slices
 * @property {import('@cngeo/spec').Area|null} area
 * @property {{ start?: string, end?: string }|null} time
 * @property {string|null} scene
 * @property {string|null} hovered
 * @property {{ name: string, type?: unknown, kind?: string }[]} columns
 */

/**
 * One selection, shared.
 *
 * @param {Object} [options]
 * @param {object[]} [options.conditions]   Rows to start with -- a published rule's own, from
 *   `resolveSelection().conditions`, so the panel opens on the publisher's default.
 * @param {object[]} [options.baseWhere]    Predicates that are always ANDed in: the part of the
 *   published rule that has no row form, and the slice test is added to it as the slice changes.
 * @param {string} [options.sliceProperty]  The item property a slice narrows (`mosaic:slice_property`).
 * @param {(string|number)[]} [options.slices]
 * @param {string|number|null} [options.slice]
 * @param {{ kind: string, column?: string }} [options.covering]  The mirror's bbox covering, so an
 *   `is within box` condition can compile. From `ImagerySearch`'s settled profile.
 * @param {string} [options.geometryColumn]
 * @param {number} [options.limit]
 * @param {{ include?: string[], includeBbox?: boolean, dropGeometry?: boolean }} [options.columnProjection]
 *   Carried onto every filter this store compiles, so the footprint tier's geometry-less projection
 *   and a query panel's read of the same mirror cannot drift apart.
 */
export function createSelectionStore(options = {}) {
  /** @type {Set<(state: SelectionState, what: string) => void>} */
  const listeners = new Set();
  let destroyed = false;

  /** @type {SelectionState} */
  const state = {
    conditions: [...(options.conditions ?? [])],
    baseWhere: [...(options.baseWhere ?? [])],
    slice: options.slice ?? null,
    slices: [...(options.slices ?? [])],
    area: null,
    time: null,
    scene: null,
    hovered: null,
    columns: [...(options.columns ?? [])],
  };
  const sliceProperty = options.sliceProperty ?? null;
  let covering = options.covering ?? undefined;
  let geometryColumn = options.geometryColumn ?? undefined;

  const emit = (what) => {
    if (destroyed) return;
    for (const fn of [...listeners]) fn(state, what);
  };

  const api = {
    state,
    get sliceProperty() {
      return sliceProperty;
    },

    /**
     * Subscribe. The handler gets `(state, what)`, `what` being one of
     * `SELECTION_EVENTS`. Returns the unsubscribe.
     */
    on(event, handler) {
      if (event !== 'change') throw new TypeError(`A selection store has no "${event}" event.`);
      listeners.add(handler);
      return () => listeners.delete(handler);
    },

    /** Replace the editable rows. */
    setConditions(conditions) {
      state.conditions = [...(conditions ?? [])];
      emit('conditions');
    },

    /** Replace the always-ANDed predicates (a new published rule, a new collection). */
    setBaseWhere(where) {
      state.baseWhere = [...(where ?? [])];
      emit('conditions');
    },

    /** The columns the mirror really has, once something has read its schema. */
    setColumns(columns) {
      state.columns = [...(columns ?? [])];
      emit('columns');
    },

    /** The bbox covering and geometry column, once `ImagerySearch.warm()` has settled them. */
    setTable({ covering: box, geometryColumn: geom } = {}) {
      if (box !== undefined) covering = box;
      if (geom !== undefined) geometryColumn = geom;
      emit('columns');
    },

    setSlices(slices) {
      state.slices = [...(slices ?? [])];
      emit('slice');
    },

    /**
     * Choose a slice. Changing it clears the picked scene: a scene belongs to
     * the slice it was found in, and keeping the id across a switch would
     * leave a highlight on a scene that is no longer in the answer.
     */
    setSlice(slice) {
      const next = slice === undefined ? null : slice;
      if (state.slice === next) return;
      state.slice = next;
      state.scene = null;
      emit('slice');
    },

    setArea(area) {
      state.area = area ?? null;
      emit('area');
    },

    /** `{ start, end }` as ISO strings; either may be empty. */
    setTime(time) {
      const start = isEmpty(time?.start) ? undefined : time.start;
      const end = isEmpty(time?.end) ? undefined : time.end;
      state.time = start || end ? { ...(start ? { start } : {}), ...(end ? { end } : {}) } : null;
      emit('time');
    },

    /** Pick a scene (`overlap: true`), or `null` for none. */
    select(scene) {
      const next = scene ?? null;
      if (state.scene === next) return;
      state.scene = next;
      emit('scene');
    },

    /** Highlight a scene without picking it. */
    hover(scene) {
      const next = scene ?? null;
      if (state.hovered === next) return;
      state.hovered = next;
      emit('hovered');
    },

    /**
     * The one compile: a complete `FilterSpec` for the current selection, and
     * the `Area` it wants.
     *
     * `base` is the publisher's rule plus the slice test, so
     * `filterFromConditions` ANDs the reader's rows onto it rather than
     * replacing it -- the composition `conditions.js` documents as the seam
     * "a layer's default-selection rule and a reader's extra conditions
     * compose instead of replacing each other".
     *
     * @param {{ limit?: number, columns?: object, area?: object|null, time?: object|null }} [overrides]
     */
    filter(overrides = {}) {
      const where = [...state.baseWhere];
      // The slice narrows the mirror only where a property partitions it; for
      // a collection that IS one slice of a series, the slice chooses the
      // COLLECTION and there is nothing to add here.
      if (sliceProperty && state.slice !== null) where.push({ col: sliceProperty, op: '=', value: state.slice });
      const time = overrides.time === undefined ? state.time : overrides.time;
      return filterFromConditions(state.conditions, {
        base: { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' }, ...(where.length ? { where } : {}) },
        ...(covering ? { bbox: covering } : {}),
        ...(geometryColumn ? { geometryColumn } : {}),
        area: overrides.area === undefined ? state.area : overrides.area,
        ...(time ? { time: { ...time, closed: '[)' } } : {}),
        ...(overrides.limit ?? options.limit ? { limit: overrides.limit ?? options.limit } : {}),
        ...(overrides.columns ?? options.columnProjection ? { columns: overrides.columns ?? options.columnProjection } : {}),
      });
    },

    /** Just the predicates: what `ImagerySearch.search({ where })` takes. */
    where() {
      return api.filter().filter.where ?? [];
    },

    /**
     * One string for the whole selection, so a view can tell two selections
     * apart without comparing them field by field -- a cache key, and what
     * decides whether a tier has to read anything again.
     */
    key() {
      return JSON.stringify({
        conditions: conditionsKey(state.conditions),
        base: state.baseWhere,
        slice: state.slice,
        area: state.area?.id ?? null,
        time: state.time,
      });
    },

    /** The selection in words, publisher's rule included. */
    describe() {
      const parts = [];
      if (state.slice !== null) parts.push(sliceProperty ? `${sliceProperty} ${state.slice}` : String(state.slice));
      const published = describeWhere(state.baseWhere);
      if (published) parts.push(published);
      const typed = describeConditions(state.conditions);
      if (typed) parts.push(typed);
      return parts.join(', ');
    },

    /** Only the finished rows. */
    get completeConditions() {
      return completeConditions(state.conditions);
    },

    /**
     * Link a `QueryBuilderControl` to this store, both ways: the panel's
     * `run` and `clear` set the conditions, and the store's columns reach the
     * panel. Returns the unsubscribe.
     *
     * This is the "linked views" half of D4 as one call, so a host does not
     * have to remember which way each wire goes. It does NOT run anything: a
     * run is the layer's business, and the layer is listening to the store.
     * @param {{ on: Function, setColumns: Function, setConditions: Function }} control
     */
    bindQueryBuilder(control) {
      const offRun = control.on('run', (conditions) => api.setConditions(conditions));
      const offClear = control.on('clear', () => api.setConditions([]));
      const offStore = api.on('change', (_, what) => {
        if (what === 'columns') control.setColumns(state.columns);
      });
      if (state.columns.length) control.setColumns(state.columns);
      if (state.conditions.length) control.setConditions(state.conditions);
      return () => {
        offRun();
        offClear();
        offStore();
      };
    },

    /**
     * Link an imagery-search model (`createImagerySearchModel`) to this
     * store: the store's area, time and predicates drive its searches, and a
     * scene it hovers or adds is this store's `hovered` / `scene`.
     *
     * The model keeps its own `filters` (the profile's cloud-cover and
     * resolution boxes) because those ARE conditions in the store's sense: a
     * host that wants them shared compiles them into conditions instead. This
     * is noted rather than solved, and is an open question on the PR.
     * @param {{ state: object, on: Function, setArea: Function, setTime: Function }} model
     */
    bindImagerySearch(model) {
      const push = () => {
        model.setArea(state.area);
        model.setTime(state.time ?? {});
      };
      push();
      const offStore = api.on('change', (_, what) => {
        if (what === 'area' || what === 'time') push();
      });
      const offModel = model.on('change', (modelState) => {
        if (modelState.hovered !== state.hovered) api.hover(modelState.hovered);
      });
      return () => {
        offStore();
        offModel();
      };
    },

    destroy() {
      destroyed = true;
      listeners.clear();
    },

    get destroyed() {
      return destroyed;
    },
  };
  return api;
}
