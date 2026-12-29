// @cngeo/maplibre -- BasemapControl: a button and a popover list over
// `basemap-model.js`'s state.
//
// A thin view over a headless model, the same split as `iceberg-control.js`:
// every decision -- which style loads, when the satellite imagery goes on
// the map, what counts as a no-op re-pick -- lives in `basemap-model.js`;
// this file only renders `model.state` and calls `model.select(id)`.
//
// No unit test in this package builds a DOM for a control (see the comment
// at the top of iceberg-control.test.js): the rows, the popover, the
// keyboard path and the permanent satellite note are checked in a real
// browser by examples/layers-demo/verify.mjs.
//
// Attribution is deliberately NOT drawn here. A Portolan style document
// carries its own source attribution, which MapLibre shows unaided, and the
// satellite credit reaches the map through the manager's own deck
// attribution box -- the imagery is an ordinary `cog` LayerSpec the model
// adds with `{ role: 'basemap' }`. Printing it again on this control would
// duplicate it.

import { CngError } from '@cngeo/spec';
import { basemapStatusOf } from './basemap-model.js';
import { TOKENS_LIGHT, TOKENS_DARK } from './layer-control-theme.js';

const CSS = `
:where(.cng-basemap) {${TOKENS_LIGHT} }
@media (prefers-color-scheme: dark) { :where(.cng-basemap) {${TOKENS_DARK} } }
.cng-basemap {
  color-scheme: light dark; font: 12px/1.4 system-ui, sans-serif; color: var(--cng-ink); background: var(--cng-bg);
  border-radius: 4px; box-shadow: 0 0 0 1px var(--cng-border), 0 2px 10px var(--cng-shadow);
  box-sizing: border-box; position: relative;
}
.cng-basemap.is-light {${TOKENS_LIGHT} color-scheme: light; }
.cng-basemap.is-dark {${TOKENS_DARK} color-scheme: dark; }
.cng-basemap * { box-sizing: border-box; }
.cng-basemap-btn {
  font: inherit; color: var(--cng-ink); background: var(--cng-bg); border: 0; border-radius: 4px;
  padding: 4px 10px; min-height: 28px; cursor: pointer; white-space: nowrap;
}
.cng-basemap-btn:hover:not([aria-disabled="true"]) { background: var(--cng-selected-bg); }
.cng-basemap-btn[aria-disabled="true"] { color: var(--cng-meta); cursor: default; }
.cng-basemap :focus-visible { outline: 2px solid var(--cng-focus); outline-offset: 1px; }
.cng-basemap-menu {
  position: absolute; bottom: calc(100% + 4px); right: 0; margin: 0; padding: 4px; list-style: none;
  background: var(--cng-bg); border-radius: 4px; box-shadow: 0 0 0 1px var(--cng-border), 0 2px 10px var(--cng-shadow);
  min-width: 180px; max-width: 280px;
}
.cng-basemap-menu[hidden] { display: none; }
.cng-basemap-row {
  display: flex; flex-direction: column; gap: 1px; padding: 4px 6px; border-radius: 3px; cursor: pointer;
}
.cng-basemap-row:hover, .cng-basemap-row:focus-visible { background: var(--cng-selected-bg); outline: none; }
.cng-basemap-row[aria-checked="true"] .cng-basemap-title::before { content: '✓ '; }
.cng-basemap-note { color: var(--cng-meta); font-size: 11px; }
.cng-basemap-status { color: var(--cng-meta); padding: 0 6px 4px; }
.cng-basemap-status.is-error { color: var(--cng-error); }
.cng-basemap-status:empty { display: none; }
`;

function injectCss(doc) {
  if (!doc || doc.getElementById('cng-basemap-css')) return;
  const style = doc.createElement('style');
  style.id = 'cng-basemap-css';
  style.textContent = CSS;
  doc.head.appendChild(style);
}

export class BasemapControl {
  /**
   * @param {Object} options
   * @param {any} options.model A model made by `createBasemapModel`.
   * @param {'auto'|'dark'|'light'} [options.theme]
   */
  constructor(options = {}) {
    if (!options.model) throw new CngError('BasemapControl needs { model }', 'LAYER_INVALID', { retryable: false, context: { field: 'model' } });
    this._options = options;
    this._model = options.model;
    this._off = [];
  }

