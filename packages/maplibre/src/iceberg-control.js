// @cngeo/maplibre -- IcebergControl: open an Apache Iceberg table, and travel
// through its snapshots.
//
// A MapLibre IControl with two halves:
//
//   OPEN      one text field that takes a table's metadata.json, a table
//             ROOT (its current metadata is resolved from
//             metadata/version-hint.text), a STAC collection, or a STAC
//             catalog to walk -- told apart by what comes back, never by how
//             the URL is spelt. Plus a drop target and two file inputs: a
//             dropped `*.metadata.json`, a dropped STAC document, or a whole
//             dropped table folder, read from the `File` objects with no
//             upload.
//   DRIVE     for the Iceberg layer on the map: its snapshot list (changing
//             it re-reads and redraws -- the map IS the time machine), what
//             was read and whether it is the whole table or a sample,
//             follow-the-view, refresh, remove, and errors with a retry.
//
// Every decision is in `iceberg-model.js` and tested in Node; this file is
// DOM. A browser checks it: examples/iceberg-viewer/verify.mjs.
//
// Remote text -- a table's title, an error's words, a snapshot's operation --
// reaches the DOM through `textContent` only.
//
// Why the drop handling is here and not `attachDropTarget` from
// `@cngeo/upload-core`: that function's contract is "a dropped file becomes
// an `Area`", and it parses what it is given as GeoJSON. An Iceberg drop is
// a table folder or a metadata document, which is not an Area and must not
// be parsed as one. What IS borrowed is its two rules, which were learnt the
// hard way: a drop target without an error path silently does nothing, so
// `onError` is not optional here either; and a hidden `<input type="file">`
// must be wired to the same handler, because it is the only path browser
// automation can drive -- here there are two, one of them a directory input.

import { CngError } from '@cngeo/spec';
import { createIcebergModel, icebergStatusOf, snapshotLabel, entriesFromDataTransfer } from './iceberg-model.js';
import { TOKENS_LIGHT, TOKENS_DARK } from './layer-control-theme.js';

const CSS = `
:where(.cng-iceberg) {${TOKENS_LIGHT} }
@media (prefers-color-scheme: dark) { :where(.cng-iceberg) {${TOKENS_DARK} } }
.cng-iceberg {
  color-scheme: light dark; font: 12px/1.4 system-ui, sans-serif; color: var(--cng-ink); background: var(--cng-bg);
  border-radius: 4px; box-shadow: 0 0 0 1px var(--cng-border), 0 2px 10px var(--cng-shadow);
  box-sizing: border-box; padding: 8px; display: flex; flex-direction: column; gap: 6px; width: 320px; max-width: 92vw;
  /* A catalog of 28 tables makes this panel taller than the window, and a
     control that runs off the bottom takes its own snapshot picker with
     it. Cap it to the viewport and scroll inside instead; a host that
     wants a smaller share can set its own max-height. */
  max-height: calc(100vh - 80px); overflow-y: auto; overscroll-behavior: contain;
}
.cng-iceberg.is-light {${TOKENS_LIGHT} color-scheme: light; }
.cng-iceberg.is-dark {${TOKENS_DARK} color-scheme: dark; }
.cng-iceberg * { box-sizing: border-box; }
.cng-iceberg h2 { font-size: 12px; margin: 0; font-weight: 600; }
.cng-iceberg input, .cng-iceberg select, .cng-iceberg button {
  font: inherit; color: var(--cng-ink); background: var(--cng-bg); border: 1px solid var(--cng-border); border-radius: 3px; padding: 2px 6px; min-height: 24px; max-width: 100%;
}
.cng-iceberg button { cursor: pointer; }
.cng-iceberg button:hover:not(:disabled) { background: var(--cng-selected-bg); }
.cng-iceberg button:disabled, .cng-iceberg button[aria-disabled="true"] { color: var(--cng-meta); cursor: default; }
.cng-iceberg :focus-visible { outline: 2px solid var(--cng-focus); outline-offset: 1px; }
.cng-ib-open { display: flex; gap: 4px; }
.cng-ib-open input { flex: 1 1 auto; min-width: 0; }
.cng-ib-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.cng-ib-drop { border: 1px dashed var(--cng-border); border-radius: 3px; padding: 4px 6px; color: var(--cng-meta); text-align: center; }
.cng-ib-drop.is-over { border-color: var(--cng-focus); color: var(--cng-ink); background: var(--cng-selected-bg); }
.cng-ib-status { color: var(--cng-meta); }
.cng-ib-status.is-error { color: var(--cng-error); }
.cng-ib-found { max-height: 180px; overflow: auto; display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.cng-ib-found li { display: flex; gap: 4px; align-items: baseline; }
.cng-ib-found label { display: flex; gap: 4px; align-items: baseline; min-width: 0; }
.cng-ib-found .cng-ib-meta { color: var(--cng-meta); font-size: 11px; }
.cng-ib-layer { border-top: 1px solid var(--cng-border); padding-top: 6px; display: flex; flex-direction: column; gap: 4px; }
.cng-ib-layer select { width: 100%; }
.cng-ib-note { color: var(--cng-meta); }
/* A sample is not an error: it is the ordinary state of a large table, and
   colouring it like a failure would teach people to ignore the one line that
   matters. The badge tokens are the theme's "notice", and they exist. */
.cng-ib-note.is-sample { color: var(--cng-badge-ink); background: var(--cng-badge-bg); border-radius: 3px; padding: 2px 4px; }
.cng-iceberg [hidden] { display: none !important; }
.cng-ib-file { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
`;

