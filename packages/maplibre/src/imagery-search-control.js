// @cngeo/maplibre -- ImagerySearchControl: find imagery scenes and add them to
// the map.
//
// A MapLibre IControl: a panel with where to search (this view, or an area the
// host supplies), a date range, the property filters the collection offers,
// an order, and result cards; and, on the map, the footprints of what was
// found. Hovering a card highlights its footprint and the reverse. "Add to
// map" hands the scene to the LayerManager as an ordinary `cog` layer.
//
// It is a view of `createImagerySearchModel` (imagery-search-model.js), which
// holds all the state and has no DOM. The search itself is injected -- an
// `ImagerySearch` from `@cngeo/stac` -- because this package does not import
// that one.
//
// Every string that comes from a remote document (a title, an id, a property,
// an error message) reaches the DOM through `textContent`; a thumbnail becomes
// an `src` only when it is http(s).

import { createImagerySearchModel, footprintsGeoJson, areaFromBounds, statusOf, defaultTimeWindow } from './imagery-search-model.js';
import { attributionHtml } from './layer-attribution.js';
import { TOKENS_LIGHT, TOKENS_DARK } from './layer-control-theme.js';

// The ids the FIRST panel on a map uses. A second one derives its own from
// them (see the constructor): one source and one set of layers cannot be
// shared by two panels.
export const FOOTPRINTS_SOURCE = 'cng-layer-imagery-footprints';
export const FOOTPRINTS_FILL = 'cng-layer-imagery-footprints--fill';
export const FOOTPRINTS_LINE = 'cng-layer-imagery-footprints--line';

/** How many panels have been constructed: what makes the ids above unique per instance. */
let instances = 0;

const CSS = `
/* The tokens' defaults, at ZERO specificity: a host overrides one by
   declaring it on this panel's own class -- \`.cng-imagery-search { --cng-focus: … }\`
   -- and that wins however the stylesheets are ordered. */
:where(.cng-imagery-search) {${TOKENS_LIGHT} }
@media (prefers-color-scheme: dark) { :where(.cng-imagery-search) {${TOKENS_DARK} } }
.cng-imagery-search {
  color-scheme: light dark; font: 13px/1.4 system-ui, sans-serif; color: var(--cng-ink); background: var(--cng-bg);
  width: 300px; max-width: calc(100vw - 20px); border-radius: 4px; box-shadow: 0 0 0 1px var(--cng-border), 0 2px 10px var(--cng-shadow);
  display: flex; flex-direction: column; max-height: 78vh; /* then set from the map's own height; see _fit() */
}
.cng-imagery-search * { box-sizing: border-box; }
.cng-is-header { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--cng-border); }
.cng-is-header h3 { flex: 1; margin: 0; font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cng-is-toggle { border: 0; background: none; color: var(--cng-meta); cursor: pointer; font: inherit; padding: 2px 6px; border-radius: 3px; }
.cng-is-toggle:hover { color: var(--cng-ink); }
.cng-imagery-search.is-collapsed .cng-is-body { display: none; }
.cng-imagery-search.is-collapsed .cng-is-header { border-bottom: 0; }
.cng-is-body { display: flex; flex-direction: column; min-height: 0; }
/* The form, status and credit keep their height; only the results list gives way and scrolls. */
.cng-is-header, .cng-is-form, .cng-is-status, .cng-is-credit { flex: none; }
.cng-is-form { padding: 8px 10px; display: grid; gap: 6px; border-bottom: 1px solid var(--cng-border); }
.cng-is-form fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.cng-is-filters { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.cng-is-filters:empty { display: none; }
.cng-is-filters > .is-wide { grid-column: 1 / -1; }
.cng-is-form legend, .cng-is-label { padding: 0; font-size: 11px; color: var(--cng-meta); }
.cng-is-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.cng-is-row > label { display: flex; align-items: center; gap: 4px; }
.cng-is-field { display: grid; gap: 2px; flex: 1; min-width: 0; }
.cng-is-form input[type="date"], .cng-is-form input[type="number"], .cng-is-form input[type="text"], .cng-is-form select {
  font: inherit; color: var(--cng-ink); background: var(--cng-bg); border: 1px solid var(--cng-border); border-radius: 3px; padding: 3px 5px; width: 100%; min-width: 0;
}
.cng-imagery-search :focus-visible { outline: 2px solid var(--cng-focus); outline-offset: 1px; }
.cng-is-actions { display: flex; gap: 6px; }
.cng-is-btn { font: inherit; border: 1px solid var(--cng-border); background: var(--cng-bg); color: var(--cng-ink); border-radius: 3px; padding: 4px 10px; cursor: pointer; }
/* "Added" / "Adding…" stays FOCUSABLE (it is aria-disabled, not disabled: a
   disabled button drops focus to <body> under the person's hand), so the
   disabled look follows that instead. */
.cng-is-btn:disabled, .cng-is-btn[aria-disabled="true"] { color: var(--cng-meta); cursor: default; }
.cng-is-btn.is-primary { background: var(--cng-focus); border-color: var(--cng-focus); color: var(--cng-on-focus); }
.cng-is-status { padding: 6px 10px; color: var(--cng-meta); font-size: 12px; }
.cng-is-status.is-error { color: var(--cng-error); background: var(--cng-error-bg); }
.cng-is-status.is-error .cng-is-plan { display: none; }
.cng-is-status details { margin-top: 2px; }
.cng-is-status summary { cursor: pointer; }
.cng-is-status ol { margin: 4px 0 0; padding-left: 18px; }
.cng-is-results { list-style: none; margin: 0; padding: 0; overflow-y: auto; min-height: 0; }
.cng-is-card { display: grid; grid-template-columns: 64px 1fr; gap: 8px; padding: 8px 10px; border-top: 1px solid var(--cng-border); }
.cng-is-card.is-hovered { background: var(--cng-selected-bg); }
.cng-is-thumb { width: 64px; height: 64px; border-radius: 3px; background: var(--cng-badge-bg); object-fit: cover; display: block; }
.cng-is-card-main { min-width: 0; display: grid; gap: 2px; align-content: start; }
.cng-is-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cng-is-meta { color: var(--cng-meta); font-size: 12px; overflow-wrap: anywhere; }
.cng-is-card .cng-is-btn { justify-self: start; margin-top: 2px; padding: 2px 8px; }
.cng-is-card-error { color: var(--cng-error); font-size: 12px; }
.cng-is-credit { padding: 6px 10px; border-top: 1px solid var(--cng-border); color: var(--cng-meta); font-size: 11px; }
.cng-is-credit a { color: inherit; }
`;

