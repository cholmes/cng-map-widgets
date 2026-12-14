// @cngeo/maplibre -- renderer for `raster-tiles` layers: a server-rendered
// XYZ raster tileset, as a plain MapLibre `{type: 'raster'}` source.
//
// The cheapest renderer in the package, and deliberately so. This is the tier
// of the seamless raster ladder that a tiles service has already done all the
// work for: no deck.gl, no range reads, no reprojection, no decode worker --
// MapLibre's own raster pipeline, which every basemap already uses. A page
// whose collection resolves to a server mosaic therefore draws imagery
// without fetching the 0.43 MiB deck.gl bundle at all.
//
// The tile templates are inlined in the LayerSpec rather than given to
// MapLibre as a TileJSON URL (`url:`), which would cost a second fetch of the
// document per layer and leave the layer silently empty when it 404s; the
// spec's own validation is what checks them.

import { addPlan, removePlan, setPlanOpacity, setPlanVisible } from './style-layers.js';
import { creditSources } from '../layer-attribution.js';

/** @param {import('../layer-manager.js').RendererContext} ctx */
export function rasterTilesRenderer(ctx) {
  const sourceId = `cng-layer-${ctx.slug}--raster`;
  const source = ctx.spec.source;
  const plan = {
    sources: creditSources(
      {
        [sourceId]: {
          type: 'raster',
          tiles: [...source.tiles],
          // The service bakes 256-pixel tiles; MapLibre's own default is 512,
          // so a missing `tileSize` would draw every tile at half scale.
          tileSize: source.tileSize ?? 256,
          ...(source.minzoom === undefined ? {} : { minzoom: source.minzoom }),
          ...(source.maxzoom === undefined ? {} : { maxzoom: source.maxzoom }),
          ...(source.bounds ? { bounds: [...source.bounds] } : {}),
          ...(source.attribution ? { attribution: source.attribution } : {}),
          scheme: source.scheme === 'tms' ? 'tms' : 'xyz',
        },
      },
      ctx.spec.attribution,
    ),
    layers: [
      {
        id: `cng-layer-${ctx.slug}`,
        type: 'raster',
        source: sourceId,
        // The source's own zoom range is what bounds the REQUESTS; the layer's
        // is what bounds the drawing, and MapLibre over-zooms a raster source
        // past its maxzoom by default. Both are set from the TileJSON so a
        // tier that the ladder says owns z0-10 does not blur on over z11.
        ...(source.minzoom === undefined ? {} : { minzoom: source.minzoom }),
        ...(source.maxzoom === undefined ? {} : { maxzoom: Math.min(24, source.maxzoom + 1) }),
        paint: { 'raster-opacity': 1 },
      },
    ],
  };

  return {
    async add(state) {
      addPlan(ctx.map, plan, state);
    },
    remove() {
      removePlan(ctx.map, plan);
    },
    setVisible: (visible) => setPlanVisible(ctx.map, plan, visible),
    setOpacity: (opacity) => setPlanOpacity(ctx.map, plan, opacity),
    styleLayerIds: () => plan.layers.map((l) => l.id),
  };
}
