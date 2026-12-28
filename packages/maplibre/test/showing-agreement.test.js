// The "now showing" line is stated twice -- once in `@cngeo/stac`'s
// `showingAt`, which is the rule, and once inside the seamless raster layer,
// which cannot import it: `@cngeo/maplibre` must not depend on `@cngeo/stac`
// (the §3.1 package-grain rule, the same one that makes
// `layersFromCollection` an injected argument in `add-providers.test.js`).
//
// A TEST may import both, because a test is not shipped and depends on
// nothing at run time. So this is where the two copies are held together:
// every tier, at every zoom, with and without drawn items and footprints,
// must produce the same line. They had already drifted once ("Finding the
// source images…" against "Loading the source images…") before anything
// compared them.
//
// The ONE deliberate difference is asserted here too, so it stays deliberate:
// a map knows whether its read is still running and a plan does not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { showingAt, seamlessTiers } from '@cngeo/stac';
import { readFileSync } from 'node:fs';
import { createFakeMap, fakeDeckModules } from './helpers/fake-map.js';
import { LayerManager } from '../src/layer-manager.js';
import { createSelectionStore } from '../src/selection-store.js';
import { createSeamlessRasterLayer } from '../src/seamless-raster-layer.js';
import { DECK_REQUIRED_EXPORTS } from '../src/deck-loader.js';
import '../src/index.js';

const ftw = JSON.parse(readFileSync(new URL('../../stac/test/fixtures/ftw-raster-2024.collection.json', import.meta.url), 'utf8'));
const FTW_URL = 'https://data.source.coop/ftw/global-data-2e/raster/2024/collection.json';

/** The layer's own copy of the rule, driven by setting the state it reads. */
function describerFor(plan) {
  const map = createFakeMap();
  map.getBounds = () => ({ toArray: () => [[-1, 50], [1, 52]] });
  const manager = new LayerManager(map, { loadDeck: async () => fakeDeckModules(DECK_REQUIRED_EXPORTS) });
  const layer = createSeamlessRasterLayer({ map, manager, plan, store: createSelectionStore({}), search: null });
  return {
    layer,
    /** What the layer would say at this zoom, with these counts drawn. */
    at(zoom, { items = 0, footprints = 0, status = 'ready' } = {}) {
      Object.assign(layer.state, {
        zoom,
        status,
        items: Array.from({ length: items }, (_, i) => ({ id: `s${i}`, title: `s${i}`, href: 'https://x/', layerId: `l${i}` })),
        footprints,
      });
      return layer.describeShowing();
    },
  };
}

const CASES = [
  { items: 0, footprints: 0 },
  { items: 1, footprints: 0 },
  { items: 3, footprints: 12 },
  { items: 0, footprints: 1 },
  { items: 0, footprints: 9 },
];

async function agreeOn(plan, zooms) {
  const { layer, at } = describerFor(plan);
  for (const zoom of zooms) {
    for (const counts of CASES) {
      // `status: 'reading'` is the one state the plan cannot represent, and
      // it is covered by its own assertion below.
      const mine = at(zoom, { ...counts, status: 'ready' });
      const theirs = showingAt(plan, zoom, counts);
      // An item tier in play with nothing drawn is the documented exception.
      if (theirs.tier === 'items' && counts.items === 0) {
        assert.equal(mine.line, 'No source image covers this view.', `z${zoom} ${JSON.stringify(counts)}`);
        assert.equal(theirs.line, 'Loading the source images for this view…');
        assert.equal(mine.source, theirs.source, 'and they still agree on whether it is source data');
        assert.equal(mine.tier, theirs.tier);
        continue;
      }
      assert.deepEqual(mine, theirs, `z${zoom} ${JSON.stringify(counts)}`);
    }
  }
  layer.destroy();
}

test('the layer and showingAt say the same thing about the FTW ladder', async () => {
  const plan = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  await agreeOn(plan, [0, 3, 6.5, 7, 9, 10, 10.5, 12, 18, 22, 23]);
});

test('…about a no-overview ladder, where footprints are the low-zoom tier', async () => {
  const plan = await seamlessTiers({ ...ftw, assets: { mirror: ftw.assets.mirror } }, { baseUrl: FTW_URL });
  await agreeOn(plan, [0, 4, 9, 10, 14, 22]);
});

test('…about a server mosaic, including where it becomes source data', async () => {
  const plan = {
    id: 'm', title: 'M', collectionUrl: FTW_URL,
    mosaic: { overlap: false, asset: 'data', sliceProperty: null, sliceType: null, series: null, slices: [] },
    selection: { slice: null, sort: null, where: [] },
    zooms: { native: 16, item: 10, footprint: 7 },
    seamless: true, skipped: [], attribution: [],
    tiers: [{
      tier: 'mosaic', source: 'server', minzoom: 0, maxzoom: 16, why: 'one mosaic',
      spec: { spec: 'cng-layer/1.0', id: 'm:mosaic', title: 'm', kind: 'raster-tiles', source: { tiles: ['https://t/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 0, maxzoom: 16 }, attribution: [] },
    }],
  };
  await agreeOn(plan, [0, 8, 15, 15.9, 16, 20]);
});

test('…and about a ladder with nothing in it, or nothing at this zoom', async () => {
  const empty = await seamlessTiers({ type: 'Collection', id: 'empty', assets: {} }, { baseUrl: FTW_URL });
  await agreeOn(empty, [0, 5, 12]);
  const high = await seamlessTiers({ ...ftw, assets: { mirror: ftw.assets.mirror } }, { baseUrl: FTW_URL, footprintZoom: 6 });
  await agreeOn(high, [0, 3, 5]);
});

test('the one difference is the one a plan cannot know, and it is spelled once', async () => {
  const plan = await seamlessTiers(ftw, { baseUrl: FTW_URL });
  const { layer, at } = describerFor(plan);
  assert.equal(at(12, { items: 0, status: 'reading' }).line, 'Loading the source images for this view…');
  assert.equal(at(12, { items: 0, status: 'reading' }).line, showingAt(plan, 12, { items: 0 }).line, 'while it is reading, the two agree exactly');
  assert.equal(at(12, { items: 0, status: 'ready' }).line, 'No source image covers this view.');
  layer.destroy();
});
