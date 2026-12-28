// @cngeo/maplibre -- the headless half of `IcebergControl`.
//
// Everything the panel does, with no DOM: take an input (a URL someone typed,
// a file or folder they dropped), resolve it to a list of Iceberg tables, add
// the chosen ones to a `LayerManager` as `iceberg` LayerSpecs, and then drive
// the layer that is on the map -- its snapshots, its counts, its state.
//
// Same split as `catalog-search-model.js` and `timeline-model.js`: the model
// is where the decisions are, so they can be tested in Node, and the control
// is a rendering of `model.state`.
//
// The reader itself (`@cngeo/stac`) is NOT imported here. It is handed in --
// `createIcebergModel({ resolveInput, openLocal })` -- or loaded lazily by
// `iceberg-loader.js` when the control does not supply one, exactly as the
// renderer does. A page that lists Iceberg tables but opens none never
// fetches icebird.

import { CngError, LAYER_SPEC } from '@cngeo/spec';
import { loadIcebergReader } from './iceberg-loader.js';
import { provideIcebergTable } from './renderers/iceberg.js';
import { fitAreaBounds } from './fit-bounds.js';

/** How many tables a resolved catalog offers before the list is cut. */
export const MAX_LISTED_TABLES = 200;

const text = (v) => (typeof v === 'string' ? v : '');

/**
 * A readable label for one snapshot in the picker. Nothing here is invented:
 * a writer that published no summary gets a label with no counts, rather than
 * a zero.
 * @param {{id: string, timestamp: string|null, operation: string|null, rows: number|null, files: number|null, current: boolean}} snapshot
 */
export function snapshotLabel(snapshot) {
  const when = snapshot.timestamp ? snapshot.timestamp.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : 'no timestamp';
  const parts = [when];
  if (snapshot.operation) parts.push(snapshot.operation);
  if (snapshot.rows !== null && snapshot.rows !== undefined) parts.push(`${snapshot.rows.toLocaleString()} rows`);
  if (snapshot.files !== null && snapshot.files !== undefined) parts.push(`${snapshot.files} file${snapshot.files === 1 ? '' : 's'}`);
  if (snapshot.current) parts.push('current');
  return parts.join(' · ');
}

/**
 * An `iceberg` LayerSpec for one resolved table. `id` is the table's
 * metadata URL reduced to host + path, so two tables never claim one id and
 * the same table added twice is refused by the manager rather than drawn
 * twice.
 * @param {{url: string, title?: string, id?: string, snapshotId?: string|null, geometryColumn?: string|null,
 *   fields?: string[], rowCount?: number|null, tableId?: string|null, attribution?: object[]}} entry
 * @param {{ maxFeatures?: number, followView?: boolean }} [options]
 * @returns {import('@cngeo/spec').LayerSpec}
 */
export function icebergSpecFromTable(entry, options = {}) {
  const url = text(entry?.url);
  // A dropped table is named, not addressed: `{ local: true, ref }`, with the
  // open table handed to the renderer separately (see `provideIcebergTable`).
  if (entry?.local) {
    const ref = text(entry.ref) || url || `dropped-${Date.now()}`;
    return {
      spec: LAYER_SPEC,
      id: text(entry.id) || ref,
      title: text(entry.title) || 'Dropped Iceberg table',
      kind: 'iceberg',
      source: {
        local: true,
        ref,
        ...(entry.snapshotId ? { snapshotId: String(entry.snapshotId) } : {}),
        ...(entry.geometryColumn ? { geometryColumn: entry.geometryColumn } : {}),
        ...(Array.isArray(entry.fields) && entry.fields.length ? { fields: entry.fields.slice(0, 12) } : {}),
        ...(Number.isFinite(entry.rowCount) ? { rowCount: entry.rowCount } : {}),
        ...(Number.isFinite(options.maxFeatures) ? { maxFeatures: options.maxFeatures } : {}),
        ...(Number.isFinite(options.maxBytes) ? { maxBytes: options.maxBytes } : {}),
        ...(options.followView === false ? { followView: false } : {}),
      },
      attribution: Array.isArray(entry.attribution) ? entry.attribution : [],
    };
  }
  let id = text(entry?.id);
  if (!id) {
    try {
      const parsed = new URL(url);
      id = `${parsed.host}${parsed.pathname}`;
    } catch {
      id = url || 'iceberg-table';
    }
  }
  const title = text(entry?.title) || text(entry?.tableId) || id.split('/').filter(Boolean).pop() || id;
  return {
    spec: LAYER_SPEC,
    id,
    title,
    kind: 'iceberg',
    source: {
      url,
      ...(entry?.snapshotId ? { snapshotId: String(entry.snapshotId) } : {}),
      ...(entry?.geometryColumn ? { geometryColumn: entry.geometryColumn } : {}),
      ...(Array.isArray(entry?.fields) && entry.fields.length ? { fields: entry.fields.slice(0, 12) } : {}),
      ...(Number.isFinite(entry?.rowCount) ? { rowCount: entry.rowCount } : {}),
      ...(entry?.tableId ? { tableId: entry.tableId } : {}),
      ...(Number.isFinite(options.maxFeatures) ? { maxFeatures: options.maxFeatures } : {}),
      ...(Number.isFinite(options.maxBytes) ? { maxBytes: options.maxBytes } : {}),
      ...(options.followView === false ? { followView: false } : {}),
    },
    attribution: Array.isArray(entry?.attribution) ? entry.attribution : [],
  };
}

