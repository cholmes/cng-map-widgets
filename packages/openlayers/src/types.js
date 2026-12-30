// @cngeo/openlayers -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value. See `@cngeo/spec`'s `types.js` for why this
// file exists; the shape here is read off `OlGeocoderControl`'s
// constructor and `setMap`, the OpenLayers counterpart of
// `@cngeo/maplibre`'s `GeocoderControl`.

/**
 * How an `OlGeocoderControl` is configured. `target` is the OL `Control`
 * constructor option (an existing DOM node, or its id, to render into
 * instead of the default floating control); `element` is not accepted,
 * because the control always builds its own container and passes that as
 * OL's `element` itself. `featureProjection`
 * is the map view's projection code (e.g. `'EPSG:3857'`), forwarded to
 * `addAreaLayer`/`viewportProvider` so geometry drawn or read through this
 * control reprojects correctly; everything else mirrors
 * `@cngeo/maplibre`'s `GeocoderControlOptions`, including why `geocoder`
 * and `renderItem`'s argument are left loose (this package never depends
 * on `@cngeo/geocoder-core` either).
 * @typedef {{
 *   target?: string|HTMLElement,
 *   geocoder?: { search: Function, select?: Function, state?: string, info?: { strategy?: string }, [key: string]: unknown },
 *   placeholder?: string,
 *   limit?: number,
 *   debounceMs?: number,
 *   useViewport?: boolean,
 *   featureProjection?: string,
 *   outline?: false|Record<string, unknown>,
 *   fitBounds?: boolean|Record<string, unknown>,
 *   showAttribution?: boolean,
 *   renderItem?: (result: any) => string|HTMLElement,
 *   upgradeNoticeStrings?: Record<string, string>,
 * }} OlGeocoderControlOptions
 */

export {};
