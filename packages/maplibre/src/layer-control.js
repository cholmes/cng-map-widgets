// @cngeo/maplibre -- LayerControl: the layer panel.
//
// A MapLibre IControl that shows a LayerManager's stack and lets a person
// toggle, fade, reorder, remove, zoom to and add layers. The LayerManager is
// the truth; this is a view of it.
//
// The panel itself is opengeos' maplibre-gl-layer-control, adopted after
// experiments/e12-deck-bundle's Gate B (see layer-control-loader.js for why).
// What this module adds around it:
//   - an adapter, so every LayerSpec is one row and every action lands on the
//     LayerManager (layer-control-adapter.js);
//   - the --cng-* theme with dark mode (layer-control-theme.js);
//   - keyboard and screen-reader access (layer-control-a11y.js);
//   - an Add button that opens add-providers (add-providers.js);
//   - a line under a row when its layer has something to say: a style that
//     could not be loaded, an error.
//
// The upstream control is loaded lazily, so `onAdd` returns an empty element
// and fills it in; `control.ready` resolves when the panel is up.

import { loadLayerControl, ensureLayerControlCss } from './layer-control-loader.js';
import { injectLayerControlTheme } from './layer-control-theme.js';
import { attachPanelA11y } from './layer-control-a11y.js';
import { createControlAdapter, applyPanelOrder } from './layer-control-adapter.js';
import { fitAreaBounds, bboxesOf } from './fit-bounds.js';

const ROW = '.layer-control-item[data-layer-id]';

/**
 * The per-row "zoom to" icon. Static author-written markup -- nothing from a
 * layer or a remote document is interpolated into it, and the accessible name
 * is set separately, from the row's own name, with `aria-label`.
 */
const ZOOM_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><circle cx="7" cy="7" r="4"/><path d="M10 10l4 4"/></svg>';

export class LayerControl {
  /**
   * @param {Object} options
   * @param {import('./layer-manager.js').LayerManager} options.manager
   * @param {{ id: string, label: string, open: Function }[]} [options.addProviders] What the Add button offers.
   *   With none, there is no Add button.
   * @param {string} [options.basemapStyleUrl] The basemap's style URL. Its layers are then grouped under one
   *   "Background" row instead of listed individually.
   * @param {boolean} [options.collapsed] Start with the panel closed. Default false.
   */
  constructor(options = {}) {
    if (!options.manager) throw new TypeError('LayerControl needs a LayerManager: new LayerControl({ manager })');
    this._manager = options.manager;
    this._providers = options.addProviders ?? [];
    this._basemapStyleUrl = options.basemapStyleUrl;
    this._collapsed = options.collapsed ?? false;
    this._inner = null;
    this._cleanup = [];
    this._removed = false;
    /** True while the PANEL is telling us about a reorder, so we do not echo it back. */
    this._fromPanel = false;
    /** Resolves when the panel is on the map. */
    this.ready = Promise.resolve();
  }

  onAdd(map) {
    this._map = map;
    this._removed = false;
    // Each onAdd is its own generation: an `_init` still waiting for the
    // panel module when the control is removed AND added again (React's
    // StrictMode does exactly this) must not build a second panel.
    const generation = (this._generation = (this._generation ?? 0) + 1);
    const doc = map.getContainer().ownerDocument;
    this._container = doc.createElement('div');
    this._container.className = 'cng-layer-control';
    this.ready = this._init(map, doc, generation);
    // `ready` rejects if the panel cannot be loaded. For a caller who never
    // awaits it, say so on the console instead of as an unhandled rejection.
    this.ready.catch((err) => console.error('@cngeo/maplibre: the layer panel could not be loaded.', err));
    return this._container;
  }

  onRemove() {
    this._removed = true;
    this._generation = (this._generation ?? 0) + 1;
    for (const fn of this._cleanup.splice(0)) fn();
    this._inner?.onRemove?.();
    this._inner = null;
    this._container?.remove();
    this._popover?.remove();
    this._map = null;
  }