function injectCss(doc) {
  if (!doc || doc.getElementById('cng-imagery-search-css')) return;
  const style = doc.createElement('style');
  style.id = 'cng-imagery-search-css';
  style.textContent = CSS;
  doc.head.appendChild(style);
}

const isHttp = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);
const dayOf = (iso) => (typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : null);

/** A scene's date as text: one day, or the span it covers. */
function sceneDate(scene) {
  const at = dayOf(scene.datetime);
  if (at) return at;
  const from = dayOf(scene.start);
  const to = dayOf(scene.end);
  if (from && to && from !== to) return `${from} – ${to}`;
  return from ?? to ?? '';
}

function formatValue(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  return String(value);
}

export class ImagerySearchControl {
  /**
   * @param {Object} options
   * @param {object} options.search   An `ImagerySearch` (`@cngeo/stac`).
   * @param {object} [options.profile]  Its profile. Default `search.profile`.
   * @param {import('./layer-manager.js').LayerManager} options.manager  Where an added scene goes.
   * @param {() => (import('@cngeo/spec').Area|null)} [options.area]  The host's selected area, read at search
   *   time. With it, the panel offers "Selected area" beside "This view".
   * @param {{ start?: string, end?: string }} [options.time]  Initial dates, `YYYY-MM-DD`.
   * @param {number} [options.limit]   Most scenes to show. Default 200.
   * @param {boolean} [options.collapsed]  Start closed. Default false.
   * @param {string} [options.footprintColor]  Default `#e8590c`.
   */
  constructor(options = {}) {
    if (!options.search || !options.manager) throw new TypeError('ImagerySearchControl needs a search and a LayerManager: new ImagerySearchControl({ search, manager })');
    this._options = options;
    this._manager = options.manager;
    this._color = options.footprintColor ?? '#e8590c';
    this._collapsed = options.collapsed ?? false;
    this._mode = 'view';
    // Two panels of this kind on one map would otherwise share one source,
    // one pair of layers and one `setTopLayers` owner, and each would wipe
    // out the other's footprints. The first keeps exactly the exported ids
    // (the docs and the verifiers name them); each later one is suffixed.
    const suffix = ++instances === 1 ? '' : `-${instances}`;
    this._ids = { source: `${FOOTPRINTS_SOURCE}${suffix}`, fill: `${FOOTPRINTS_FILL}${suffix}`, line: `${FOOTPRINTS_LINE}${suffix}` };
    /** The model; its `state` is the truth this panel shows. Replaced if the control is removed and added again. */
    this.model = this._newModel();
    this._cleanup = [];
    this._rendered = { scenes: null, profile: null, status: null, plan: undefined };
    this._hoverFromMap = false;
  }

