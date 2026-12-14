// @cngeo/maplibre -- QueryBuilderControl: rows of a column, an operator and
// a value, which all must hold.
//
// A MapLibre IControl, and the vanilla half of portolan-browser's
// `QueryBuilder.vue`. Every decision this panel makes about the query --
// which columns it offers, which operators each one takes, which rows are
// finished, what is wrong with a value, what the conditions compile to --
// belongs to `@cngeo/extract-core`'s `conditions.js`, which has no DOM and
// no map library. This file is the DOM: it draws the rows, keeps focus
// across a rebuild, and tells the host when to run.
//
// It deliberately does NOT run the query. A query needs a dataset, an
// engine, a plan cache and somewhere to put the rows; the host owns all
// four, and a panel that owned them too would be a second, smaller copy of
// `queryRows`. The host listens for `run` and `clear`, reads `conditions`,
// and reports back with `setStatus` / `setBusy`.
//
// The column picker is a plain `<select>`, as the Vue original's was -- not
// the combobox `GeocoderControl` builds. A combobox earns its ARIA
// (`combobox-helpers.js`: highlighting, two-wave merges, IME gating) when
// the list is a ranked, typed-into search over thousands of rows; a
// parquet file's columns are a short, fixed list, and a native select is
// what a screen reader and a phone keyboard already handle best.

import {
  OPERATORS_BY_KIND,
  addCondition,
  removeCondition,
  patchCondition,
  retargetCondition,
  columnsForCondition,
  completeConditions,
  filterableColumns,
  needsValue,
  validateConditions,
} from '@cngeo/spec';
import { TOKENS_LIGHT, TOKENS_DARK } from './layer-control-theme.js';

/** What each kind's value box should say when it is empty. */
const PLACEHOLDERS = {
  number: 'a number',
  date: 'YYYY-MM-DD',
  geometry: 'xmin, ymin, xmax, ymax',
  text: 'text',
};

/** The words for a validation reason. The reasons themselves are `conditions.js`'s. */
const ERRORS = {
  invalidNumber: (row) => `Row ${row}: that is not a number.`,
  invalidDate: (row) => `Row ${row}: a date starts YYYY-MM-DD.`,
  invalidBbox: (row) => `Row ${row}: a box is xmin, ymin, xmax, ymax, in lon/lat.`,
};

/** The words for what the predicate model cannot say. `conditions.js` names the reasons. */
const UNSUPPORTED = {
  'no-bbox-covering': 'this file publishes no bbox covering, so "is within" cannot be answered',
  'not-the-geometry-column': 'only the dataset’s own geometry column can be intersected',
  'one-area-per-filter': 'a query takes one box at a time',
  'no-predicate': 'there is no predicate for "contains a box"',
  'invalid-box': 'that is not a box',
  'unknown-operator': 'that operator has no predicate',
};

/** The words for a compile warning. */
const WARNINGS = {
  'like-wildcards': (column) => `${column}: % and _ are wildcards in a "contains" or "starts with" value.`,
  'number-precision': (column) => `${column}: that number is past the range a query carries exactly, and is rounded.`,
};

/**
 * One sentence for whatever `compileConditions` could not do, or null. Export
 * so a host can say the same thing somewhere else (a form error, a log).
 * @param {{ warnings?: object[], unsupported?: object[] }} compiled
 * @returns {string|null}
 */
export function compileNotice(compiled) {
  const parts = [];
  for (const u of compiled?.unsupported ?? []) parts.push(`${u.column}: ${UNSUPPORTED[u.reason] ?? u.reason}.`);
  for (const w of compiled?.warnings ?? []) parts.push(WARNINGS[w.code]?.(w.column) ?? `${w.column}: ${w.code}.`);
  return parts.length ? parts.join(' ') : null;
}

/** The message for a `validateConditions` result, or null. */
export function validationNotice(problem) {
  if (!problem) return null;
  const row = problem.index + 1;
  return ERRORS[problem.reason]?.(row) ?? `Row ${row} is not valid.`;
}

let instances = 0;