/**
 * One line a panel can show for what the model is doing. Separate from the
 * state so a test can assert on the sentence a user reads -- the pattern
 * `catalogStatusOf`/`timelineStatusOf` established.
 * @param {any} state
 */
export function icebergStatusOf(state) {
  if (state.status === 'resolving') return 'Looking for Iceberg tables…';
  if (state.status === 'error') return state.error?.message ?? 'That did not work.';
  if (state.status === 'resolved') {
    if (!state.tables.length) return 'No Iceberg tables found there.';
    const skipped = state.skipped.length ? `, ${state.skipped.length} skipped` : '';
    const more = state.truncated ? ' (list cut)' : '';
    return `${state.tables.length} table${state.tables.length === 1 ? '' : 's'} found${skipped}${more}.`;
  }
  const layer = state.layers.find((l) => l.id === state.activeId);
  if (!layer) return 'Paste the URL of an Iceberg table, a STAC collection or a catalog — or drop one on the map.';
  if (layer.status === 'loading') {
    return layer.progress?.features
      ? `Reading ${layer.title}… ${layer.progress.features.toLocaleString()} features so far`
      : `Reading ${layer.title}…`;
  }
  if (layer.status === 'error') return layer.error?.message ?? 'That table could not be read.';
  if (layer.status === 'ready') {
    const counts = layer.result?.counts;
    if (!counts) return layer.title;
    const drawn = `${counts.features.toLocaleString()} feature${counts.features === 1 ? '' : 's'}`;
    const of = layer.result.complete ? '' : ` of ${(counts.rowsAvailable ?? 0).toLocaleString()} rows (a sample)`;
    const files = counts.filesPruned ? `, ${counts.filesPruned}/${counts.filesTotal} files skipped` : '';
    return `${drawn}${of}${files}.`;
  }
  return layer.title;
}

/**
 * `{ path, file }` pairs from a drop. A dropped FOLDER is not in
 * `dataTransfer.files` at all -- it is only reachable through
 * `webkitGetAsEntry()`, whose `readEntries()` returns at most 100 entries per
 * call in Chromium and must be called until it comes back empty, or files go
 * missing silently. That walk is here so the control stays a rendering.
 *
 * Files alone (a dropped `*.metadata.json`, a dropped `collection.json`) need
 * none of it, and that is the path `<input type="file">` and browser
 * automation take.
 * @param {DataTransfer} dataTransfer
 * @returns {Promise<{ entries: Array<{path: string, file: File}>, url: string|null }>}
 */
export async function entriesFromDataTransfer(dataTransfer) {
  const url = (dataTransfer?.getData?.('text/uri-list') || dataTransfer?.getData?.('text/plain') || '').trim() || null;
  const items = [...(dataTransfer?.items ?? [])];
  const roots = items.map((item) => item?.webkitGetAsEntry?.()).filter(Boolean);
  /** @type {Array<{path: string, file: File}>} */
  const entries = [];

  const readFile = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));
  const readBatch = (reader) => new Promise((resolve, reject) => reader.readEntries(resolve, reject));

  const walk = async (entry, prefix) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      entries.push({ path, file: await readFile(entry) });
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    for (;;) {
      const batch = await readBatch(reader);
      if (!batch.length) break;
      for (const child of batch) await walk(child, path);
    }
  };

  if (roots.length) {
    for (const root of roots) await walk(root, '');
  } else {
    for (const file of [...(dataTransfer?.files ?? [])]) entries.push({ path: file.webkitRelativePath || file.name, file });
  }
  return { entries, url: entries.length ? null : url };
}