  /**
   * Change which basemap style the panel groups into one "Background" row.
   * Needed because a basemap switch (`BasemapControl`, the model's
   * `select()`) happens long after the panel was built with the OLD
   * style's url at construction (see `_init`, and line ~110 above) -- it
   * has no way to learn of a new one by itself. `createBasemapModel` calls
   * this when it was handed a `layerControl`.
   *
   * 0.18.3 has no setter of its own, but `basemapStyleUrl` is a plain public
   * field and `fetchBasemapStyle()` reads it at call time, replacing
   * `basemapLayerIds` only once the fetch and the parse have both succeeded
   * -- it touches nothing on failure. So a live update is: point the url at
   * the new style and call `fetchBasemapStyle()` by hand. A future version
   * with a real setter is used instead, and trusted to do that itself.
   *
   * `basemapLayerIds` is deliberately NOT cleared first. The `!basemapLayerIds`
   * guard that would make clearing necessary is in the panel's `onAdd`, which
   * has long since run; `fetchBasemapStyle()` itself has no such guard. Clearing
   * it meant a refetch that failed -- a blip, a CORS hiccup, a 503 -- left the
   * field `null` for the life of the page, and with it every one of the basemap
   * style's layers (71 for Positron) listed as its own panel row instead of
   * collapsing into "Background". Leaving the working ids in place keeps the
   * panel usable, and on failure the url is put back beside them so the pair
   * stays consistent: the panel is still describing the style it last read.
   * @param {string} url
   */
  setBasemapStyleUrl(url) {
    this._basemapStyleUrl = url;
    const inner = this._inner;
    if (!inner) return; // not built yet; the next `_init()` reads `this._basemapStyleUrl`
    if (typeof inner.setBasemapStyleUrl === 'function') {
      inner.setBasemapStyleUrl(url);
      return;
    }
    const previousUrl = inner.basemapStyleUrl;
    inner.basemapStyleUrl = url;
    // `fetchBasemapStyle()` is async and re-throws (after its own
    // `console.warn`) on a bad response. This method is called
    // fire-and-forget by `createBasemapModel`, so the rejection is handled
    // here or it escapes as an unhandled one -- and it is reported, not
    // swallowed: a panel whose Background row has stopped tracking the style
    // on the map is a thing a developer should be able to find out about.
    inner.fetchBasemapStyle?.()?.catch((err) => {
      if (this._inner !== inner) return; // a later add rebuilt the panel; not ours to revert
      inner.basemapStyleUrl = previousUrl ?? null;
      console.warn(`@cngeo/maplibre: the layer panel could not read the new basemap style (${url}); its Background row still describes ${previousUrl ?? 'no style'}.`, err);
    });
  }

  // --- internals -----------------------------------------------------------

  async _init(map, doc, generation) {
    const { LayerControl: Inner } = await loadLayerControl();
    if (this._removed || generation !== this._generation) return;
    ensureLayerControlCss(doc);
    injectLayerControlTheme(doc);

    const manager = this._manager;
    // The panel must forget a removed layer BEFORE it reacts to the removal
    // (see `_forget`), so the adapter's notifications pass through here.
    const adapter = createControlAdapter(manager);
    const subscribe = adapter.onLayerChange;
    adapter.onLayerChange = (callback) =>
      subscribe((event, id) => {
        if (event === 'remove') this._forget(id);
        callback(event, id);
      });
    this._inner = new Inner({
      collapsed: this._collapsed,
      ...(this._basemapStyleUrl ? { basemapStyleUrl: this._basemapStyleUrl } : {}),
      customLayerAdapters: [adapter],
      // Our style layers are shown through the adapter, one row per LayerSpec.
      excludeLayers: ['cng-layer-*'],
      onLayerReorder: (order) => {
        this._fromPanel = true;
        try {
          applyPanelOrder(manager, order);
        } finally {
          this._fromPanel = false;
        }
      },
    });
    this._container.appendChild(this._inner.onAdd(map));

    const root = map.getContainer();
    this._cleanup.push(
      attachPanelA11y({
        root,
        move: (id, direction) => this._moveFromKeyboard(id, direction),
        closeMenu: () => this._inner?.hideContextMenu?.(),
      }),
    );
    this._cleanup.push(
      manager.on('change', (event) => {
        if (event.type === 'move' && !this._fromPanel) this._syncPanelOrder();
        // `note` belongs here as much as the other three: a layer that
        // recounts what it is showing WITHOUT reading anything (a working
        // copy filtered locally) changes nothing but its note, and leaving
        // that out left the panel showing a count from before the filter,
        // beside a panel showing the one after it.
        if (event.type === 'ready' || event.type === 'error' || event.type === 'add' || event.type === 'note') {
          this._renderNotes(root);
          this._ensureZoomButtons(root, doc);
        }
      }),
    );
    // Rows are rebuilt by the panel at will; keep our additions in place.
    // The panel also decides its own row order when it rebuilds (it appends
    // layers as it hears of them), so the order is re-asserted after every
    // rebuild. `_syncPanelOrder` does nothing when the order already agrees,
    // which is what stops this from looping.
    const observer = new MutationObserver(() => {
      this._ensureAddButton(root, doc);
      if (!root.querySelector('.layer-control-item-dragging, .layer-control-drop-placeholder')) this._syncPanelOrder();
      this._renderNotes(root);
      this._ensureZoomButtons(root, doc);
    });
    // The PANEL, not the whole map container: everything this watches for --
    // the header the Add button goes in, the rows the notes and the order
    // belong to -- is inside it, while the map container also holds every
    // other control's status line (rewritten four to sixteen times a second
    // while a timeline plays, and none of it news here). 0.18.3 builds its
    // panel inside `onAdd`, so it is already there; a version that did not
    // would leave us watching the container, as before.
    const panel = this._inner?.panel ?? root.querySelector('.layer-control-panel') ?? root;
    observer.observe(panel, { childList: true, subtree: true });
    this._cleanup.push(() => observer.disconnect());
    this._ensureAddButton(root, doc);
    this._syncPanelOrder();
    this._renderNotes(root);
    this._ensureZoomButtons(root, doc);
  }

