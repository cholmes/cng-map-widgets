// @cngeo/maplibre -- renderer for `cog` layers: one Cloud-Optimized GeoTIFF,
// drawn by Development Seed's deck.gl-raster `COGLayer`. The file is read by
// range request straight from object storage and reprojected on the GPU, so a
// COG in a UTM zone needs no server and no pre-warping.
//
// `COGLayer` infers how to draw the file from the file itself (its photometric
// interpretation and sample format), which is right for a display-ready COG:
// true-colour 8-bit RGB(A), or a single band with an embedded colour table.
//
// IT IS NOT RIGHT FOR A FILE WITH MORE THAN 8 BITS A SAMPLE, and the failure
// is silent. A uint16 band becomes an `r16unorm` texture, so the shader reads
// DN / 65535; a 2016 DigitalGlobe panchromatic scene in OpenAerialMap holds
// digital numbers around 450-1200, which is 0.7-1.8% of that range -- black,
// on a layer that reports `ready` and whose tiles all load. (Measured on
// `oin-hotosm-temp.s3.amazonaws.com/57f7d13f.../57f7d28d...a89b.tif`:
// 19584x19584, 1 band, uint16, PhotometricInterpretation MinIsBlack,
// nodata 0, no GDAL STATISTICS_* tags, and no `raster:bands` anywhere in that
// collection's STAC.)
//
// So a display range has to come from somewhere, and this module takes it
// from the best source available, in this order:
//
//   1. `spec.source.rescale`, when the publisher declared statistics in STAC
//      (`@cngeo/stac`'s `rescaleFromAsset` reads `raster:bands[].statistics`).
//      Nothing is read to learn it.
//   2. The IMAGE'S OWN pixels, when nobody declared anything: the 2nd-98th
//      percentile of its smallest overview -- one tile, a few tens of KB, the
//      coarsest level the file publishes. This is per-scene, measured, and
//      says so on the layer (`ctx.note`), rather than a constant stretch
//      applied to every file alike.
//
// An 8-bit file is left exactly as it was: deck.gl's inference is right
// there, and every scene that renders correctly today goes down that path
// untouched.
//
// deck.gl's idiom is to describe layers again from state on every change;
// it diffs them by `id` and props. So `deckLayers()` builds a new layer object
// each time, with the SAME id and the SAME `source` string -- a changed
// `source` would reopen the file.

import { CngError } from '@cngeo/spec';
import { registerKnownProjections } from '../projections.js';
import { decodePoolFor } from '../decode-pool.js';

/** The percentiles an auto-measured stretch clips to. */
export const STRETCH_PERCENTILES = Object.freeze([2, 98]);

/** Above this many bits a sample, the texture is not a normalized one and this module leaves the file alone. */
const MAX_STRETCH_BITS = 16;

/** At least this share of the sampled pixels must carry data for a measurement to mean anything. */
const MIN_VALID_FRACTION = 0.01;

/**
 * A display range in the file's own digital numbers, as the fraction of a
 * `*unorm` texture's range the shader actually sees: an N-bit unsigned sample
 * reaches the fragment shader as `value / (2**N - 1)`.
 * @param {readonly number[]|null|undefined} range `[min, max]` in digital numbers.
 * @param {number} bits Bits per sample.
 * @returns {[number, number]|null} null for a range or a bit depth this cannot express.
 */
export function normalizedRescale(range, bits) {
  if (!Array.isArray(range) || range.length !== 2) return null;
  const [min, max] = range;
  if (![min, max].every((n) => typeof n === 'number' && Number.isFinite(n)) || !(max > min)) return null;
  if (!Number.isFinite(bits) || bits < 1 || bits > MAX_STRETCH_BITS) return null;
  const full = 2 ** bits - 1;
  return [min / full, max / full];
}

/**
 * The display range of one band of one decoded tile: the `[low, high]`
 * percentiles of its values, with nodata left out.
 *
 * Band 0 only. The stretch this feeds (`LinearRescale`) is one pair of
 * numbers applied to r, g and b alike, so there is nothing a per-band answer
 * could be put into; for the single-band images this exists for, band 0 is
 * the image.
 *
 * @param {{ data: ArrayLike<number>, width: number, height: number, layout?: string }} array A decoded tile's array.
 * @param {{ nodata?: number|null, samplesPerPixel?: number, low?: number, high?: number }} [options]
 * @returns {{ range: [number, number], valid: number, sampled: number }|null}
 *   null when there is too little data to say anything (all nodata, a flat
 *   tile, an array this cannot read).
 */