function injectCss(doc) {
  if (!doc || doc.getElementById('cng-iceberg-css')) return;
  const style = doc.createElement('style');
  style.id = 'cng-iceberg-css';
  style.textContent = CSS;
  doc.head.appendChild(style);
}

export class IcebergControl {
  /**
   * @param {Object} options
   * @param {import('./layer-manager.js').LayerManager} options.manager The one layer stack on the map.
   * @param {string} [options.url] A table, collection or catalog URL to resolve as soon as the control is added.
   * @param {boolean} [options.dropOnMap] Accept a drop anywhere on the map, not only on the panel. Default true.
   * @param {number} [options.maxFeatures] Features one read draws. Carried into every layer this control adds.
   * @param {number} [options.maxBytes] Compressed bytes one read may pull before it stops and says so.
   *   A row limit is no protection on a table whose rows are megabytes each.
   * @param {true|{ budget?: number, maxRows?: number }} [options.copy] Open every
   *   table into a working copy: one read, then filtering, sorting and panning
   *   are local and exact. Absent, a layer re-reads on every view change.
   * @param {(err: CngError) => void} [options.onError] Also told about every failure. The panel always shows it.
   * @param {'auto'|'dark'|'light'} [options.theme]
   * @param {object} [options.model] A model made by `createIcebergModel` (a test, or a shared one).
   */
  constructor(options = {}) {
    if (!options.manager) throw new CngError('IcebergControl needs { manager }', 'LAYER_INVALID', { retryable: false, context: { field: 'manager' } });
    this._options = options;
    this._manager = options.manager;
    this._off = [];
    this._foundKey = null;
    this._boxes = new Map();
    /**
     * The last error handed to `onError`, so one failure is reported once.
     * `_render()` runs on every model emit -- a ticked checkbox, a layer
     * note, another layer's `moveend` re-read -- and `state.error` stays set
     * until the next success, so reporting from there unconditionally gave a
     * host one callback per render for a single bad URL. Cleared on success,
     * so the same failure recurring later is reported again.
     */
    this._reportedError = null;
  }

