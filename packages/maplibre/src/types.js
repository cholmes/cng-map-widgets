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
 * is: a host supplies the instance, and this package declares
 * `@cngeo/geocoder-core` in neither `dependencies` nor `devDependencies`,
 * so naming that package's `SearchResult` here would be a reference
 * nothing installs. (`geocoder-control.js` does name it in one `@param`,
 * which is the same gap this effort closed for `FormatPlugin` in the
 * format packages -- left open here deliberately, and tracked, rather
 * than papered over with a dependency the runtime does not have.)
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
