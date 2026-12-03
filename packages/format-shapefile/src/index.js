// @cngeo/format-shapefile -- public entry point.
//
// Zero dependencies, zero wasm: register it eagerly, no CDN fetch needed.
//
//   import { registerFormat } from '@cngeo/extract-core';
//   import { createShapefileFormat } from '@cngeo/format-shapefile';
//   registerFormat(createShapefileFormat());
//
// A tiny `shapefileFormatDescriptor` (extract-core's lazy-registration
// shape) is also exported for a host page that wants every non-built-in
// format listed uniformly through `registerLazyFormat` -- its `load()`
// resolves immediately (there is nothing to fetch), so this costs nothing
// beyond the registry bookkeeping.
//
// ONE FORMAT ID, TWO MEMORY PROFILES. The writer streams: it spools each
// component file's body out of the heap as rows arrive and assembles the
// `.shp.zip` at `close()` (see shapefile-writer.js and spool.js). Where
// it has somewhere to spool to -- OPFS in a browser, a temp file in Node
// -- it is `streaming: true` / `memoryFactor: 0`, bounded by Shapefile's
// own 2 GiB component limit (`capabilities.maxOutputBytes`) rather than by
// a memory budget. Where it has not, the bodies stay in the heap and it
// declares `memoryFactor: 1.2`.
//
// WHY THE DESCRIPTOR STAYS CONSERVATIVE UNTIL PROBED -- the same rule
// @cngeo/format-gpkg's OPFS path follows, for the same reason.
// extract-core reads a format's `capabilities` from whichever object it
// has: the loaded plugin once `resolveFormat()` has run, the lazy
// descriptor before that (`estimate.js`). There is no way to say
// "capabilities known only after an async probe", so the descriptor
// declares the FALLBACK path's numbers, which can only ever
// under-promise, and the loaded plugin -- the authority for every
// `download()` -- declares what the probe actually chose.
//
// A UI that shows an estimate BEFORE the first download would otherwise
// see the heap-bound ceiling even where it can stream, so
// `probeShapefilePath()` is exported: call it once at startup (it costs
// one 4-byte write and delete in OPFS, and nothing at all in Node) and it
// updates this descriptor in place. `load()` awaits the same cached
// probe, so calling it is an optimization, never a correctness
// requirement.

export const VERSION = '0.4.0';

export {
  createShapefileFormat,
  estimateShapefileBytes,
  SPOOL_CAPABILITIES,
  MEMORY_CAPABILITIES,
  SHAPEFILE_SIZE_WARN_BYTES,
} from './shapefile-writer.js';
export { writeDbf, dbfFields, dbfHeader, dbfRecord, dbfRecordLength, dbfHeaderLength, createWarningCollector, DBF_EOF } from './dbf.js';
export { SHAPE_TYPE, shapeFamilyOf, polygonRingsForShapefile, buildShapeRecordContent, assembleShpShx, shpHeader, shpRecordHeader, shxRecord } from './shp.js';
export { writeZipStored, zipStoredStream } from './zip.js';
export { crc32, crc32Update, crc32Final, crc32Combine } from './crc32.js';
export {
  memorySpool,
  nodeSpool,
  opfsSpool,
  probeOpfs,
  probeNodeFs,
  probeSpoolBackend,
  spoolFactory,
  spoolWriteError,
  sweepOpfsSpools,
  CHUNK_BYTES,
  SPOOL_DIR,
  SPOOL_SWEEP_MIN_AGE_MS,
} from './spool.js';
export { wkbToGeoJson } from './wkb-decode.js';

import { createShapefileFormat, estimateShapefileBytes, SPOOL_CAPABILITIES, MEMORY_CAPABILITIES } from './shapefile-writer.js';
import { probeSpoolBackend, spoolFactory } from './spool.js';

/** @type {Promise<{ path: 'spool'|'memory', backend: 'opfs'|'node'|'memory', reason: string|null }>|null} */
let probePromise = null;

/**
 * Which path this environment will use, probed once and cached. Updates
 * `shapefileFormatDescriptor` in place as a side effect, so a format
 * picker and `estimate()` see the real numbers.
 *
 * Never rejects: every refusal is a `reason` beside `path: 'memory'`.
 *
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ path: 'spool'|'memory', backend: 'opfs'|'node'|'memory', reason: string|null }>}
 */
export function probeShapefilePath(options = {}) {
  if (options.force) probePromise = null;
  if (!probePromise) {
    probePromise = probeSpoolBackend(options).then(({ backend, reason }) => {
      const decided = { path: backend === 'memory' ? /** @type {const} */ ('memory') : /** @type {const} */ ('spool'), backend, reason };
      applyProbe(decided);
      return decided;
    });
  }
  return probePromise;
}

/** @param {{ path: 'spool'|'memory', backend: string, reason: string|null }} decided */
function applyProbe(decided) {
  const spooled = decided.path === 'spool';
  shapefileFormatDescriptor.streaming = spooled;
  shapefileFormatDescriptor.capabilities = spooled ? SPOOL_CAPABILITIES : MEMORY_CAPABILITIES;
  shapefileFormatDescriptor.path = decided.path;
  shapefileFormatDescriptor.backend = decided.backend;
  shapefileFormatDescriptor.pathReason = decided.reason;
}

export const shapefileFormatDescriptor = {
  id: 'shapefile',
  label: 'Shapefile',
  extension: 'shp.zip',
  mediaType: 'application/zip',
  // Mutable, and deliberately the fallback path's numbers until
  // `probeShapefilePath()` settles -- see this module's doc comment.
  streaming: false,
  capabilities: MEMORY_CAPABILITIES,
  approxBytes: { min: 0, max: 2_000, estimate: 500 }, // this package's own code only -- no wasm, no CDN fetch
  /** `'unprobed'` | `'spool'` | `'memory'`. */
  path: 'unprobed',
  /** `'opfs'` | `'node'` | `'memory'`, once probed. */
  backend: null,
  /** Why the heap fallback was chosen, when it was (`'no-opfs'`,
   *  `'opfs-blocked'`, `'opfs-unusable'`, `'read-back-mismatch'`). */
  pathReason: null,
  estimateBytes: estimateShapefileBytes, // shared with the plugin, so the two can never drift
  async load() {
    const decided = await probeShapefilePath();
    return createShapefileFormat({
      spool: spoolFactory(decided.backend),
      capabilities: decided.path === 'spool' ? SPOOL_CAPABILITIES : MEMORY_CAPABILITIES,
    });
  },
};