export function stretchFromArray(array, options = {}) {
  const data = array?.data;
  const length = data?.length;
  if (!length) return null;
  const samples = Number.isFinite(options.samplesPerPixel) && options.samplesPerPixel > 0 ? Math.trunc(options.samplesPerPixel) : 1;
  // Band-separate: band 0 is the first width*height values, one after
  // another. Pixel-interleaved: every `samples`-th value from the start.
  const separate = array.layout === 'band-separate';
  const stride = separate ? 1 : samples;
  const end = separate ? Math.min(length, (array.width ?? 0) * (array.height ?? 0) || length) : length;
  const nodata = typeof options.nodata === 'number' && Number.isFinite(options.nodata) ? options.nodata : null;
  const values = [];
  let sampled = 0;
  for (let i = 0; i < end; i += stride) {
    const v = data[i];
    sampled += 1;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (nodata !== null && v === nodata) continue;
    values.push(v);
  }
  if (!sampled || values.length < Math.max(16, sampled * MIN_VALID_FRACTION)) return null;
  values.sort((a, b) => a - b);
  const at = (p) => values[Math.min(values.length - 1, Math.max(0, Math.round(((values.length - 1) * p) / 100)))];
  const low = at(options.low ?? STRETCH_PERCENTILES[0]);
  const high = at(options.high ?? STRETCH_PERCENTILES[1]);
  if (!(high > low)) return null;
  return { range: [low, high], valid: values.length, sampled };
}

/**
 * `COGLayer` with one extra prop, `cngRescale`: a `[min, max]` pair in
 * normalized texture units that is clamped onto the colour after every stage
 * deck.gl-raster inferred for the file.
 *
 * It is APPENDED to the inferred pipeline, never a replacement for it: the
 * nodata test compares against the texture's own values and has to run first,
 * and the greyscale and colour-table expansions stay exactly as the file asks
 * for them. Which is also why this subclasses rather than passing a
 * `renderTile` prop -- that prop REPLACES the inferred pipeline, and
 * rebuilding it here would mean re-deciding photometric interpretation,
 * colour maps, masks and alpha in this file.
 *
 * `_renderTileCallback` is private to deck.gl-raster 0.10. If a later version
 * renames it, this subclass stops adding the stretch and the file draws as it
 * does today (dark) -- it does not throw. `cogSupportsStretch()` is the probe
 * that notices, so a renderer can say so on the layer instead.
 * @param {object} deck The loaded deck module set.
 */
export function rescalingCogLayer(deck) {
  const { COGLayer, gpuModules } = deck;
  const LinearRescale = gpuModules?.LinearRescale;
  if (!LinearRescale || typeof COGLayer?.prototype?._renderTileCallback !== 'function') return COGLayer;
  return class CngRescaledCOGLayer extends COGLayer {
    static layerName = 'CngRescaledCOGLayer';
    static defaultProps = { ...COGLayer.defaultProps, cngRescale: { type: 'array', value: null, compare: true, optional: true } };

    _renderTileCallback() {
      const base = super._renderTileCallback();
      const rescale = this.props.cngRescale;
      if (typeof base !== 'function' || !Array.isArray(rescale) || rescale.length !== 2) return base;
      const [rescaleMin, rescaleMax] = rescale;
      return (tile) => {
        const built = base(tile);
        const pipeline = built?.renderPipeline;
        if (!Array.isArray(pipeline)) return built;
        return { ...built, renderPipeline: [...pipeline, { module: LinearRescale, props: { rescaleMin, rescaleMax } }] };
      };
    }
  };
}

/** True when this deck module set can carry a stretch at all. @param {object} deck */
export function cogSupportsStretch(deck) {
  return Boolean(deck?.gpuModules?.LinearRescale) && typeof deck?.COGLayer?.prototype?._renderTileCallback === 'function';
}

const round = (n) => (Number.isInteger(n) ? n : Math.round(n * 100) / 100);

