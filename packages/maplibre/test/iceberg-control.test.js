import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IcebergControl } from '../src/iceberg-control.js';
import { icebergAddProvider } from '../src/add-providers.js';

// What of the Iceberg panel can be pinned without a browser.
//
// No unit test in this package builds a DOM for a control: the panels here
// (geocoder, timeline, imagery, catalog) are checked in a real browser by the
// examples/*/verify.mjs scripts, which assert on the actual map source data
// and fail on any console error. The Iceberg panel is checked the same way, by
// examples/iceberg-viewer/verify.mjs -- that is where "the directory input
// carries webkitdirectory", "a title containing markup appears as text" and
// "the snapshot picker redraws the map" belong, because a stub DOM can only
// confirm that this file calls the methods the stub was given.
//
// So this file covers the two things that need no DOM at all -- the control's
// refusal to exist without a layer stack, and the add-provider that puts it
// behind the layer panel's Add button -- plus the provider's own fallback
// form, over the same kind of minimal element stub that
// layer-control-loader.test.js uses for a stylesheet.

test('a panel with no layer stack to drive is refused, not built', () => {
  assert.throws(() => new IcebergControl(), (err) => err.code === 'LAYER_INVALID' && err.context.field === 'manager');
  assert.throws(() => new IcebergControl({}), (err) => err.code === 'LAYER_INVALID');
});

test('a panel is built from a manager alone', () => {
  const control = new IcebergControl({ manager: { on: () => () => {}, list: () => [] } });
  assert.equal(typeof control.onAdd, 'function');
  assert.equal(typeof control.show, 'function');
});

// --- the add-provider, given a panel ---------------------------------------

test('with an Iceberg panel, the provider closes the Add menu and brings the panel forward', () => {
  const shown = [];
  const closed = [];
  const provider = icebergAddProvider({ show: () => shown.push(true) });
  assert.equal(provider.id, 'iceberg');
  assert.match(provider.label, /Iceberg/);

  provider.open({ close: () => closed.push(true) });

  assert.deepEqual(shown, [true]);
  assert.deepEqual(closed, [true], 'the menu gets out of the way');
});

test('the provider label can be renamed, as every other provider\'s can', () => {
  assert.equal(icebergAddProvider({ show() {} }, { label: 'Open a lakehouse table…' }).label, 'Open a lakehouse table…');
});

// --- the add-provider's own form -------------------------------------------

/** The least DOM the provider's form touches. Enough to drive a submit. */
function stubDom() {
  const make = (tag) => {
    const listeners = new Map();
    const node = {
      tag,
      children: [],
      className: '',
      textContent: '',
      value: '',
      attributes: {},
      focused: false,
      ownerDocument: null,
      appendChild(child) {
        node.children.push(child);
        return child;
      },
      append(...kids) {
        node.children.push(...kids);
      },
      setAttribute(name, value) {
        node.attributes[name] = value;
      },
      addEventListener(event, handler) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(handler);
      },
      focus() {
        node.focused = true;
      },
      async dispatch(event, payload = {}) {
        for (const handler of [...(listeners.get(event) ?? [])]) await handler({ preventDefault() {}, ...payload });
      },
      /** The first descendant with this tag, depth first. */
      find(wanted) {
        for (const child of node.children) {
          if (child?.tag === wanted) return child;
          const deeper = child?.find?.(wanted);
          if (deeper) return deeper;
        }
        return null;
      },
      findAll(wanted) {
        const out = [];
        for (const child of node.children) {
          if (child?.tag === wanted) out.push(child);
          out.push(...(child?.findAll?.(wanted) ?? []));
        }
        return out;
      },
    };
    return node;
  };
  const doc = { createElement: make };
  const anchor = make('div');
  anchor.ownerDocument = doc;
  return { doc, anchor, make };
}

const stubManager = () => {
  const added = [];
  return {
    added,
    list: () => [],
    handle: () => null,
    on: () => () => {},
    add: async (spec) => {
      added.push(spec);
      return { id: spec.id, status: 'ready' };
    },
  };
};

test('with no panel, the provider builds a form that resolves a URL and adds what it found', async () => {
  const { anchor } = stubDom();
  const manager = stubManager();
  const closed = [];
  const asked = [];
  const provider = icebergAddProvider(undefined, {
    resolveInput: async (input) => {
      asked.push(input);
      return { kind: 'table', url: input, tables: [{ url: input, title: 'Dams', rowCount: 20000, snapshotId: '300' }] };
    },
  });

  provider.open({ manager, anchor, close: () => closed.push(true) });
  const form = anchor.find('form');
  const input = form.find('input');
  assert.equal(input.focused, true, 'the cursor is in the field');

  input.value = 'https://example.org/warehouse/dams/metadata/v4.metadata.json';
  await form.dispatch('submit');

  assert.deepEqual(asked, ['https://example.org/warehouse/dams/metadata/v4.metadata.json']);
  assert.equal(manager.added.length, 1);
  assert.equal(manager.added[0].kind, 'iceberg');
  assert.equal(manager.added[0].source.snapshotId, '300');
  assert.deepEqual(closed, [true], 'a clean add closes the form');
});

test('the form says so when the URL holds no Iceberg table, and stays open', async () => {
  const { anchor } = stubDom();
  const manager = stubManager();
  const closed = [];
  const provider = icebergAddProvider(undefined, { resolveInput: async () => ({ kind: 'catalog', url: 'c', tables: [] }) });

  provider.open({ manager, anchor, close: () => closed.push(true) });
  const form = anchor.find('form');
  form.find('input').value = 'https://example.org/catalog.json';
  await form.dispatch('submit');

  const status = form.children.find((c) => c.attributes.role === 'status');
  assert.match(status.textContent, /No Iceberg tables/);
  assert.deepEqual(closed, []);
  assert.deepEqual(manager.added, []);
});

test('a coded failure is shown in the form, not thrown at the page', async () => {
  const { anchor } = stubDom();
  const { CngError } = await import('@cngeo/spec');
  const provider = icebergAddProvider(undefined, {
    resolveInput: async () => {
      throw new CngError('no metadata/version-hint.text, and that URL is not a STAC document', 'ICEBERG_METADATA_NOT_FOUND', {});
    },
  });

  provider.open({ manager: stubManager(), anchor, close: () => assert.fail('a failure must not close the form') });
  const form = anchor.find('form');
  form.find('input').value = 'https://example.org/not-a-table';
  await form.dispatch('submit');

  const status = form.children.find((c) => c.attributes.role === 'status');
  assert.match(status.textContent, /version-hint\.text/);
});

test('the form offers a way out: Cancel, and Escape', async () => {
  const { anchor } = stubDom();
  const closed = [];
  icebergAddProvider(undefined, { resolveInput: async () => ({ kind: 'table', url: 'u', tables: [] }) }).open({
    manager: stubManager(),
    anchor,
    close: () => closed.push(true),
  });
  const form = anchor.find('form');
  const cancel = form.findAll('button').find((b) => b.textContent === 'Cancel');

  await cancel.dispatch('click');
  await form.dispatch('keydown', { key: 'Escape' });

  assert.deepEqual(closed, [true, true]);
});
