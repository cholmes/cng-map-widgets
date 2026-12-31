// @cngeo/extract-core -- what a dataset's declared CRS is, and who accepts it.
//
// Nothing in this project reprojects: there is no proj4 here, and an `Area`
// is always EPSG:4326 (`@cngeo/spec`'s `area.js`: "the only legal value").
// So the declared CRS of a table is load-bearing in exactly three places,
// and all three live or die by this module:
//
//  1. `dataset-resolve.js` -- what a collection's GeoParquet metadata says
//     the geometry column is in. It used to be laundered: any declared
//     value at all became the literal `'OGC:CRS84'`, which made a projected
//     source indistinguishable from a lon/lat one and disarmed every check
//     below.
//  2. `download.js` -- a format writer that can only write lon/lat (all of
//     today's can) must refuse a projected table, rather than write
//     easting/northing under a WGS84 label. GeoParquet is explicit that a
//     geometry column with NO `crs` key "MUST use longitude, latitude based
//     on the WGS84 datum", so a file written without one is an assertion,
//     not a shrug.
//  3. `estimate.js` / `engine-memory.js` -- a spatial filter compares a
//     lon/lat box against the file's own coordinates. Against a projected
//     file those boxes never intersect, so the "filter" silently prunes to
//     zero rows. A refusal is the honest answer.

import { CngError, isLonLatCrs } from '@cngeo/spec';

/** What a CRS that is declared, but names nothing resolvable, normalizes to. */
export const UNKNOWN_CRS = 'UNKNOWN';

/** The CRS of an `Area`, and of every box a reader types. */
export const AREA_CRS = 'EPSG:4326';

/**
 * GeoParquet's own shortcut for "this PROJJSON is lon/lat": the spec names
 * `id.authority = "EPSG"` / `id.code = 4326` as the pair a reader may
 * recognize CRS84 by. `OGC:CRS84` is the same CRS under its other name.
 * @param {string} authority
 * @param {string} code
 */
function identifierFor(authority, code) {
  return `${authority}:${code}`;
}

/**
 * The declared CRS of a geometry column, normalized to one comparable
 * string. The input is whatever the source put there: a GeoParquet
 * `columns[geom].crs` (PROJJSON object, or `null`), a plain string
 * identifier (what many producers and every STAC `proj:code` actually
 * write), or nothing at all.
 *
 * | declared | returns |
 * |---|---|
 * | absent (`undefined`, or no key) | `'OGC:CRS84'` -- the GeoParquet default, asserted by the spec |
 * | `''` or whitespace | `'OGC:CRS84'` |
 * | a lon/lat spelling (`'CRS84'`, `'EPSG:4326'`, `'WGS84'`, the OGC/EPSG URNs) | `'OGC:CRS84'` |
 * | any other string (`'EPSG:28992'`, `'SRID:0'`) | that string, trimmed, as declared |
 * | PROJJSON with an `id` (`{ authority: 'EPSG', code: 28992 }`) | `'EPSG:28992'` |
 * | PROJJSON whose `id` is EPSG:4326 / OGC:CRS84 | `'OGC:CRS84'` |
 * | PROJJSON with no `id` but a WGS84 `name` | `'OGC:CRS84'` |
 * | PROJJSON with no `id` and another name | `'UNKNOWN'` |
 * | explicit `null` | `'UNKNOWN'` -- GeoParquet: "no CRS assigned to this column (CRS is undefined or unknown)" |
 *
 * The one invariant the callers rely on: the result is a lon/lat value
 * (`isLonLatCrs`) if and only if the source really declared lon/lat.
 * `'UNKNOWN'` is deliberately not one -- an unknown planar system is not
 * WGS84, and a writer that labels it WGS84 is lying on the source's behalf.
 * @param {unknown} declared
 * @returns {string}
 */