const CSS = `
:where(.cng-query-builder) {${TOKENS_LIGHT} }
@media (prefers-color-scheme: dark) { :where(.cng-query-builder) {${TOKENS_DARK} } }
.cng-query-builder {
  color-scheme: light dark; font: 13px/1.4 system-ui, sans-serif; color: var(--cng-ink); background: var(--cng-bg);
  width: 360px; max-width: calc(100vw - 20px); border-radius: 4px;
  box-shadow: 0 0 0 1px var(--cng-border), 0 2px 10px var(--cng-shadow);
  display: flex; flex-direction: column; max-height: 78vh;
}
.cng-query-builder * { box-sizing: border-box; }
.cng-qb-header { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--cng-border); }
.cng-qb-header h3 { flex: 1; margin: 0; font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cng-qb-toggle { border: 0; background: none; color: var(--cng-meta); cursor: pointer; font: inherit; padding: 2px 6px; border-radius: 3px; }
.cng-qb-toggle:hover { color: var(--cng-ink); }
.cng-query-builder.is-collapsed .cng-qb-body { display: none; }
.cng-query-builder.is-collapsed .cng-qb-header { border-bottom: 0; }
.cng-qb-body { display: flex; flex-direction: column; min-height: 0; }
.cng-qb-help { padding: 6px 10px 0; margin: 0; font-size: 12px; color: var(--cng-meta); }
.cng-qb-rows { list-style: none; margin: 0; padding: 8px 10px 0; overflow-y: auto; min-height: 0; }
.cng-qb-row { display: grid; grid-template-columns: 1fr auto; gap: 4px; margin-bottom: 6px; }
.cng-qb-row-fields { display: grid; grid-template-columns: 1.4fr 1fr; gap: 4px; min-width: 0; }
.cng-qb-row-fields .cng-qb-value { grid-column: 1 / -1; }
.cng-query-builder select, .cng-query-builder input {
  font: inherit; color: var(--cng-ink); background: var(--cng-bg); border: 1px solid var(--cng-border);
  border-radius: 3px; padding: 3px 5px; width: 100%; min-width: 0;
}
.cng-qb-column { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.cng-query-builder :focus-visible { outline: 2px solid var(--cng-focus); outline-offset: 1px; }
.cng-qb-remove { border: 1px solid var(--cng-border); background: var(--cng-bg); color: var(--cng-meta); border-radius: 3px; cursor: pointer; font: inherit; padding: 0 7px; align-self: start; height: 26px; }
.cng-qb-remove:hover { color: var(--cng-ink); }
.cng-qb-actions { display: flex; gap: 6px; padding: 2px 10px 8px; flex: none; }
.cng-qb-btn { font: inherit; border: 1px solid var(--cng-border); background: var(--cng-bg); color: var(--cng-ink); border-radius: 3px; padding: 4px 10px; cursor: pointer; }
.cng-qb-btn:disabled, .cng-qb-btn[aria-disabled="true"] { color: var(--cng-meta); cursor: default; }
.cng-qb-btn.is-primary { background: var(--cng-focus); border-color: var(--cng-focus); color: var(--cng-on-focus); }
.cng-qb-btn.is-primary:disabled { background: var(--cng-bg); border-color: var(--cng-border); color: var(--cng-meta); }
.cng-qb-status { padding: 0 10px 8px; color: var(--cng-meta); font-size: 12px; overflow-wrap: anywhere; flex: none; }
.cng-qb-status.is-error { color: var(--cng-error); }
.cng-qb-notice { padding: 0 10px 8px; color: var(--cng-error); font-size: 12px; overflow-wrap: anywhere; flex: none; }
.cng-qb-empty { padding: 8px 10px; color: var(--cng-meta); font-size: 12px; }
`;

function injectCss(doc) {
  if (!doc || doc.getElementById('cng-query-builder-css')) return;
  const style = doc.createElement('style');
  style.id = 'cng-query-builder-css';
  style.textContent = CSS;
  doc.head.appendChild(style);
}

export class QueryBuilderControl {
  /**
   * @param {Object} [options]
   * @param {readonly { name: string, type?: unknown, kind?: string }[]} [options.columns]  The table's
   *   fields. Passed through `filterableColumns`, so a geometry in another CRS or a struct is
   *   never offered. Replace them with `setColumns` when another file is opened.
   * @param {readonly object[]} [options.conditions]  Rows to start with.
   * @param {string} [options.title]  The panel's heading. Default `Query`.
   * @param {string} [options.help]  A line above the rows. Default explains that the rows AND.
   * @param {boolean} [options.collapsed]  Start closed. Default false.
   * @param {(conditions: object[]) => void} [options.onRun]  Shorthand for `on('run', …)`.
   * @param {() => void} [options.onClear]  Shorthand for `on('clear', …)`.
   */
  constructor(options = {}) {
    this._options = options;
    this._columns = filterableColumns(options.columns);
    this._conditions = [...(options.conditions ?? [])];
    this._collapsed = options.collapsed ?? false;
    this._status = { tone: 'info', line: '' };
    this._notice = null;
    this._busy = false;
    this._listeners = { run: new Set(), clear: new Set(), change: new Set() };
    if (options.onRun) this._listeners.run.add(options.onRun);
    if (options.onClear) this._listeners.clear.add(options.onClear);
    this._id = `cng-qb-${++instances}`;
  }