/** @param {import('../layer-manager.js').RendererContext} ctx */
export function cogRenderer(ctx) {
  const id = `cng-layer-${ctx.slug}`;
  const url = ctx.spec.source.url;
  /** @type {any} */
  let Layer = null;
  /** @type {object|undefined} */
  let pool;
  /** The stretch in normalized texture units, once it is known. @type {[number, number]|null} */
  let rescale = null;
  /** The file is opened once; so is this. */
  let examined = false;
  let canStretch = false;

  /**
   * The file is open and its tags are readable: decide the display range.
   * Runs once, off `onSourceLoad`, and ends in `ctx.redraw()` when it has
   * something -- the layer is already on the map by then, drawing dark.
   */
  async function examine(source) {
    if (examined) return;
    examined = true;
    const geotiff = source?.geotiff;
    const tags = geotiff?.cachedPrimaryImageTags;
    // `bitsPerSample` is read off the TIFF as a TYPED array, not a plain one
    // (`Array.isArray` is false for a Uint16Array -- which is how the first
    // version of this quietly did nothing at all on the very file it was
    // written for). Read it by index, and accept whatever array-like it is.
    const bits = Number(tags?.bitsPerSample?.[0]);
    if (!Number.isFinite(bits) || bits <= 8) return; // 8-bit: nothing to fix
    const declared = ctx.spec.source.rescale;
    if (bits > MAX_STRETCH_BITS) {
      ctx.note(`This image has ${bits}-bit samples, which this renderer cannot stretch; it may draw very dark.`);
      return;
    }
    if (!canStretch) {
      ctx.note(`This image has ${bits}-bit samples and needs a display range, which this build of deck.gl-raster cannot apply; it may draw very dark.`);
      return;
    }
    if (Array.isArray(declared)) {
      const normalized = normalizedRescale(declared, bits);
      if (normalized) {
        rescale = normalized;
        ctx.note(`Shown at ${round(declared[0])}–${round(declared[1])}, the range this scene declares (${bits}-bit pixels have no display range of their own).`);
        ctx.redraw();
        return;
      }
    }
    try {
      const measured = await measure(geotiff, tags);
      if (!measured) {
        ctx.note(`This image has ${bits}-bit samples and declares no display range, and none could be measured from its overviews; it may draw very dark.`);
        return;
      }
      rescale = normalizedRescale(measured.range, bits);
      if (!rescale) return;
      ctx.note(
        `Shown at ${round(measured.range[0])}–${round(measured.range[1])} (${STRETCH_PERCENTILES[0]}nd–${STRETCH_PERCENTILES[1]}th percentile of ${measured.valid.toLocaleString('en-US')} pixels of its smallest overview): ` +
          `${bits}-bit pixels have no display range of their own, and this scene declares none.`,
      );
      ctx.redraw();
    } catch (cause) {
      // Measuring is a best effort over the network. A failure leaves the
      // image as deck.gl drew it and says why; it is not a layer error.
      ctx.note(`The display range of this image could not be measured (${cause?.message ?? cause}); it may draw very dark.`);
    }
  }

  /** One tile of the file's smallest overview, as a display range. */
  async function measure(geotiff, tags) {
    const overviews = Array.isArray(geotiff?.overviews) ? geotiff.overviews : [];
    // The coarsest level the file publishes: for the 19584-px scenes this was
    // written for, a single 306-px tile. A file with no overviews is not
    // probed at all -- the only thing to read there is a full-resolution
    // tile, which says nothing about the rest of the image and is not small.
    const image = overviews[overviews.length - 1];
    if (!image || typeof image.fetchTile !== 'function') return null;
    const tile = await image.fetchTile(0, 0, { boundless: false, ...(pool ? { pool } : {}) });
    return stretchFromArray(tile?.array, { nodata: tags?.nodata, samplesPerPixel: tags?.samplesPerPixel });
  }

  return {
    async add() {
      const deck = await ctx.deck();
      // Both before the first layer exists, because a layer opens its file
      // as soon as deck.gl has it: the CRS of a NAIP or OpenAerialMap scene
      // must already resolve locally (projections.js), and the pool must
      // already be one this page can run (decode-pool.js).
      registerKnownProjections(deck);
      pool = await decodePoolFor(deck);
      canStretch = cogSupportsStretch(deck);
      Layer = rescalingCogLayer(deck);
    },
    remove() {
      /* nothing of its own on the map: the manager rebuilds the overlay's layer list */
    },
    setVisible() {},
    setOpacity() {},
    deckLayers(state, beforeId) {
      if (!Layer) return [];
      return [
        new Layer({
          id,
          source: url,
          visible: state.visible,
          opacity: state.opacity,
          beforeId,
          // The same object every time: one pool for the page, and no
          // changed prop for deck.gl to react to.
          ...(pool ? { pool } : {}),
          // null until the file has been looked at; a changed value is a
          // compared prop, so setting it redraws the tiles with the stretch.
          cngRescale: rescale,
          // The file is open and its tags are readable. deck.gl-raster calls
          // this once per opened source.
          onSourceLoad: (source) => {
            examine(source);
          },
          // A tile that fails (a 403, a truncated file) should not take the
          // layer down or go unseen: say so on the layer.
          onTileError: (err) => ctx.note(`Some of this image could not be loaded: ${err?.message ?? err}`),
          // A file deck.gl cannot OPEN (a 404, not a GeoTIFF) or cannot DRAW
          // (a pixel type it has no default pipeline for, such as Float32)
          // arrives here, some time after the layer was handed over. Without
          // this the layer sat in the list as "ready" with nothing on the map.
          // Returning true tells deck.gl the error is handled (it would
          // otherwise only log it).
          onError: (err) => {
            ctx.fail(
              new CngError(`"${ctx.spec.title}" could not be drawn: ${err?.message ?? err}`, 'LAYER_LOAD_FAILED', {
                cause: err,
                context: { id: ctx.spec.id, kind: ctx.spec.kind, url },
              }),
            );
            return true;
          },
        }),
      ];
    },
  };
}