  onAdd(map) {
    this._map = map;
    const doc = (this._doc = map.getContainer().ownerDocument);
    injectCss(doc);
    this._model =
      this._options.model ??
      createIcebergModel({ manager: this._manager, map, maxFeatures: this._options.maxFeatures, maxBytes: this._options.maxBytes, copy: this._options.copy });

    const root = (this._root = this._el('div', 'maplibregl-ctrl cng-iceberg'));
    if (this._options.theme === 'dark') root.classList.add('is-dark');
    if (this._options.theme === 'light') root.classList.add('is-light');
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Iceberg tables');
    // The panel is a form surface over a map: a wheel or a drag inside it is
    // the panel's, not the map's.
    for (const event of ['wheel', 'dblclick', 'mousedown', 'touchstart']) {
      root.addEventListener(event, (e) => e.stopPropagation());
    }

    root.appendChild(this._el('h2', null, 'Apache Iceberg'));

    // --- open: a URL ---------------------------------------------------------
    const form = (this._form = this._el('form', 'cng-ib-open'));
    const input = (this._input = this._el('input'));
    input.type = 'text';
    input.placeholder = 'https://…/metadata/v1.metadata.json';
    input.setAttribute('aria-label', 'Iceberg table, STAC collection or STAC catalog URL');
    input.addEventListener('input', () => this._model.setInput(input.value));
    const open = (this._openButton = this._button('Open', () => this._resolve()));
    open.type = 'submit';
    form.append(input, open);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      this._resolve();
    });
    root.appendChild(form);

    // --- open: files and folders --------------------------------------------
    const drop = (this._drop = this._el('div', 'cng-ib-drop', 'or drop a table folder, a metadata.json or a STAC document'));
    root.appendChild(drop);

    const picks = this._el('div', 'cng-ib-row');
    this._fileInput = this._el('input', 'cng-ib-file');
    this._fileInput.type = 'file';
    this._fileInput.multiple = true;
    this._fileInput.setAttribute('aria-label', 'Iceberg metadata or STAC file');
    this._dirInput = this._el('input', 'cng-ib-file');
    this._dirInput.type = 'file';
    this._dirInput.multiple = true;
    // The attribute, not the property: `webkitdirectory` is what every
    // browser that supports a directory picker reads, and it is the only
    // folder path browser automation can drive (Playwright's setInputFiles
    // takes a directory for such an input; it cannot synthesise a folder
    // drag, which needs webkitGetAsEntry).
    this._dirInput.setAttribute('webkitdirectory', '');
    this._dirInput.setAttribute('aria-label', 'Iceberg table folder');
    for (const el of [this._fileInput, this._dirInput]) {
      el.addEventListener('change', () => {
        const files = [...(el.files ?? [])];
        el.value = '';
        if (files.length) this._dropped({ entries: files.map((file) => ({ path: file.webkitRelativePath || file.name, file })), url: null });
      });
    }
    picks.append(
      this._button('Choose files…', () => this._fileInput.click()),
      this._button('Choose folder…', () => this._dirInput.click()),
      this._fileInput,
      this._dirInput,
    );
    root.appendChild(picks);

    this._status = this._el('div', 'cng-ib-status');
    this._status.setAttribute('role', 'status');
    root.appendChild(this._status);

    // --- what was found ------------------------------------------------------
    this._found = this._el('ul', 'cng-ib-found');
    this._found.hidden = true;
    root.appendChild(this._found);
    const foundRow = (this._foundRow = this._el('div', 'cng-ib-row'));
    foundRow.hidden = true;
    this._addButton = this._button('Add to map', () => this._add());
    this._allButton = this._button('Select all', () => this._model.selectAll(true));
    foundRow.append(this._addButton, this._allButton);
    root.appendChild(foundRow);

    // --- the layer on the map ------------------------------------------------
    const layer = (this._layerBox = this._el('div', 'cng-ib-layer'));
    layer.hidden = true;
    this._layerPick = this._el('select');
    this._layerPick.setAttribute('aria-label', 'Iceberg layer');
    this._layerPick.addEventListener('change', () => this._model.select(this._layerPick.value));
    this._snapshotLabel = this._el('label', null, 'Snapshot');
    this._snapshots = this._el('select');
    this._snapshots.setAttribute('aria-label', 'Snapshot');
    this._snapshots.addEventListener('change', () => {
      this._snapshots.disabled = true;
      this._model.setSnapshot(this._snapshots.value).finally(() => {
        this._snapshots.disabled = false;
      });
    });
    this._snapshotLabel.appendChild(this._snapshots);
    this._note = this._el('div', 'cng-ib-note');
    const actions = this._el('div', 'cng-ib-row');
    this._follow = this._button('Follow view', () => this._model.setFollowView(this._follow.getAttribute('aria-pressed') !== 'true'));
    this._follow.setAttribute('aria-pressed', 'true');
    // What the "nothing in this view" note tells a reader to do. The extent
    // comes from the manifests, so it is known before a feature is drawn.
    this._zoom = this._button('Zoom to data', () => this._model.zoomTo());
    this._retry = this._button('Retry', () => this._model.refresh());
    this._retry.hidden = true;
    actions.append(this._follow, this._zoom, this._button('Refresh', () => this._model.refresh()), this._retry, this._button('Remove', () => this._model.remove()));
    layer.append(this._layerPick, this._snapshotLabel, this._note, actions);
    root.appendChild(layer);

    // --- drops ---------------------------------------------------------------
    this._wireDrops(drop);
    if (this._options.dropOnMap !== false) this._wireDrops(map.getContainer());

    this._off.push(this._model.on(() => this._render()));
    this._render();
    if (this._options.url) {
      this._input.value = this._options.url;
      this._resolve();
    }
    return root;
  }

  onRemove() {
    for (const off of this._off) off();
    this._off = [];
    if (!this._options.model) this._model?.destroy();
    this._root?.remove();
    this._root = null;
    // The found-list cache belongs to the DOM that has just gone. A control
    // re-added with a SHARED model (the `model` option) renders into a fresh
    // list, and a `_foundKey` left over from the old one matched the state's
    // tables, so the rebuild was skipped: "N tables found" over an empty list,
    // with every checkbox detached.
    this._foundKey = null;
    this._boxes = new Map();
    // An error already reported belongs to the panel that reported it.
    this._reportedError = null;
  }

  /** The model, for a page that wants to drive the panel itself. */
  get model() {
    return this._model;
  }

  /**
   * Bring the panel forward and put the cursor in the URL field. What
   * `icebergAddProvider(control)` calls, so the layer panel's "Add" button
   * leads here -- the same shape as `catalogAddProvider`.
   */
  show() {
    this._root?.removeAttribute('hidden');
    this._root?.scrollIntoView?.({ block: 'nearest' });
    this._input?.focus();
  }

  /** Resolve a URL as if it had been typed. For a host's own "open this" button. */
  openUrl(url) {
    if (!this._root) return Promise.resolve();
    this._input.value = String(url ?? '');
    this._model.setInput(this._input.value);
    return this._resolve();
  }

  // --- internals -------------------------------------------------------------

  _wireDrops(el) {
    if (!el) return;
    const over = (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      this._drop?.classList.add('is-over');
    };
    const leave = () => this._drop?.classList.remove('is-over');
    const onDrop = (event) => {
      event.preventDefault();
      leave();
      this._fromDataTransfer(event.dataTransfer);
    };
    el.addEventListener('dragover', over);
    el.addEventListener('dragleave', leave);
    el.addEventListener('drop', onDrop);
    this._off.push(() => {
      el.removeEventListener('dragover', over);
      el.removeEventListener('dragleave', leave);
      el.removeEventListener('drop', onDrop);
    });
  }

  async _fromDataTransfer(dataTransfer) {
    try {
      const drop = await entriesFromDataTransfer(dataTransfer);
      // A dragged link or a dragged selection of text is a URL: the same path
      // as typing one, so the field shows what is being opened.
      if (!drop.entries.length && drop.url) {
        this._input.value = drop.url;
        this._model.setInput(drop.url);
        await this._resolve();
        return;
      }
      await this._dropped(drop);
    } catch (cause) {
      this._fail(cause);
    }
  }

  async _dropped(drop) {
    this._setBusy(true);
    try {
      await this._model.drop(drop);
      this._afterResolve();
    } catch (cause) {
      this._fail(cause);
    } finally {
      this._setBusy(false);
    }
  }

  async _resolve() {
    const value = this._input.value.trim();
    if (!value) return;
    this._setBusy(true);
    try {
      await this._model.resolve(value);
      this._afterResolve();
    } catch (cause) {
      this._fail(cause);
    } finally {
      this._setBusy(false);
    }
  }

  /** One table found is no choice at all: add it straight away. */
  async _afterResolve() {
    const state = this._model.state;
    if (state.status === 'resolved' && state.tables.length === 1 && !state.tables[0].unsupported) await this._add();
  }

  async _add() {
    this._addButton.setAttribute('aria-disabled', 'true');
    try {
      const { added, skipped } = await this._model.add();
      if (!added.length && skipped.length) this._say(skipped.map((s) => `${s.title}: ${s.reason}`).join(' '), true);
    } catch (cause) {
      this._fail(cause);
    } finally {
      this._addButton.removeAttribute('aria-disabled');
    }
  }

  _setBusy(busy) {
    this._openButton.setAttribute('aria-disabled', busy ? 'true' : 'false');
    this._root?.classList.toggle('is-busy', Boolean(busy));
  }

  _fail(cause) {
    const error = cause instanceof CngError ? cause : new CngError(String(cause?.message ?? cause), 'ICEBERG_NOT_A_TABLE', { cause, retryable: false });
    this._say(error.message, true);
    this._report(error);
  }

  _say(message, isError = false) {
    this._status.textContent = message ?? '';
    this._status.classList.toggle('is-error', Boolean(isError));
  }

  _render() {
    if (!this._root) return;
    const state = this._model.state;
    const failed = state.status === 'error' || state.layers.find((l) => l.id === state.activeId)?.status === 'error';
    this._say(icebergStatusOf(state), Boolean(failed));
    // Once per ERROR, not once per render. A failure stays on the state until
    // the next resolve, and every emit re-rendered -- so a host's `onError`
    // fired again on every `moveend`, every tick of a box, every snapshot
    // change, for one failure.
    if (state.error !== this._reportedError) {
      this._reportedError = state.error ?? null;
      if (state.error) this._options.onError?.(state.error);
    }

    // What was found, when there is a choice to make.
    const showFound = state.status === 'resolved' && state.tables.length > 1;
    this._found.hidden = !showFound;
    this._foundRow.hidden = !showFound;
    if (!showFound) this._foundKey = null;
    if (showFound) {
      // Rebuilt ONLY when the list itself changed. Ticking a box emits, which
      // re-renders -- and rebuilding here then replaced every <input> with a
      // new one, so a second click landed on a detached node and was lost
      // (the browser check caught exactly that: two boxes ticked, one table
      // added). Now a re-render only syncs what is checked.
      const key = state.tables.map((t) => t.url).join('\n');
      if (this._foundKey !== key) {
        this._foundKey = key;
        this._boxes = new Map();
        this._found.textContent = '';
        for (const table of state.tables) {
          const li = this._el('li');
          const label = this._el('label');
          const box = this._el('input');
          box.type = 'checkbox';
          // A table whose `iceberg:catalog_type` is not `static` is NOT
          // disabled: the warning beside it says the read may fail for want
          // of credentials, and it may well not. Refusing to let someone try
          // would be this panel deciding something it cannot know.
          if (table.unsupported) box.setAttribute('aria-describedby', 'cng-ib-unsupported');
          box.addEventListener('change', () => this._model.toggle(table.url));
          this._boxes.set(table.url, box);
          label.append(box, this._el('span', null, table.title ?? table.url));
          li.appendChild(label);
          const meta = [
            table.rowCount !== null && table.rowCount !== undefined ? `${table.rowCount.toLocaleString()} rows` : null,
            table.unsupported ?? null,
          ].filter(Boolean);
          if (meta.length) {
            const note = this._el('span', 'cng-ib-meta', meta.join(' · '));
            if (table.unsupported) note.id = 'cng-ib-unsupported';
            li.appendChild(note);
          }
          this._found.appendChild(li);
        }
      }
      for (const [url, box] of this._boxes) {
        const checked = state.selected.includes(url);
        if (box.checked !== checked) box.checked = checked;
      }
      this._addButton.textContent = `Add ${state.selected.length || ''}`.trim();
    }

    // The layer being driven.
    const layers = state.layers;
    this._layerBox.hidden = layers.length === 0;
    this._layerPick.hidden = layers.length < 2;
    if (layers.length) {
      this._fill(this._layerPick, layers.map((l) => ({ value: l.id, label: l.title })), state.activeId);
      const active = layers.find((l) => l.id === state.activeId) ?? layers[0];
      const snapshots = active.snapshots ?? [];
      this._snapshotLabel.hidden = snapshots.length === 0;
      if (snapshots.length) {
        this._fill(
          this._snapshots,
          snapshots.map((s) => ({ value: s.id, label: snapshotLabel(s) })),
          active.snapshotId,
        );
      }
      const sample = active.result && !active.result.complete;
      this._note.textContent = active.note ?? '';
      this._note.classList.toggle('is-sample', Boolean(sample));
      this._follow.setAttribute('aria-pressed', active.followView ? 'true' : 'false');
      this._zoom.hidden = !active.extent;
      this._retry.hidden = active.status !== 'error';
    }
  }

  _fill(select, items, value) {
    const same = select.options.length === items.length && items.every((item, i) => select.options[i].value === item.value && select.options[i].textContent === item.label);
    if (!same) {
      select.textContent = '';
      for (const item of items) {
        const option = this._el('option', null, item.label);
        option.value = item.value;
        select.appendChild(option);
      }
    }
    if (value !== null && value !== undefined && select.value !== String(value)) select.value = String(value);
  }

  _el(tag, className, textContent) {
    const el = this._doc.createElement(tag);
    if (className) el.className = className;
    if (textContent !== undefined) el.textContent = textContent;
    return el;
  }

  _button(label, onClick) {
    const button = this._el('button', null, label);
    button.type = 'button';
    button.addEventListener('click', (event) => {
      // aria-disabled, not disabled, so the button keeps focus (the rule
      // examples/*/verify.mjs documents for every panel here).
      if (button.getAttribute('aria-disabled') === 'true') {
        event.preventDefault();
        return;
      }
      onClick();
    });
    return button;
  }
}