  /** The rows as they stand, including any that is still in progress. */
  get conditions() {
    return [...this._conditions];
  }

  /** Only the finished rows -- what a run should read. */
  get completeConditions() {
    return completeConditions(this._conditions);
  }

  /** The filterable columns the panel is offering. */
  get columns() {
    return [...this._columns];
  }

  /**
   * Listen for `run` (the person asked to run the query; the handler gets the
   * complete conditions), `clear` (they emptied it) or `change` (any edit).
   * @returns {() => void} an unsubscribe.
   */
  on(event, handler) {
    const set = this._listeners[event];
    if (!set) throw new TypeError(`QueryBuilderControl has no "${event}" event.`);
    set.add(handler);
    return () => set.delete(handler);
  }

  _emit(event, value) {
    for (const handler of [...this._listeners[event]]) handler(value);
  }

  /** Offer another file's columns. Rows naming a column this one lacks are kept, and still shown. */
  setColumns(columns) {
    this._columns = filterableColumns(columns);
    this._renderRows();
    this._renderActions();
  }

  /** Replace the rows. */
  setConditions(conditions) {
    this._conditions = [...(conditions ?? [])];
    this._renderRows();
    this._renderActions();
  }

  /**
   * What the panel says below the buttons.
   * @param {{ tone?: 'info'|'error', line?: string }|string|null} status
   */
  setStatus(status) {
    const next = typeof status === 'string' ? { tone: 'info', line: status } : status ?? { tone: 'info', line: '' };
    this._status = { tone: next.tone ?? 'info', line: next.line ?? '' };
    this._renderStatus();
  }

  /** A query is running: Run is disabled and says so. */
  setBusy(busy) {
    this._busy = Boolean(busy);
    this._renderActions();
  }

  getDefaultPosition() {
    return 'top-left';
  }