  _newModel() {
    const o = this._options;
    return createImagerySearchModel({ search: o.search, profile: o.profile, manager: o.manager, limit: o.limit });
  }

  getDefaultPosition() {
    return 'top-left';
  }

  onAdd(map) {
    this._map = map;
    const doc = map.getContainer().ownerDocument;
    this._doc = doc;
    injectCss(doc);
    // `onRemove` destroys the model. A control that is added again -- which
    // React wrappers do to one instance (mount, unmount, mount) -- needs a
    // live one, or it is a panel that renders nothing and searches forever.
    if (this.model.destroyed) this.model = this._newModel();
    this._rendered = { scenes: null, profile: null, status: null, plan: undefined };
    this._drawn = null;
    this._notice = null;
    const root = (this._root = this._el('div', 'maplibregl-ctrl cng-imagery-search'));
    if (this._collapsed) root.classList.add('is-collapsed');

    // --- header -----------------------------------------------------------
    const header = this._el('div', 'cng-is-header');
    this._title = this._el('h3', '', '');
    const toggle = this._el('button', 'cng-is-toggle', this._collapsed ? 'Show' : 'Hide');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!this._collapsed));
    toggle.addEventListener('click', () => {
      const collapsed = root.classList.toggle('is-collapsed');
      toggle.textContent = collapsed ? 'Show' : 'Hide';
      toggle.setAttribute('aria-expanded', String(!collapsed));
    });
    header.append(this._title, toggle);

    // --- form ---------------------------------------------------------------
    const form = (this._form = this._el('form', 'cng-is-form'));
    form.setAttribute('aria-label', 'Imagery search');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.search();
    });

    if (typeof this._options.area === 'function') {
      const where = this._el('fieldset');
      where.append(this._el('legend', '', 'Search'));
      const row = this._el('div', 'cng-is-row');
      for (const [value, text] of [['view', 'This view'], ['selected', 'Selected area']]) {
        const label = this._el('label');
        const radio = this._el('input');
        radio.type = 'radio';
        radio.name = 'cng-is-where';
        radio.value = value;
        radio.checked = value === this._mode;
        radio.addEventListener('change', () => (this._mode = value));
        label.append(radio, doc.createTextNode(text));
        row.append(label);
      }
      where.append(row);
      form.append(where);
    }

    // Dates the host gave; else, for a partitioned archive, its last 30 days
    // (a search with no dates has to plan every part of it); `time: null`
    // for none at all. The person can clear or change them.
    const time = this._options.time === undefined ? defaultTimeWindow(this.model.state.profile) : this._options.time;
    const dates = this._el('div', 'cng-is-row');
    this._from = this._dateField(dates, 'From', time?.start);
    this._to = this._dateField(dates, 'To', time?.end);
    form.append(dates);

    this._filters = this._el('div', 'cng-is-filters');
    form.append(this._filters);

    const sortField = this._el('label', 'cng-is-field');
    sortField.append(this._el('span', 'cng-is-label', 'Order'));
    this._sort = this._el('select');
    this._sort.dataset.cngField = 'sort'; // so focus survives a rebuild of its options
    this._sort.addEventListener('change', () => this.model.setSort(JSON.parse(this._sort.value)));
    sortField.append(this._sort);
    form.append(sortField);

    const actions = this._el('div', 'cng-is-actions');
    this._go = this._el('button', 'cng-is-btn is-primary', 'Search');
    this._go.type = 'submit';
    this._stop = this._el('button', 'cng-is-btn', 'Stop');
    this._stop.type = 'button';
    this._stop.hidden = true;
    this._stop.addEventListener('click', () => this.model.cancel());
    actions.append(this._go, this._stop);
    form.append(actions);

    // --- status, results, credit ------------------------------------------------
    // Three parts, so that each changes only when it has something new:
    //   the LINE is the announced one (a live region), and is written only
    //     when its words change -- not on every hover;
    //   PROGRESS ticks many times a second while reading and is not announced;
    //   the PLAN narration is a <details> that stays put, so it stays open.
    this._status = this._el('div', 'cng-is-status');
    this._statusLine = this._el('div', 'cng-is-status-line');
    this._statusLine.setAttribute('role', 'status');
    this._statusLine.setAttribute('aria-live', 'polite');
    this._progress = this._el('div', 'cng-is-progress');
    this._progress.setAttribute('aria-hidden', 'true');
    this._plan = this._el('details', 'cng-is-plan');
    this._planSummary = this._el('summary');
    this._planStages = this._el('ol');
    this._plan.append(this._planSummary, this._planStages);
    this._plan.hidden = true;
    this._status.append(this._statusLine, this._progress, this._plan);
    this._results = this._el('ul', 'cng-is-results');
    this._results.setAttribute('aria-label', 'Scenes found');
    this._credit = this._el('div', 'cng-is-credit');

    const body = this._el('div', 'cng-is-body');
    body.append(form, this._status, this._results, this._credit);
    root.append(header, body);

    // --- wiring -------------------------------------------------------------------
    // Hover and focus are delegated to the LIST, not bound per card: cards are
    // kept across batches now (see `_renderCards`), but one that is replaced
    // or moved would lose its own listeners, and a listener on the list
    // survives every rebuild.
    const cardOf = (node) => node?.closest?.('.cng-is-card')?.dataset.sceneId ?? null;
    const leaves = (event) => !this._results.contains(event.relatedTarget);
    this._results.addEventListener('pointerover', (event) => this.model.hover(cardOf(event.target)));
    this._results.addEventListener('pointerout', (event) => {
      if (leaves(event)) this.model.hover(null);
    });
    this._results.addEventListener('focusin', (event) => this.model.hover(cardOf(event.target)));
    this._results.addEventListener('focusout', (event) => {
      if (leaves(event)) this.model.hover(null);
    });
    this._cleanup.push(this.model.on('change', () => this._render()));
    this._onMove = (event) => {
      const id = event.features?.[0]?.properties?.id ?? null;
      this._hoverFromMap = true;
      this.model.hover(id);
      this._hoverFromMap = false;
    };
    this._onLeave = () => this.model.hover(null);
    this._onStyle = () => this._syncFootprints();
    // The panel is as tall as the MAP allows, not the window: a map in a
    // small box would otherwise have a panel hanging out of it.
    this._fit = () => {
      const height = map.getContainer().clientHeight;
      if (height > 0) root.style.maxHeight = `${Math.max(220, height - 20)}px`;
    };
    map.on('mousemove', this._ids.fill, this._onMove);
    map.on('mouseleave', this._ids.fill, this._onLeave);
    // After `map.setStyle()` the source and layers are gone. `style.load` is
    // when they can go back; `idle` catches the case where they could not be
    // added at that moment. (`styledata` alone is not enough: every one of
    // them during a style load arrives before the style can take a layer.)
    map.on('style.load', this._onStyle);
    map.on('idle', this._onStyle);
    map.on('resize', this._fit);
    this._fit();
    this._cleanup.push(() => {
      map.off('mousemove', this._ids.fill, this._onMove);
      map.off('mouseleave', this._ids.fill, this._onLeave);
      map.off('style.load', this._onStyle);
      map.off('idle', this._onStyle);
      map.off('resize', this._fit);
    });
    this._render();
    // Resolve the dataset and settle the profile while the person is still
    // reading the panel, and -- for a partitioned archive -- prefetch the
    // footer(s) the panel's own date window will need, so the first real
    // search pays for row reads only. A failure here is reported by the
    // search that follows.
    this.ready = this.model.warm({ time: this._timeFromFields() }).catch(() => {});
    return root;
  }

  onRemove() {
    for (const off of this._cleanup.splice(0)) off();
    this.model.destroy();
    const map = this._map;
    if (map) {
      this._manager.setTopLayers?.([], this._ids.source);
      for (const id of [this._ids.line, this._ids.fill]) if (map.getLayer?.(id)) map.removeLayer(id);
      if (map.getSource?.(this._ids.source)) map.removeSource(this._ids.source);
    }
    this._root?.remove();
    this._map = null;
  }

  /**
   * Run a search with what the panel shows now. Returns when it has finished.
   * @returns {Promise<void>}
   */
  async search() {
    const map = this._map;
    if (!map) return;
    let area = null;
    if (this._mode === 'selected') {
      area = this._options.area?.() ?? null;
      if (!area) {
        this._notice = 'No area is selected. Select one, or search this view.';
        this._render();
        return;
      }
    } else {
      const b = map.getBounds();
      area = areaFromBounds([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
    }
    this._notice = null;
    this.model.setArea(area);
    this.model.setTime(this._timeFromFields());
    await this.model.run();
  }

  /** The `From`/`To` date fields as `{ start?, end? }` ISO strings. Dates are whole days, and "to" is
   * inclusive: the window ends at the next midnight. Shared by `search()` and the warming below, so
   * `warm()` is always asked to prepare the exact window a search would use right now. */
  _timeFromFields() {
    const start = this._from.value ? `${this._from.value}T00:00:00Z` : undefined;
    const endMs = this._to.value ? Date.parse(`${this._to.value}T00:00:00Z`) : NaN;
    return { start, end: Number.isFinite(endMs) ? new Date(endMs + 86_400_000).toISOString() : undefined };
  }

  /** Re-warm the search for the panel's current dates: prefetches the footer(s) that window's first
   * real search will need (recipe 7's "warm() reads the footer for the window the first search will
   * use"). Never thrown at: a stale/failed warm is the model's problem, not this caller's. */
  _warm() {
    this.model.warm({ time: this._timeFromFields() }).catch(() => {});
  }

  // --- building blocks --------------------------------------------------------------

  _el(tag, className = '', text) {
    const node = this._doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  _dateField(parent, label, value) {
    const field = this._el('label', 'cng-is-field');
    field.append(this._el('span', 'cng-is-label', label));
    const input = this._el('input');
    input.type = 'date';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) input.value = value;
    // Re-warm for the new window on every date change: cheap (a repeat or
    // in-flight warm is shared/deduped, not repeated -- ImagerySearch.warm()'s
    // own doc comment) and never blocks or races an actual search, which
    // still runs its own full plan regardless of what warming has or hasn't
    // finished.
    input.addEventListener('change', () => this._warm());
    field.append(input);
    parent.append(field);
    return input;
  }

  _numberInput(label, value, onChange, field) {
    const input = this._el('input');
    input.type = 'number';
    input.step = 'any';
    input.placeholder = 'any';
    input.setAttribute('aria-label', label);
    // Which field this is, so focus and the caret can be put back on it after
    // a rebuild (see `_focusMemo`).
    if (field) input.dataset.cngField = field;
    if (value !== undefined && value !== null) input.value = String(value);
    input.addEventListener('input', () => onChange(input.value));
    return input;
  }

  /**
   * What the form in the panel's head says, as a string. Two profiles with
   * the same one draw the same filter grid and the same order menu -- which
   * is the usual case when `warm()` settles the profile, and the reason the
   * grid is not rebuilt then (it would take the caret with it).
   */
  _formKey(profile) {
    return JSON.stringify((profile?.filters ?? []).map((f) => [f.column, f.label, f.kind, f.values ?? null]));
  }

  /** The panel's heading and its credit: cheap, and safe to write at any time. */
  _renderProfileText(profile) {
    const title = profile?.title ?? profile?.id ?? 'Imagery';
    if (this._title.textContent !== title) this._title.textContent = title;
    const credit = attributionHtml(profile?.attribution); // escaped, http(s) links only
    if (this._credit.innerHTML !== credit) this._credit.innerHTML = credit;
    this._credit.hidden = !this._credit.textContent;
  }

  /** The field focus is in, and where its caret is, as something a rebuild can put back. */
  _focusMemo() {
    const active = this._doc.activeElement;
    const field = active?.dataset?.cngField;
    if (!field || !this._form?.contains(active)) return null;
    const memo = { field };
    // A number or date input throws on `selectionStart`; a text one does not.
    try {
      memo.start = active.selectionStart;
      memo.end = active.selectionEnd;
    } catch {
      /* no caret to remember */
    }
    return memo;
  }

  _restoreFocus(memo) {
    if (!memo) return;
    const el = this._form.querySelector(`[data-cng-field="${CSS.escape(memo.field)}"]`);
    if (!el) return; // the field is gone: the profile really did change shape
    el.focus();
    if (memo.start === null || memo.start === undefined) return;
    try {
      el.setSelectionRange(memo.start, memo.end);
    } catch {
      /* nothing to put back */
    }
  }

  /** The filter inputs and the order menu, from the profile. Rebuilt only when the profile's form really changes. */
  _renderProfile(profile) {
    this._renderProfileText(profile);
    const memo = this._focusMemo();
    const values = this.model.state.filters;
    this._filters.replaceChildren();
    const orders = [
      ['Newest first', { by: 'datetime', order: 'desc' }],
      ['Oldest first', { by: 'datetime', order: 'asc' }],
    ];
    for (const filter of profile?.filters ?? []) {
      const field = this._el('div', 'cng-is-field');
      const set = (value) => this.model.setFilter(filter.column, value);
      if (filter.kind === 'range') {
        field.classList.add('is-wide');
        field.append(this._el('span', 'cng-is-label', filter.label));
        const row = this._el('div', 'cng-is-row');
        const current = () => this.model.state.filters[filter.column] ?? {};
        const min = this._numberInput(`${filter.label}, from`, values[filter.column]?.min, (v) => set({ ...current(), min: v }), `${filter.column}:min`);
        const max = this._numberInput(`${filter.label}, to`, values[filter.column]?.max, (v) => set({ ...current(), max: v }), `${filter.column}:max`);
        min.style.flex = max.style.flex = '1';
        row.append(min, this._doc.createTextNode('–'), max);
        field.append(row);
      } else if (filter.kind === 'enum' && Array.isArray(filter.values) && filter.values.length) {
        const label = this._el('label', 'cng-is-field');
        label.append(this._el('span', 'cng-is-label', filter.label));
        const select = this._el('select');
        select.dataset.cngField = filter.column;
        select.append(new this._doc.defaultView.Option('Any', ''));
        for (const v of filter.values) select.append(new this._doc.defaultView.Option(String(v), String(v)));
        select.value = values[filter.column] === undefined ? '' : String(values[filter.column]);
        select.addEventListener('change', () => set(select.value));
        label.append(select);
        field.append(label);
      } else if (filter.kind === 'enum') {
        const label = this._el('label', 'cng-is-field');
        label.append(this._el('span', 'cng-is-label', filter.label));
        const input = this._el('input');
        input.type = 'text';
        input.placeholder = 'any';
        input.dataset.cngField = filter.column;
        if (typeof values[filter.column] === 'string') input.value = values[filter.column];
        input.addEventListener('input', () => set(input.value.trim()));
        label.append(input);
        field.append(label);
      } else {
        const bound = filter.kind === 'min' ? 'at least' : 'at most';
        const label = this._el('label', 'cng-is-field');
        label.append(this._el('span', 'cng-is-label', `${filter.label}, ${bound}`));
        label.append(this._numberInput(`${filter.label}, ${bound}`, values[filter.column], set, filter.column));
        field.append(label);
        orders.push([`${filter.kind === 'min' ? 'Highest' : 'Lowest'} ${filter.label.toLowerCase()}`, { by: filter.column, order: filter.kind === 'min' ? 'desc' : 'asc' }]);
      }
      this._filters.append(field);
    }
    this._sort.replaceChildren();
    const chosen = JSON.stringify(this.model.state.sort);
    for (const [text, sort] of orders) {
      const option = new this._doc.defaultView.Option(text, JSON.stringify(sort));
      option.selected = JSON.stringify(sort) === chosen;
      this._sort.append(option);
    }
    // The grid and the menu are new elements; put the person back where they were.
    this._restoreFocus(memo);
  }

  /**
   * Write what `statusOf` says, touching only what changed. This runs on
   * every change of the model -- every hover -- and it used to rebuild the
   * lot: an open narration snapped shut, and a screen reader was handed the
   * same sentence again each time the pointer moved.
   */
  _renderStatus(state) {
    // An add error whose scene is no longer a card has nowhere on a card to
    // be painted (the list moved on while the add was in flight). It is said
    // here instead, named, rather than dropped: the button went "Adding…"
    // and back to "Add to map" with no word anywhere.
    // A notice the panel itself has to give ("No area is selected") is more
    // immediate than an add that failed a moment ago, and wins.
    const orphan = this._notice ? null : this._orphanError(state);
    const said = orphan ? { ...statusOf(state, this._notice), line: `${orphan.title}: could not be added: ${orphan.error?.message ?? orphan.error}`, tone: 'error' } : statusOf(state, this._notice);
    const was = this._rendered.status;
    if (!was || was.line !== said.line) this._statusLine.textContent = said.line;
    if (!was || was.tone !== said.tone) this._status.classList.toggle('is-error', said.tone === 'error');
    if (!was || was.progress !== said.progress) {
      this._progress.textContent = said.progress;
      this._progress.hidden = !said.progress;
    }
    // The narration is rebuilt only for a different plan; the <details>
    // element itself is never replaced, so it stays open if it was opened.
    if (this._rendered.plan !== said.plan) {
      this._rendered.plan = said.plan;
      this._plan.hidden = !said.plan;
      this._planSummary.textContent = said.summary;
      this._planStages.replaceChildren(...said.stages.map((text) => this._el('li', '', text)));
      this._planStages.hidden = said.stages.length === 0;
    }
    this._rendered.status = said;
    this._go.textContent = state.status === 'error' ? 'Try again' : 'Search';
    this._stop.hidden = state.status !== 'searching';
  }

  /** An add error for a scene that is not one of the cards on screen. */
  _orphanError(state) {
    const error = state.addError;
    if (!error) return null;
    return state.scenes.some((s) => s.id === error.id) ? null : error;
  }

  _buildCard(scene, filters) {
    const card = this._el('li', 'cng-is-card');
    card.dataset.sceneId = scene.id;
    const thumb = isHttp(scene.thumbnail) ? this._el('img', 'cng-is-thumb') : this._el('div', 'cng-is-thumb');
    if (thumb.tagName === 'IMG') {
      thumb.loading = 'lazy';
      thumb.decoding = 'async';
      thumb.alt = '';
      thumb.referrerPolicy = 'no-referrer';
      thumb.src = scene.thumbnail;
    }
    const main = this._el('div', 'cng-is-card-main');
    const title = typeof scene.properties?.title === 'string' && scene.properties.title ? scene.properties.title : scene.id;
    const heading = this._el('div', 'cng-is-title', title);
    heading.title = scene.id;
    main.append(heading);
    const facts = [sceneDate(scene)];
    for (const filter of filters) {
      const value = scene.properties?.[filter.column];
      if (value !== undefined && value !== null && value !== '') facts.push(`${filter.label}: ${formatValue(value)}`);
    }
    main.append(this._el('div', 'cng-is-meta', facts.filter(Boolean).join(' · ')));
    const add = this._el('button', 'cng-is-btn');
    add.type = 'button';
    add.dataset.role = 'add';
    // Fifty buttons all called "Add to map" say nothing in a screen reader's
    // list of them; each is named after its scene. `_patchCards` keeps that
    // name in step with the visible label.
    add.dataset.title = title;
    add.addEventListener('click', () => {
      // aria-disabled, not disabled (the button keeps focus), so the click
      // still arrives: ignore it. The model refuses a second add too.
      if (add.getAttribute('aria-disabled') === 'true') return;
      this.model.add(scene.id);
    });
    main.append(add);
    main.append(this._el('div', 'cng-is-card-error'));
    card.append(thumb, main);
    return card;
  }

  /**
   * The cards for what was found, reconciled by scene id: a card already on
   * screen is kept, moved at most. Replacing the lot on every arriving batch
   * threw a keyboard user on a card's button out to <body>, and a card that
   * is a new element never gets `mouseenter` under a motionless pointer, so
   * the hovered footprint went stale. Hover and focus are delegated to the
   * list (see `onAdd`), so a kept card needs no listeners of its own.
   */
  _renderCards(state) {
    const filters = state.profile?.filters ?? [];
    const have = new Map();
    for (const card of this._results.children) have.set(card.dataset.sceneId, card);
    const wanted = state.scenes.map((scene) => {
      const card = have.get(scene.id);
      have.delete(scene.id);
      return card ?? this._buildCard(scene, filters);
    });
    for (const card of have.values()) card.remove(); // no longer found
    // Insert or move only what is out of place.
    for (let i = 0; i < wanted.length; i++) {
      const at = this._results.children[i];
      if (at !== wanted[i]) this._results.insertBefore(wanted[i], at ?? null);
    }
  }

  /**
   * Scroll a card into view inside the LIST. `scrollIntoView` scrolls every
   * scrollable ancestor, the host's own page included.
   */
  _scrollIntoList(card) {
    const list = this._results;
    const top = card.offsetTop - list.offsetTop;
    const bottom = top + card.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  /** What changes without the list changing: the hovered card, and each card's button. */
  _patchCards(state) {
    for (const card of this._results.children) {
      const id = card.dataset.sceneId;
      const hovered = id === state.hovered;
      if (hovered && !card.classList.contains('is-hovered') && this._hoverFromMap) this._scrollIntoList(card);
      card.classList.toggle('is-hovered', hovered);
      const button = card.querySelector('[data-role="add"]');
      const added = state.added.has(id);
      const adding = state.adding.has(id);
      const title = button.dataset.title ?? id;
      // `adding` first: a layer the manager has only started loading is
      // already in its list, and "Added" would be ahead of itself.
      button.textContent = adding ? 'Adding…' : added ? 'Added' : 'Add to map';
      // Named after its scene, in step with the label above.
      button.setAttribute('aria-label', adding ? `Adding ${title}…` : added ? `Added ${title}` : `Add ${title} to map`);
      // Focusable throughout: `disabled` on the button under the person's
      // hand throws focus to <body> the moment they click it.
      if (added || adding) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
      const error = state.addError?.id === id ? state.addError.error : null;
      card.querySelector('.cng-is-card-error').textContent = error ? `Could not add: ${error.message ?? error}` : '';
    }
  }

  _render() {
    if (!this._root) return;
    const state = this.model.state;
    if (this._rendered.profile !== state.profile) {
      const before = this._rendered.profile;
      this._rendered.profile = state.profile;
      // `warm()` replaces the profile with a settled object whose filters and
      // orders are, usually, exactly the ones already on screen. Rebuilding
      // the grid then took focus and the caret away from whoever was typing
      // in it, seconds after the panel opened, for nothing.
      // `before` is null until the first render: that one always builds.
      if (!before || this._formKey(before) !== this._formKey(state.profile)) this._renderProfile(state.profile);
      else this._renderProfileText(state.profile);
    }
    this._renderStatus(state);
    if (this._rendered.scenes !== state.scenes) {
      this._rendered.scenes = state.scenes;
      this._renderCards(state);
    }
    this._patchCards(state);
    this._syncFootprints();
  }

  /**
   * Keep the footprints on the map and current. Runs on every change of the
   * model, and on `style.load` and `idle`, so it survives `map.setStyle()`;
   * it only touches the map when the data changed or the layers are missing.
   *
   * There is no "is the style ready?" test here on purpose. An earlier one
   * (`isStyleLoaded()`) is false at every event during a style load, so after
   * `setStyle()` the footprints simply never came back. MapLibre itself knows
   * whether it can take a source right now: it throws if not, and the next
   * `idle` tries again.
   */
  _syncFootprints() {
    const map = this._map;
    if (!map) return;
    try {
      this._placeFootprints(map);
    } catch {
      this._drawn = null; // not now; `style.load` or `idle` will call again
    }
  }

  _placeFootprints(map) {
    const state = this.model.state;
    const key = `${state.hovered ?? ''}`;
    const stale = this._drawn?.scenes !== state.scenes || this._drawn?.hovered !== key;
    let source = map.getSource(this._ids.source);
    if (!source) {
      map.addSource(this._ids.source, { type: 'geojson', data: footprintsGeoJson(state.scenes, state.hovered) });
      this._drawn = { scenes: state.scenes, hovered: key };
      source = map.getSource(this._ids.source);
    } else if (stale) {
      source.setData(footprintsGeoJson(state.scenes, state.hovered));
      this._drawn = { scenes: state.scenes, hovered: key };
    }
    if (map.getLayer(this._ids.fill) && map.getLayer(this._ids.line)) return;
    const anchor = this._manager.anchor?.();
    const before = anchor && map.getLayer(anchor) ? anchor : undefined;
    const hovered = ['boolean', ['get', 'hovered'], false];
    if (!map.getLayer(this._ids.fill)) {
      // Only the hovered footprint is visibly filled. Scenes overlap heavily
      // -- a month of Sentinel-2 puts a dozen on the same tile -- and even a
      // faint fill on each stacks into a solid colour over the map and over
      // any image added to it (seen live: 27 footprints at 6% hid both). The
      // rest keep a fill too faint to see, so the map can still tell which
      // footprint the pointer is over.
      map.addLayer({ id: this._ids.fill, type: 'fill', source: this._ids.source, paint: { 'fill-color': this._color, 'fill-opacity': ['case', hovered, 0.28, 0.002] } }, before);
    }
    if (!map.getLayer(this._ids.line)) {
      map.addLayer({ id: this._ids.line, type: 'line', source: this._ids.source, paint: { 'line-color': this._color, 'line-width': ['case', hovered, 3, 1], 'line-opacity': ['case', hovered, 1, 0.7] } }, before);
    }
    // Keeping them above the stack is the manager's job, not a `moveLayer`
    // here: deck.gl puts an image's layer group directly under whatever it is
    // slotted beneath and moves it back on every update, so the footprints
    // have to BE what the stack is slotted beneath. Declared each time the
    // layers are (re)made -- after `map.setStyle()` they are new layers.
    this._manager.setTopLayers?.([this._ids.fill, this._ids.line], this._ids.source);
  }
}