export function normalizeDeclaredCrs(declared) {
  if (declared === undefined) return 'OGC:CRS84';
  if (declared === null) return UNKNOWN_CRS;

  if (typeof declared === 'object') {
    const obj = /** @type {Record<string, any>} */ (declared);
    const authority = obj.id?.authority;
    const code = obj.id?.code;
    if (typeof authority === 'string' && (typeof code === 'string' || typeof code === 'number')) {
      const id = identifierFor(authority.trim().toUpperCase(), String(code).trim());
      return isLonLatCrs(id) ? 'OGC:CRS84' : id;
    }
    // No usable identifier. The name is the only other thing a reader could
    // go on, and only the WGS84 ones are safe to act on: anything else
    // stays UNKNOWN rather than being guessed into a lie.
    if (typeof obj.name === 'string' && isLonLatCrs(obj.name.replace(/\s*\(CRS84\)\s*$/i, ''))) return 'OGC:CRS84';
    return UNKNOWN_CRS;
  }

  const text = String(declared).trim();
  if (text === '') return 'OGC:CRS84';
  return isLonLatCrs(text) ? 'OGC:CRS84' : text;
}

/**
 * Whether a format's `capabilities.crs` admits this table's CRS.
 *
 * Two escape hatches, both for a plugin this package does not own: a
 * capability list containing `'*'` says "any CRS, I write what I am given",
 * and a MISSING or empty list is no claim at all and is not treated as a
 * refusal (a third-party plugin written before this gate existed keeps
 * working).
 * @param {readonly string[]|undefined} accepted
 * @param {string} crs
 * @returns {boolean}
 */
export function formatAcceptsCrs(accepted, crs) {
  if (!Array.isArray(accepted) || accepted.length === 0) return true;
  if (accepted.includes('*')) return true;
  const want = String(crs).trim().toUpperCase();
  if (accepted.some((c) => String(c).trim().toUpperCase() === want)) return true;
  // The lon/lat family is one CRS under several names: a format that lists
  // `OGC:CRS84` accepts `EPSG:4326` and the bare `CRS84` too.
  return isLonLatCrs(crs) && accepted.some((c) => isLonLatCrs(c));
}

/**
 * The central gate `download()` applies before a single byte is written:
 * the dataset's declared CRS against the chosen format's own declaration.
 * Throws `DATASET_CRS_UNSUPPORTED` (the code `@cngeo/spec` has declared
 * since the error taxonomy was written, and which nothing used to throw).
 *
 * Writers keep their own equivalent check -- this gate is the one that
 * fires first, and theirs is what still protects a writer driven directly.
 * @param {{ id: string, capabilities?: { crs?: readonly string[] } }} format
 * @param {string|undefined|null} crs
 * @returns {void}
 */
export function assertFormatSupportsCrs(format, crs) {
  const declared = crs == null ? 'OGC:CRS84' : String(crs);
  const accepted = format?.capabilities?.crs;
  if (formatAcceptsCrs(accepted, declared)) return;
  const list = (accepted ?? []).join(', ');
  throw new CngError(
    `This dataset's geometry is declared in ${describeCrs(declared)}, and the "${format.id}" format writes ${list || 'lon/lat'} only. ` +
      'Nothing here reprojects — convert the source to lon/lat (OGC:CRS84), or choose a format that writes its own CRS.',
    'DATASET_CRS_UNSUPPORTED',
    { context: { crs: declared, format: format?.id, accepted: accepted ? [...accepted] : [] } },
  );
}

/**
 * The guard a spatial filter needs: an `Area` is always EPSG:4326, so a box
 * or polygon cannot be compared with a projected file's own coordinates.
 * Without this the comparison still runs and prunes everything, reporting a
 * successful download of zero rows -- the quietest wrong answer in the
 * whole pipeline.
 * @param {string|undefined|null} crs - the table's declared CRS.
 * @param {unknown} area - the Area, or null when there is no spatial filter.
 * @returns {void}
 */
export function assertSpatialFilterCrs(crs, area) {
  if (!area) return;
  const declared = crs == null ? 'OGC:CRS84' : String(crs);
  if (isLonLatCrs(declared)) return;
  throw new CngError(
    `A spatial filter is expressed in ${AREA_CRS} (lon/lat), and this dataset's geometry is declared in ${describeCrs(declared)}. ` +
      'Nothing here reprojects, so the two cannot be compared — the filter would match no rows at all. Drop the area filter, or use a lon/lat source.',
    'DATASET_CRS_UNSUPPORTED',
    { context: { crs: declared, areaCrs: AREA_CRS } },
  );
}

/** How a CRS reads in a message: the marker needs words, an identifier does not. */
function describeCrs(crs) {
  return crs === UNKNOWN_CRS ? 'an unknown CRS (the source declares one, but names no authority code)' : `"${crs}"`;
}