  onAdd(map) {
    this._map = map;
    const doc = map.getContainer().ownerDocument;
    this._doc = doc;
    injectCss(doc);
    const root = (this._root = this._el('div', 'maplibregl-ctrl cng-query-builder'));
    if (this._collapsed) root.classList.add('is-collapsed');

    const header = this._el('div', 'cng-qb-header');
    header.append(this._el('h3', '', this._options.title ?? 'Query'));
    const toggle = this._el('button', 'cng-qb-toggle', this._collapsed ? 'Show' : 'Hide');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!this._collapsed));
    toggle.addEventListener('click', () => {
      const collapsed = root.classList.toggle('is-collapsed');
      toggle.textContent = collapsed ? 'Show' : 'Hide';
      toggle.setAttribute('aria-expanded', String(!collapsed));
    });
    header.append(toggle);

    // A form, so Enter in any value box runs the query -- the Vue original
    // bound `keydown.enter` per input; a submit handler is the same promise
    // with no per-input listener to lose on a rebuild.
    const form = (this._form = this._el('form'));
    form.setAttribute('aria-label', this._options.title ?? 'Query');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.run();
    });
    this._help = this._el('p', 'cng-qb-help', this._options.help ?? 'Every condition must hold.');
    this._rows = this._el('ul', 'cng-qb-rows');
    this._empty = this._el('p', 'cng-qb-empty', 'This file has no column that can be filtered.');
    this._empty.hidden = true;
    this._actions = this._el('div', 'cng-qb-actions');
    this._add = this._el('button', 'cng-qb-btn', 'Add condition');
    this._add.type = 'button';
    // Stable hooks for a host and for examples/parquet-query/verify.mjs: the
    // buttons are told apart by what they DO, not by their label or their order.
    this._add.dataset.cngAction = 'add';
    this._add.addEventListener('click', () => {
      this._conditions = addCondition(this._conditions, this._columns);
      this._renderRows();
      this._renderActions();
      this._emit('change', this.conditions);
      this._rows.querySelector('.cng-qb-row:last-child .cng-qb-column')?.focus();
    });
    this._run = this._el('button', 'cng-qb-btn is-primary', 'Run');
    this._run.type = 'submit';
    this._run.dataset.cngAction = 'run';
    this._clear = this._el('button', 'cng-qb-btn', 'Clear');
    this._clear.type = 'button';
    this._clear.dataset.cngAction = 'clear';
    this._clear.addEventListener('click', () => {
      this._conditions = [];
      this._notice = null;
      this._renderRows();
      this._renderActions();
      this._renderStatus();
      this._emit('change', []);
      this._emit('clear');
    });
    this._actions.append(this._add, this._run, this._clear);

    this._noticeEl = this._el('div', 'cng-qb-notice');
    this._noticeEl.setAttribute('role', 'alert');
    this._noticeEl.hidden = true;
    this._statusEl = this._el('div', 'cng-qb-status');
    this._statusEl.setAttribute('role', 'status');
    this._statusEl.setAttribute('aria-live', 'polite');

    form.append(this._help, this._rows, this._empty, this._actions, this._noticeEl, this._statusEl);
    const body = this._el('div', 'cng-qb-body');
    body.append(form);
    root.append(header, body);

    this._fit = () => {
      const height = map.getContainer().clientHeight;
      if (height > 0) root.style.maxHeight = `${Math.max(200, height - 20)}px`;
    };
    map.on('resize', this._fit);
    this._fit();

    this._renderRows();
    this._renderActions();
    this._renderStatus();
    return root;
  }

  onRemove() {
    if (this._map) this._map.off('resize', this._fit);
    this._root?.remove();
    this._map = null;
  }

  /**
   * Run the query the panel shows: validate, then emit `run` with the
   * complete conditions. An invalid row stops it and names itself. An empty
   * query emits `clear` instead, which is what the Vue original did.
   * @returns {boolean} whether a `run` (or `clear`) was emitted.
   */
  run() {
    if (this._busy) return false;
    const problem = validateConditions(this._conditions);
    this._notice = validationNotice(problem);
    this._renderNotice();
    if (problem) {
      // Put the person in the box that is wrong. `index` counts complete
      // rows, which is what `validateConditions` promises, so map it back.
      const complete = completeConditions(this._conditions);
      const at = this._conditions.indexOf(complete[problem.index]);
      this._rows.querySelectorAll('.cng-qb-row')[at]?.querySelector('.cng-qb-value')?.focus();
      return false;
    }
    const conditions = completeConditions(this._conditions);
    if (conditions.length === 0) {
      this._emit('clear');
      return true;
    }
    this._emit('run', conditions);
    return true;
  }

  /**
   * Say what the compiler could not do, under the buttons. Pass
   * `compileConditions`' result; `null` clears it.
   */
  setCompileNotice(compiled) {
    this._notice = compileNotice(compiled);
    this._renderNotice();
  }

  // --- rendering ------------------------------------------------------------

  _el(tag, className = '', text) {
    const node = this._doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  _renderNotice() {
    if (!this._noticeEl) return;
    this._noticeEl.textContent = this._notice ?? '';
    this._noticeEl.hidden = !this._notice;
  }

  _renderStatus() {
    if (!this._statusEl) return;
    this._statusEl.textContent = this._status.line;
    this._statusEl.classList.toggle('is-error', this._status.tone === 'error');
  }

  _renderActions() {
    if (!this._actions) return;
    this._add.disabled = this._columns.length === 0;
    this._run.disabled = this._busy || this._columns.length === 0;
    this._run.textContent = this._busy ? 'Running…' : 'Run';
    this._clear.hidden = this._conditions.length === 0;
    this._empty.hidden = this._columns.length > 0;
    this._help.hidden = this._columns.length === 0;
  }

  /**
   * Draw every row. Rebuilt whole on a structural change (a row added,
   * removed or pointed at another column) because the operators and the kind
   * of value box both follow from the column; a VALUE keystroke never gets
   * here -- it updates the condition in place, so the caret stays put.
   */
  _renderRows() {
    if (!this._rows) return;
    // Which field of which row had focus. Only an element that CARRIES a
    // `data-cng-field` can be found again: the remove button does not have
    // one, and reading it anyway built the selector
    // `[data-cng-field="undefined"]`, which matches nothing -- a silent
    // no-op that looked like working focus restoration. The remove button
    // does its own restoring (it knows where the row it deleted was), so
    // the honest answer here is to leave focus alone.
    const focused = this._doc.activeElement;
    const row = focused?.closest?.('.cng-qb-row');
    const field = focused?.dataset?.cngField;
    const focusKey = row && field ? [row.dataset.index, field] : null;
    this._rows.replaceChildren();
    this._conditions.forEach((condition, index) => this._rows.append(this._renderRow(condition, index)));
    if (focusKey) {
      this._rows.querySelector(`.cng-qb-row[data-index="${focusKey[0]}"] [data-cng-field="${focusKey[1]}"]`)?.focus();
    }
  }

  _renderRow(condition, index) {
    const row = this._el('li', 'cng-qb-row');
    row.dataset.index = String(index);
    const fields = this._el('div', 'cng-qb-row-fields');

    const column = this._el('select', 'cng-qb-column');
    column.dataset.cngField = 'column';
    column.setAttribute('aria-label', `Column, condition ${index + 1}`);
    for (const option of columnsForCondition(condition, this._columns)) {
      const node = this._el('option', '', `${option.name} (${option.type ?? option.kind})`);
      node.value = option.name;
      column.append(node);
    }
    column.value = condition.column;
    column.addEventListener('change', () => {
      this._conditions = retargetCondition(this._conditions, index, column.value, this._columns);
      this._renderRows();
      this._emit('change', this.conditions);
    });

    const op = this._el('select', 'cng-qb-operator');
    op.dataset.cngField = 'op';
    op.setAttribute('aria-label', `Operator, condition ${index + 1}`);
    for (const value of OPERATORS_BY_KIND[condition.kind] ?? []) {
      const node = this._el('option', '', OPERATOR_LABELS[value] ?? value);
      node.value = value;
      op.append(node);
    }
    op.value = condition.op;
    op.addEventListener('change', () => {
      this._conditions = patchCondition(this._conditions, index, { op: op.value });
      this._renderRows();
      this._renderActions();
      this._emit('change', this.conditions);
    });

    fields.append(column, op);

    if (needsValue(condition.op)) {
      if (condition.kind === 'boolean') {
        const select = this._el('select', 'cng-qb-value');
        select.dataset.cngField = 'value';
        select.setAttribute('aria-label', `Value, condition ${index + 1}`);
        for (const [value, text] of [['true', 'true'], ['false', 'false']]) {
          const node = this._el('option', '', text);
          node.value = value;
          select.append(node);
        }
        select.value = String(condition.value) === 'false' ? 'false' : 'true';
        select.addEventListener('change', () => {
          this._conditions = patchCondition(this._conditions, index, { value: select.value });
          this._emit('change', this.conditions);
        });
        fields.append(select);
      } else {
        const input = this._el('input', 'cng-qb-value');
        input.type = 'text';
        input.dataset.cngField = 'value';
        input.spellcheck = false;
        input.autocomplete = 'off';
        if (condition.kind === 'number') input.inputMode = 'decimal';
        input.placeholder = PLACEHOLDERS[condition.kind] ?? 'value';
        input.setAttribute('aria-label', `Value, condition ${index + 1}`);
        input.value = String(condition.value ?? '');
        // In place: no rebuild, so the caret and the IME both survive.
        input.addEventListener('input', () => {
          this._conditions = patchCondition(this._conditions, index, { value: input.value });
          this._emit('change', this.conditions);
        });
        fields.append(input);
      }
    }

    const remove = this._el('button', 'cng-qb-remove', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove condition ${index + 1}`);
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      this._conditions = removeCondition(this._conditions, index);
      this._renderRows();
      this._renderActions();
      this._emit('change', this.conditions);
      // Focus does not vanish to <body>: the row that took this one's place,
      // else the last row, else Add.
      const rows = this._rows.querySelectorAll('.cng-qb-row');
      (rows[Math.min(index, rows.length - 1)]?.querySelector('.cng-qb-column') ?? this._add).focus();
    });

    row.append(fields, remove);
    return row;
  }
}

/** Plain-English operator labels. portolan-browser builds its own from the same keys. */
const OPERATOR_LABELS = Object.freeze({
  eq: 'is',
  ne: 'is not',
  gt: 'greater than',
  gte: 'at least',
  lt: 'less than',
  lte: 'at most',
  contains: 'contains',
  starts: 'starts with',
  isNull: 'is empty',
  notNull: 'is not empty',
  intersects: 'intersects box',
  within: 'is within box',
  geoContains: 'contains box',
});

export { OPERATOR_LABELS };
