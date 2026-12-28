// @cngeo/maplibre -- renderer for `geojson` layers: inline GeoJSON or a URL,
// drawn as a MapLibre geojson source with a default style (fill, outline and
// points, each filtered to its own geometry type).
//
// A URL is fetched HERE rather than handed to MapLibre as `data: url`.
// MapLibre reports a 404 or an HTML error page on a geojson source only as a
// map `error` event, so the layer stayed in the list as `ready` with nothing
// drawn -- the failure pmtiles-vector.js reads the archive header to prevent.

import { CngError } from '@cngeo/spec';
import { defaultGeojsonLayers } from './style-plan.js';
import { addPlan, removePlan, setPlanOpacity, setPlanVisible } from './style-layers.js';
import { creditSources } from '../layer-attribution.js';

/** The document at `url`, or the error a user should see. */
async function fetchGeojson(ctx, url, signal) {
  let value;
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    value = await response.json();
  } catch (cause) {
    // An abort is the layer being removed mid-load; the manager discards the
    // entry without reporting it, so the code it carries never shows.
    throw new CngError(`The GeoJSON for "${ctx.spec.title}" could not be read: ${cause?.message ?? cause}`, 'LAYER_LOAD_FAILED', {
      cause,
      context: { id: ctx.spec.id, kind: ctx.spec.kind, url },
    });
  }
  if (!value || typeof value !== 'object' || typeof value.type !== 'string') {
    throw new CngError(`"${ctx.spec.title}" is not a GeoJSON document: what ${url} returned has no \`type\`.`, 'LAYER_LOAD_FAILED', {
      context: { id: ctx.spec.id, kind: ctx.spec.kind, url },
    });
  }
  return value;
}

/** @param {import('../layer-manager.js').RendererContext} ctx */
export function geojsonRenderer(ctx) {
  const source = `cng-layer-${ctx.slug}--data`;
  const url = ctx.spec.source.data === undefined ? ctx.spec.source.url : undefined;
  // `style.color` is the one thing this renderer takes from a spec's style: a
  // layer that is an INDEX of other layers (the seamless raster layer's
  // footprints, which `ImagerySearchControl` already colours with its own
  // `footprintColor`) has to be told apart from the data under it. Everything
  // else about a default style stays the default's.
  const color = typeof ctx.spec.style?.color === 'string' ? ctx.spec.style.color : undefined;
  const planFor = (data) => ({
    sources: creditSources({ [source]: { type: 'geojson', data } }, ctx.spec.attribution),
    layers: defaultGeojsonLayers({ slug: ctx.slug, source, ...(color ? { color } : {}) }),
  });
  /** Built once; a basemap change re-adds from it without fetching again. */
  let plan = url ? null : planFor(ctx.spec.source.data);
  /** @type {AbortController|null} */
  let fetching = null;

  return {
    async add(state) {
      if (!plan) {
        fetching = new AbortController();
        try {
          plan = planFor(await fetchGeojson(ctx, url, fetching.signal));
        } finally {
          fetching = null;
        }
      }
      addPlan(ctx.map, plan, state);
    },
    remove() {
      fetching?.abort();
      if (plan) removePlan(ctx.map, plan);
    },
    // The manager calls this instead of remove() while the layer is still
    // loading: a fetch in flight for a layer nobody wants any more is work
    // and bytes spent for nothing.
    cancel: () => fetching?.abort(),
    setVisible: (visible) => {
      if (plan) setPlanVisible(ctx.map, plan, visible);
    },
    setOpacity: (opacity) => {
      if (plan) setPlanOpacity(ctx.map, plan, opacity);
    },
    styleLayerIds: () => (plan ? plan.layers.map((l) => l.id) : []),
  };
}
