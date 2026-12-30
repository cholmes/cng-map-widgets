// @cngeo/maplibre -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value. See `@cngeo/spec`'s `types.js` for why this
// file exists; the shape here is read off `GeocoderControl`'s constructor
// and `onAdd`, which is the only place every one of these options is read.

/**
 * How a `GeocoderControl` is configured. `geocoder` is left loose
 * (`@cngeo/geocoder-core`'s `Geocoder`, but this package never imports
 * that package by name, to avoid a bundler dependency on it here -- a demo
 * page supplies the instance). `outline: false` skips `addAreaLayer`
 * entirely; any other value is forwarded to it as style options.
 * `fitBounds` takes a MapLibre `fitBounds` options object, or `true`/
 * `undefined` for its defaults, or `false` to skip fitting altogether.
 * `renderItem`'s `result` is left as `any` for the same reason `geocoder`
 * is: this package never depends on `@cngeo/geocoder-core`, so it cannot
 * name that package's `SearchResult` type, only shape-match it at runtime
 * (`featureId`, `name`, `rank`, …, as `renderDefaultOption` reads them).
 * @typedef {{
 *   geocoder?: { search: Function, select?: Function, state?: string, info?: { strategy?: string }, [key: string]: unknown },
 *   placeholder?: string,
 *   limit?: number,
 *   debounceMs?: number,
 *   useViewport?: boolean,
 *   outline?: false|Record<string, unknown>,
 *   fitBounds?: boolean|Record<string, unknown>,
 *   showAttribution?: boolean,
 *   renderItem?: (result: any) => string|HTMLElement,
 *   upgradeNoticeStrings?: Record<string, string>,
 * }} GeocoderControlOptions
 */

export {};
