// @cngeo/stac -- internal: a date-time with no explicit zone is UTC.
//
// `new Date('2025-06-06T00:00:00')` and `Date.parse()` of the same string
// read it in the MACHINE's zone, not UTC. Stored row times (and this
// package's own query inputs -- `<input type="datetime-local">` produces
// exactly this zone-less shape) are UTC, so a reader in Los Angeles and one
// in London must get the same answer for the same query. Appending `Z`
// before parsing is what makes that true. A date-ONLY string
// (`'2025-06-06'`) is already UTC per ECMAScript and is left alone.
//
// Not exported from `src/index.js`: this is plumbing, not part of the
// package's public surface.

const ZONELESS = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * `value`, with a trailing `Z` added when it is a zone-less date-TIME
 * (so it parses as UTC instead of the reader's own zone). Anything else --
 * a date-only string, one that already names a zone or offset, or a
 * non-string -- is returned unchanged.
 * @param {unknown} value
 * @returns {unknown}
 */
export function asUtc(value) {
  return typeof value === 'string' && ZONELESS.test(value) ? `${value.replace(' ', 'T')}Z` : value;
}