/**
 * The panel's state machine.
 *
 * @param {Object} options
 * @param {any} options.manager A `LayerManager`.
 * @param {any} [options.map] The map, for fitting bounds after an add.
 * @param {(input: any, opts: any) => Promise<any>} [options.resolveInput] `resolveIcebergInput` from
 *   `@cngeo/stac`. Default: loaded lazily from `@cngeo/stac`.
 * @param {(entries: any[], opts: any) => Promise<any>} [options.openLocal] `localIcebergSource` from
 *   `@cngeo/stac`, for a dropped file or folder. Default: loaded lazily.
 * @param {(entries: any[], opts: any) => Promise<any>} [options.classifyLocal] `classifyLocalDrop`. Default: lazy.
 * @param {(source: any) => Promise<any>} [options.openTableWith] `openIcebergTableWith`, for a dropped
 *   table. Default: lazy. Supply this one with `classifyLocal` and `openLocal` and a drop fetches nothing.
 * @param {number} [options.maxFeatures] Carried into every spec this model adds.
 * @param {number} [options.maxBytes] Carried into every spec this model adds.
 */
export function createIcebergModel(options = {}) {
  const { manager } = options;
  if (!manager) throw new CngError('createIcebergModel needs a LayerManager', 'LAYER_INVALID', { retryable: false, context: { field: 'manager' } });

  const listeners = new Set();
  /** @type {Map<string, {handle: any, off: () => void}>} per-layer session subscriptions */
  const sessions = new Map();
  /** @type {AbortController|null} */
  let resolving = null;
  let destroyed = false;

  const state = {
    input: '',
    /** 'idle' | 'resolving' | 'resolved' | 'error' */
    status: 'idle',
    /** What the input turned out to be: 'table' | 'collection' | 'catalog' | 'local' */
    kind: null,
    /** @type {any[]} */
    tables: [],
    /** @type {string[]} urls of the tables ticked for adding */
    selected: [],
    /** @type {any[]} */
    skipped: [],
    truncated: false,
    /** @type {CngError|null} */
    error: null,
    /** @type {any[]} one entry per `iceberg` layer on the map, newest last */
    layers: [],
    /** @type {string|null} which of them the panel is showing */
    activeId: null,
    adding: false,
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

  const modelState = () => ({ ...state, tables: [...state.tables], layers: state.layers.map((l) => ({ ...l })) });

  async function reader() {
    const mod = await loadIcebergReader();
    return mod;
  }

  /** Keep `state.layers` in step with the manager's `iceberg` layers and their sessions. */
  function syncLayers() {
    if (destroyed) return;
    const entries = manager.list().filter((entry) => entry.kind === 'iceberg');
    const ids = new Set(entries.map((e) => e.id));
    for (const [id, held] of [...sessions]) {
      if (!ids.has(id)) {
        held.off();
        sessions.delete(id);
      }
    }
    state.layers = entries.map((entry) => {
      const handle = manager.handle(entry.id);
      // Subscribe per HANDLE, not per id. Removing a layer and adding it
      // again under the same id -- the documented way to retry one -- gives a
      // new renderer with a new session, and a subscription kept by id alone
      // stayed attached to the renderer that was gone, so nothing the new one
      // did ever reached the panel. (`handle()` returns one stable object per
      // renderer, which is what makes this comparison meaningful.)
      const held = sessions.get(entry.id);
      if (handle && held?.handle !== handle) {
        held?.off();
        sessions.set(entry.id, { handle, off: handle.on(() => syncLayers()) });
      }
      const session = handle?.state ?? {};
      return {
        id: entry.id,
        title: entry.title,
        status: session.status ?? entry.status,
        error: session.error ?? entry.error ?? null,
        note: entry.note ?? null,
        visible: entry.visible,
        snapshots: session.snapshots ?? [],
        snapshotId: session.snapshotId ?? null,
        schema: session.schema ?? null,
        result: session.result ?? null,
        progress: session.progress ?? null,
        followView: session.followView ?? true,
        rowCount: session.rowCount ?? null,
        extent: session.extent ?? null,
        url: session.url ?? entry.spec?.source?.url ?? null,
        limit: session.limit ?? null,
      };
    });
    if (!state.activeId || !ids.has(state.activeId)) state.activeId = state.layers.at(-1)?.id ?? null;
    emit();
  }

  const offManager = manager.on('change', (event) => {
    if (event.type === 'add' || event.type === 'remove' || event.type === 'ready' || event.type === 'error' || event.type === 'note') syncLayers();
  });
  syncLayers();

  return {
    get state() {
      return modelState();
    },
    /** @param {(state: any) => void} listener @returns {() => void} unsubscribe */
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    status: () => icebergStatusOf(modelState()),

    setInput(value) {
      state.input = text(value);
      emit();
    },

    /**
     * Resolve whatever is in `state.input`: a metadata.json, a table root, a
     * STAC collection, or a STAC catalog to walk. Safe to call again before
     * the last one finishes -- the superseded one is abandoned, and never
     * writes to the state.
     */
    async resolve(input = state.input) {
      resolving?.abort();
      const controller = new AbortController();
      resolving = controller;
      // `input` is usually a URL string, but a dropped STAC document arrives
      // as `{ url, document }` -- which the resolver takes and must be handed
      // on WHOLE. It used to be resolved as `state.input`, i.e. as
      // `text(input)`, which is `''` for an object: the document the drop had
      // already parsed was dropped on the floor and nothing was resolved. So
      // `state.input` is for the field to show, and `input` is what resolves.
      state.input = typeof input === 'string' ? input : text(input?.url);
      state.status = 'resolving';
      state.error = null;
      state.tables = [];
      state.skipped = [];
      state.truncated = false;
      state.kind = null;
      emit();
      try {
        const { resolveIcebergInput } = options.resolveInput ? { resolveIcebergInput: options.resolveInput } : await reader();
        const found = await resolveIcebergInput(input, { signal: controller.signal, maxCollections: MAX_LISTED_TABLES });
        if (controller.signal.aborted || destroyed) return modelState();
        state.kind = found.kind;
        state.tables = (found.tables ?? []).slice(0, MAX_LISTED_TABLES);
        state.skipped = found.skipped ?? [];
        state.truncated = Boolean(found.truncated) || (found.tables ?? []).length > MAX_LISTED_TABLES;
        // One table is not a choice: tick it, so "Add" is one click.
        state.selected = state.tables.length === 1 ? [state.tables[0].url] : [];
        state.status = 'resolved';
        emit();
      } catch (cause) {
        if (controller.signal.aborted || destroyed) return modelState();
        state.status = 'error';
        state.error = cause instanceof CngError ? cause : new CngError(String(cause?.message ?? cause), 'ICEBERG_FETCH_FAILED', { cause });
        emit();
      } finally {
        if (resolving === controller) resolving = null;
      }
      return modelState();
    },

    /**
     * Resolve a drop: a folder or a file goes through `@cngeo/stac`'s local
     * reader, a dragged link or text through `resolve()`.
     * @param {{ entries?: Array<{path: string, file: File}>, url?: string|null }} drop
     */
    async drop(drop) {
      const entries = drop?.entries ?? [];
      if (!entries.length) {
        if (!drop?.url) {
          state.status = 'error';
          state.error = new CngError('Nothing usable was dropped: drop an Iceberg table folder, a metadata.json, a STAC collection, or a link.', 'ICEBERG_NOT_A_TABLE', { retryable: false });
          emit();
          return modelState();
        }
        return this.resolve(drop.url);
      }
      state.status = 'resolving';
      state.error = null;
      state.kind = 'local';
      state.tables = [];
      emit();
      try {
        // The reader is loaded only for the parts that were not handed in:
        // a host (or a test) that supplies all three never fetches
        // `@cngeo/stac` here, which is what the injection is for.
        const needed = !options.classifyLocal || !options.openLocal || !options.openTableWith;
        const mod = needed ? await reader() : {};
        const classify = options.classifyLocal ?? mod.classifyLocalDrop;
        const open = options.openLocal ?? mod.localIcebergSource;
        const openTableWith = options.openTableWith ?? mod.openIcebergTableWith;
        const seen = await classify(entries);
        if (seen.kind === 'stac') {
          const document = JSON.parse(await seen.doc.file.text());
          return this.resolve({ url: seen.doc.path, document });
        }
        if (seen.kind === 'unknown') {
          throw new CngError(`That drop is not an Iceberg table: ${seen.reason}`, 'ICEBERG_NOT_A_TABLE', { retryable: false, context: { reason: seen.reason } });
        }
        const source = await open(entries);
        const table = await openTableWith(source);
        // A local table is not a URL anything can re-open, so it is added as
        // a layer whose data this model holds, rather than a spec to share.
        state.tables = [
          {
            url: source.tableUrl,
            local: true,
            ref: `dropped:${source.tableUrl}`,
            id: `dropped:${source.tableUrl}`,
            title: seen.metadata?.path?.split('/').slice(-3, -2)[0] ?? 'Dropped Iceberg table',
            rowCount: table.rowCount(),
            snapshotId: table.currentSnapshotId,
            geometryColumn: table.schema().geometry?.name ?? null,
            fields: table.schema().fields.filter((f) => !f.crs).map((f) => f.name),
            table,
          },
        ];
        state.selected = [state.tables[0].url];
        state.status = 'resolved';
        emit();
      } catch (cause) {
        state.status = 'error';
        state.error = cause instanceof CngError ? cause : new CngError(String(cause?.message ?? cause), 'ICEBERG_NOT_A_TABLE', { cause, retryable: false });
        emit();
      }
      return modelState();
    },

    /** Tick or untick one resolved table. */
    toggle(url) {
      const at = state.selected.indexOf(url);
      if (at === -1) state.selected = [...state.selected, url];
      else state.selected = state.selected.filter((u) => u !== url);
      emit();
    },

    selectAll(on = true) {
      state.selected = on ? state.tables.filter((t) => !t.unsupported).map((t) => t.url) : [];
      emit();
    },

    /**
     * Add the ticked tables to the map. Each add is independent: one that
     * fails is reported in `skipped` and the others still go on.
     * @returns {Promise<{ added: string[], skipped: Array<{title: string, reason: string}> }>}
     */
    async add() {
      const chosen = state.tables.filter((t) => state.selected.includes(t.url));
      state.adding = true;
      emit();
      const added = [];
      const skipped = [];
      for (const entry of chosen) {
        const spec = icebergSpecFromTable(entry, { maxFeatures: options.maxFeatures, maxBytes: options.maxBytes });
        try {
          // A dropped table reads from Files this model holds, which no spec
          // can carry: the already-open table is handed to the renderer under
          // the ref the spec names.
          if (entry.table) provideIcebergTable(spec.source.ref, entry.table);
          await manager.add(spec);
          added.push(spec.id);
          state.activeId = spec.id;
        } catch (err) {
          skipped.push({ title: spec.title, reason: err?.message ?? String(err) });
        }
      }
      state.adding = false;
      // Frame the map on what was added, when the host gave us the map. A
      // table is somewhere in particular -- a dropped Swiss aerodromes table
      // on a map of the United States read correctly and drew nothing, which
      // is right and useless.
      if (options.map && added.length === 1) {
        const extent = manager.handle(added[0])?.state?.extent;
        if (extent) fitAreaBounds(options.map, [extent], { padding: 40, maxZoom: 12 });
      }
      if (added.length) {
        state.status = 'idle';
        state.tables = [];
        state.selected = [];
      }
      state.skipped = [...state.skipped, ...skipped];
      syncLayers();
      return { added, skipped };
    },

    /** Which layer the panel is showing. */
    select(id) {
      if (state.layers.some((l) => l.id === id)) {
        state.activeId = id;
        emit();
      }
    },

    /** Time travel on the active layer. */
    setSnapshot(id, layerId = state.activeId) {
      return manager.handle(layerId)?.setSnapshot(id) ?? Promise.resolve();
    },
    setFollowView(on, layerId = state.activeId) {
      return manager.handle(layerId)?.setFollowView(on) ?? Promise.resolve();
    },
    refresh(layerId = state.activeId) {
      return manager.handle(layerId)?.refresh() ?? Promise.resolve();
    },
    /**
     * Frame the map on a layer's whole table, from the bounds its manifests
     * publish. What the "nothing in this view" note asks for, and the only
     * way out of an empty view when the table is somewhere else entirely.
     */
    zoomTo(layerId = state.activeId) {
      const extent = manager.handle(layerId)?.state?.extent;
      if (!extent || !options.map) return false;
      fitAreaBounds(options.map, [extent], { padding: 40, maxZoom: 14 });
      return true;
    },
    remove(layerId = state.activeId) {
      if (layerId) manager.remove(layerId);
    },

    destroy() {
      destroyed = true;
      resolving?.abort();
      offManager();
      for (const held of sessions.values()) held.off();
      sessions.clear();
      listeners.clear();
    },
  };
}
