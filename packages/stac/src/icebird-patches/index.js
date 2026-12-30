// Local patches for defects in icebird and the libraries it uses.
//
// Each patch wraps the icebird *resolver* -- the object icebird reads every
// file of a table through -- and lives in its own module. README.md in this
// folder lists the defects, how to check whether each is still needed, and
// the removal steps. `iceberg-table.js` gets its resolver from
// `patchedResolver()` and from nowhere else; no other module imports a patch.
//
// The whole folder is meant to be deletable. It is ported from
// portolan-browser's `src/utils/icebirdPatches/` (ISC), PR #150.

import { avroSafeResolver } from './avro-deflate.js';
import { locationPrefix, rebasedResolver } from './rebase-location.js';
import { verifiedResolver } from './short-reads.js';

export { locationPrefix };
export { rebasePath, rebasedResolver } from './rebase-location.js';
export { avroDeflateToNull, hasAvroMagic, avroSafeResolver, MAX_INFLATED_BYTES } from './avro-deflate.js';
export { verifiedResolver, SHORT_READ_RETRIES } from './short-reads.js';

/**
 * The patches in the order they wrap the resolver, innermost first.
 *
 * `rebase-location` must be innermost: the others see the paths icebird asks
 * for. `avro-deflate` must be outermost: it reads each `.avro` file in full
 * through the other patches.
 */
export const ICEBIRD_PATCHES = Object.freeze([
  { name: 'rebase-location', wrap: (base, rebase) => rebasedResolver(base, rebase) },
  { name: 'short-reads', wrap: (base) => verifiedResolver(base) },
  { name: 'avro-deflate', wrap: (base) => avroSafeResolver(base) },
]);

/**
 * Wrap an icebird resolver with every patch in `patches`.
 *
 * Returns the resolver and a `rebase` object. Set `rebase.from` to
 * `locationPrefix(metadata)` once the metadata has been read; before that the
 * rebase-location patch passes every path through.
 *
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 * @param {string} tableUrl The table root URL, without a trailing slash.
 * @param {ReadonlyArray<{name: string, wrap: Function}>} [patches] For a patch-check script only.
 */
export function patchedResolver(base, tableUrl, patches = ICEBIRD_PATCHES) {
  const rebase = { from: null, to: tableUrl };
  const resolver = patches.reduce((inner, patch) => patch.wrap(inner, rebase), base);
  return { resolver, rebase };
}
