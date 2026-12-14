// The `raster-tiles` renderer: a server-rendered XYZ tileset as a plain
// MapLibre raster source. The cheapest renderer here, and the one the
// wall-to-wall class of catalog needs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeMap } from './helpers/fake-map.js';
import { LayerManager } from '../src/layer-manager.js';
import '../src/index.js';

const spec = (overrides = {}) => ({
  spec: 'cng-layer/1.0',
  id: 'ftw/mosaic',
  title: 'FTW 2024 — mosaic',
  kind: 'raster-tiles',
  source: {
    tiles: ['https://tiles.example.org/raster/x/natural/{z}/{x}/{y}.png'],
    tileSize: 256,
    minzoom: 0,
    maxzoom: 16,
    bounds: [-180, -56, 180, 81],
    attribution: 'Fields of the World',
    ...overrides,
  },
  attribution: [{ text: 'Fields of the World', url: 'https://fieldsofthe.world/', shareAlike: false }],
});

test('it becomes one MapLibre raster source and one raster layer', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map);
  await manager.add(spec());
  const sourceId = map.sourceIds().find((id) => id.endsWith('--raster'));
  const source = map.getSource(sourceId);
  assert.equal(source.type, 'raster');
  assert.deepEqual(source.tiles, ['https://tiles.example.org/raster/x/natural/{z}/{x}/{y}.png']);
  assert.equal(source.tileSize, 256);
  assert.equal(source.minzoom, 0);
  assert.equal(source.maxzoom, 16);
  assert.deepEqual(source.bounds, [-180, -56, 180, 81]);
  assert.equal(source.scheme, 'xyz');
  const layer = map.getStyle().layers.find((l) => l.id.startsWith('cng-layer-'));
  assert.equal(layer.type, 'raster');
  assert.equal(layer.source, sourceId);
  manager.destroy();
});

test('no deck.gl: a mosaic page never fetches the bundle', async () => {
  // The whole point of this renderer existing rather than drawing the tiles
  // through deck.gl like a COG.
  let loaded = false;
  const map = createFakeMap();
  const manager = new LayerManager(map, {
    loadDeck: async () => {
      loaded = true;
      throw new Error('deck.gl should not be loaded for a raster tileset');
    },
  });
  await manager.add(spec());
  assert.equal(loaded, false);
  assert.equal(manager.deckLayers().length, 0);
  manager.destroy();
});

test('a missing tileSize falls back to 256, not MapLibre\'s own 512', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map);
  const { source, ...rest } = spec();
  const { tileSize, ...noSize } = source;
  await manager.add({ ...rest, source: noSize });
  assert.equal(map.getSource(map.sourceIds().find((id) => id.endsWith('--raster'))).tileSize, 256);
  manager.destroy();
});

test('the credit rides on the source, so MapLibre\'s own attribution control shows it', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map);
  await manager.add(spec());
  const source = map.getSource(map.sourceIds().find((id) => id.endsWith('--raster')));
  // The source's OWN attribution string wins over the spec's, as
  // `creditSources` specifies: it is what the service published.
  assert.equal(source.attribution, 'Fields of the World');
  manager.destroy();
});

test('visibility and opacity reach the raster layer', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map);
  await manager.add(spec());
  const id = map.getStyle().layers.find((l) => l.id.startsWith('cng-layer-')).id;
  manager.setVisible('ftw/mosaic', false);
  assert.equal(map.getLayoutProperty(id, 'visibility'), 'none');
  manager.setOpacity('ftw/mosaic', 0.5);
  assert.equal(map.getPaintProperty(id, 'raster-opacity'), 0.5);
  manager.destroy();
});

test('a spec with no tiles is refused before anything reaches the map', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map);
  const { source, ...rest } = spec();
  await assert.rejects(() => manager.add({ ...rest, source: { ...source, tiles: [] } }), /source\.tiles/);
  await assert.rejects(() => manager.add({ ...rest, source: { ...source, tiles: ['/relative/{z}/{x}/{y}.png'] } }), /absolute http\(s\) URL/);
  assert.equal(map.sourceIds().length, 0);
  manager.destroy();
});

test('it is put back after map.setStyle(), like every other style renderer', async () => {
  const map = createFakeMap();
  const manager = new LayerManager(map);
  await manager.add(spec());
  map.simulateSetStyle();
  await manager.settled();
  assert.equal(map.sourceIds().some((id) => id.endsWith('--raster')), true);
  manager.destroy();
});