  /**
   * A layer was removed through the manager, not through the panel's own menu.
   * 0.18.3 remembers every layer id it has listed in a private `targetLayers`
   * and never prunes it; once that list names an id that is gone, the panel
   * stops auto-detecting, `excludeLayers` stops applying, and every raw
   * `cng-layer-*` style layer appears as a row of its own. Prune it. Guarded:
   * a version without the member needs no pruning.
   */
  _forget(id) {
    const targets = this._inner?.targetLayers;
    if (!Array.isArray(targets)) return;
    for (let i = targets.length - 1; i >= 0; i--) {
      if (targets[i] === id) targets.splice(i, 1);
    }
  }

  /**
   * Alt+Arrow on a row. The panel's own move (the one behind its context
   * menu) is used when present: it rebuilds the list and reports the new
   * order back through onLayerReorder. It is a private method of 0.18.3, so
   * fall back to moving in the manager and re-syncing the list.
   */
  _moveFromKeyboard(id, direction) {
    const inner = this._inner;
    const method = direction === 'up' ? 'moveLayerUp' : 'moveLayerDown';
    if (typeof inner?.[method] === 'function') return inner[method](id);
    const list = this._manager.list().map((e) => e.id);
    const at = list.indexOf(id);
    if (at !== -1) this._manager.move(id, at + (direction === 'up' ? 1 : -1));
  }

  /**
   * The manager's order changed from outside the panel (code called
   * `manager.move`). 0.18.3 has no public way to set the list order; it keeps
   * it as the key order of its private `state.layerStates`. Rewrite that and
   * rebuild -- guarded, so a future version that drops either simply leaves
   * the panel's order as it was until the next add or remove.
   */
  _syncPanelOrder() {
    const inner = this._inner;
    const states = inner?.state?.layerStates;
    if (!states || typeof inner.buildLayerItems !== 'function') return;
    const ours = this._manager.list().map((e) => e.id).reverse(); // top first
    const mine = new Set(ours);
    const ordered = {};
    if (states.Background) ordered.Background = states.Background;
    let next = 0;
    for (const id of Object.keys(states)) {
      if (id === 'Background') continue;
      // Slots held by our layers are refilled in the manager's order; anything
      // else the panel lists keeps its place.
      const use = mine.has(id) ? ours[next++] : id;
      if (states[use]) ordered[use] = states[use];
    }
    for (const id of ours) if (!(id in ordered) && states[id]) ordered[id] = states[id];
    if (Object.keys(ordered).join('\n') === Object.keys(states).join('\n')) return;
    inner.state.layerStates = ordered;
    inner.buildLayerItems();
  }