  onAdd(map) {
    this._map = map;
    const doc = (this._doc = map.getContainer().ownerDocument);
    injectCss(doc);

    const root = (this._root = this._el('div', 'maplibregl-ctrl cng-basemap'));
    if (this._options.theme === 'dark') root.classList.add('is-dark');
    if (this._options.theme === 'light') root.classList.add('is-light');
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Basemap');
    // A form surface over a map: a wheel or a drag inside it is the
    // control's, not the map's -- the same guard `iceberg-control.js` and
    // every other panel here installs.
    for (const event of ['wheel', 'dblclick', 'mousedown', 'touchstart']) {
      root.addEventListener(event, (e) => e.stopPropagation());
    }

    const button = (this._button = this._el('button', 'cng-basemap-btn'));
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', (event) => {
      // aria-disabled, not disabled, so the button keeps focus -- the same
      // rule iceberg-control.js's `_button()` documents, and it matters more
      // here: `_close({ focusButton: true })` refocuses this button the
      // moment a pick is made, which lands mid-`'loading'`.
      if (button.getAttribute('aria-disabled') === 'true') {
        event.preventDefault();
        return;
      }
      this._toggle();
    });
    root.appendChild(button);

    const menu = (this._menu = this._el('ul', 'cng-basemap-menu'));
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Basemap');
    menu.hidden = true;
    root.appendChild(menu);

    const status = (this._status = this._el('div', 'cng-basemap-status'));
    status.setAttribute('role', 'status');
    root.appendChild(status);

    root.addEventListener('keydown', (event) => this._onKeydown(event));

    this._off.push(this._model.on(() => this._render()));
    this._render();
    return root;
  }

  onRemove() {
    for (const off of this._off) off();
    this._off = [];
    this._root?.remove();
    this._root = null;
  }

  // --- internals -------------------------------------------------------------

  _toggle() {
    if (this._menu.hidden) this._open();
    else this._close({ focusButton: true });
  }

  _open() {
    this._menu.hidden = false;
    this._button.setAttribute('aria-expanded', 'true');
    const checked = this._menu.querySelector('[aria-checked="true"]');
    (checked ?? this._menu.querySelector('[role="menuitemradio"]'))?.focus();
  }

  _close({ focusButton = false } = {}) {
    if (this._menu.hidden) return;
    this._menu.hidden = true;
    this._button.setAttribute('aria-expanded', 'false');
    if (focusButton) this._button.focus();
  }

  _onKeydown(event) {
    if (event.key === 'Escape') {
      if (this._menu.hidden) return;
      event.preventDefault();
      this._close({ focusButton: true });
      return;
    }
    if (this._menu.hidden) return;
    const rows = [...this._menu.querySelectorAll('[role="menuitemradio"]')];
    const at = rows.indexOf(this._doc.activeElement);
    const focusAt = (i) => rows[(i + rows.length) % rows.length]?.focus();
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusAt(at + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusAt(at - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusAt(rows.length - 1);
    } else if ((event.key === 'Enter' || event.key === ' ') && at !== -1) {
      event.preventDefault();
      rows[at].click();
    }
  }

  _render() {
    if (!this._root) return;
    const state = this._model.state;
    const current = state.basemaps.find((b) => b.id === state.current);
    this._button.textContent = current?.title ?? 'Basemap';
    this._button.setAttribute('aria-disabled', state.status === 'loading' ? 'true' : 'false');

    // Rebuilt only when the basemap list itself changed -- a `select()`
    // just moves which row is checked, and rebuilding every row on every
    // state change would detach whatever row keyboard focus is on, the same
    // hazard `iceberg-control.js`'s `_render()` documents for its found-list.
    const key = state.basemaps.map((b) => b.id).join('\n');
    if (this._menuKey !== key) {
      this._menuKey = key;
      this._menu.textContent = '';
      this._rows = new Map();
      for (const descriptor of state.basemaps) {
        const row = this._el('li', 'cng-basemap-row');
        row.setAttribute('role', 'menuitemradio');
        row.tabIndex = -1;
        row.appendChild(this._el('span', 'cng-basemap-title', descriptor.title));
        // Permanent secondary text, not a tooltip and not conditional on
        // being selected: the one fact someone needs BEFORE picking
        // satellite is how sharp the imagery is, not after.
        if (descriptor.imagery?.note) row.appendChild(this._el('span', 'cng-basemap-note', descriptor.imagery.note));
        row.addEventListener('click', () => {
          this._model.select(descriptor.id);
          this._close({ focusButton: true });
        });
        this._rows.set(descriptor.id, row);
        this._menu.appendChild(row);
      }
    }
    for (const [id, row] of this._rows) row.setAttribute('aria-checked', id === state.current ? 'true' : 'false');

    const said = basemapStatusOf(state);
    if (this._status.textContent !== said.line) this._status.textContent = said.line;
    this._status.classList.toggle('is-error', said.tone === 'error');
  }

  _el(tag, className, textContent) {
    const el = this._doc.createElement(tag);
    if (className) el.className = className;
    if (textContent !== undefined) el.textContent = textContent;
    return el;
  }
}