  _ensureAddButton(root, doc) {
    if (!this._providers.length) return;
    const header = root.querySelector('.layer-control-panel-header');
    if (!header || header.querySelector('.cng-layer-add-btn')) return;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'cng-layer-add-btn';
    button.textContent = '+ Add';
    button.setAttribute('aria-label', 'Add a layer');
    button.setAttribute('aria-expanded', 'false');
    header.appendChild(button);

    const popover = doc.createElement('div');
    popover.className = 'cng-layer-add-popover';
    popover.hidden = true;
    header.insertAdjacentElement('afterend', popover);
    this._popover = popover;

    const close = () => {
      popover.hidden = true;
      popover.replaceChildren();
      button.setAttribute('aria-expanded', 'false');
      button.focus();
    };
    const openProvider = (provider) => {
      popover.replaceChildren();
      provider.open({ manager: this._manager, map: this._map, anchor: popover, close });
    };
    button.addEventListener('click', () => {
      if (!popover.hidden) return close();
      popover.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      if (this._providers.length === 1) return openProvider(this._providers[0]);
      for (const provider of this._providers) {
        const choice = doc.createElement('button');
        choice.type = 'button';
        choice.textContent = provider.label;
        choice.addEventListener('click', () => openProvider(provider));
        popover.appendChild(choice);
      }
      popover.querySelector('button')?.focus();
    });
  }

  /**
   * A "zoom to" button on every row, for the layer that knows where it is.
   *
   * The panel's own context menu has a zoom item, but it is behind a
   * right-click (or Shift+F10) and most people never find it; for a stack of
   * imagery scenes, "show me that one" is the commonest thing to want. So it
   * is also here, in the row, one click away.
   *
   * Idempotent, and called again after every rebuild of the rows -- the panel
   * rebuilds them whenever anything changes, and a rebuilt row is a new
   * element with none of our additions on it. It reads `manager.get(id).bbox`
   * each time, so a layer whose extent is unknown keeps no dead button.
   */
  _ensureZoomButtons(root, doc) {
    for (const row of root.querySelectorAll(ROW)) {
      const id = row.dataset.layerId;
      const boxes = bboxesOf(this._manager.get(id)?.bbox);
      let button = row.querySelector(':scope .cng-layer-zoom-btn');
      if (!boxes.length) {
        // A layer with no declared extent (a geojson fetched by URL, a
        // timeline) has nowhere to zoom to. No button rather than a dead one.
        button?.remove();
        continue;
      }
      if (!button) {
        button = doc.createElement('button');
        button.type = 'button';
        button.className = 'cng-layer-zoom-btn';
        button.innerHTML = ZOOM_ICON; // static markup; see ZOOM_ICON
        button.addEventListener('click', (event) => {
          // The row itself toggles the layer in some versions; this click is
          // ours alone.
          event.stopPropagation();
          event.preventDefault();
          const map = this._map;
          const current = bboxesOf(this._manager.get(row.dataset.layerId)?.bbox);
          if (map && current.length) fitAreaBounds(map, current, { padding: 40 });
        });
        (row.querySelector(':scope > .layer-control-row') ?? row).appendChild(button);
      }
      const name = row.querySelector('.layer-control-name')?.textContent?.trim() || id;
      const label = `Zoom to ${name}`;
      if (button.getAttribute('aria-label') !== label) {
        button.setAttribute('aria-label', label);
        button.title = label;
      }
    }
  }

  /** A line under a row whose layer has a note or an error. */
  _renderNotes(root) {
    for (const row of root.querySelectorAll(ROW)) {
      const entry = this._manager.get(row.dataset.layerId);
      const text = entry?.status === 'error' ? entry.error?.message : entry?.status === 'loading' ? 'Loading…' : entry?.note;
      let note = row.querySelector(':scope > .cng-layer-note');
      if (!text) {
        note?.remove();
        continue;
      }
      if (!note) {
        note = row.ownerDocument.createElement('div');
        note.className = 'cng-layer-note';
        row.appendChild(note);
      }
      const status = entry.status === 'error' ? 'error' : 'note';
      if (note.textContent !== text) note.textContent = text;
      if (note.dataset.status !== status) note.dataset.status = status;
    }
  }
}
