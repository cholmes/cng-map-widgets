// icebird patch: rebase-location.
//
// Ported from portolan-browser (ISC, `src/utils/icebirdPatches/rebaseLocation.js`,
// PR portolan-sdi/portolan-browser#150).
//
// Upstream: icebird's `urlResolver`.
// Issue: https://github.com/hyparam/icebird/issues/67
//
// Defect: the table metadata names every file by an absolute path under the
// table `location`. A writer that uses object storage names the files
// `s3://bucket/path`. icebird turns an `s3://` path into an Amazon S3 host,
// which is wrong for every other S3-compatible store (MinIO, R2,
// data.source.coop). A `gs://` or `s3a://` path is not a URL a browser can
// fetch at all.
//
// Patch: the browser fetched the metadata file from a URL that works, and
// every file of the table sits beside the metadata, so a path under
// `location` maps onto the same place under the table URL. The caller fills
// in `target.from` after reading the metadata, because `location` is not
// known before.
//
// UNVERIFIED here: the live fixture tables publish `https://` locations, so
// this patch is a no-op against them. It is kept because the catalogs this
// package targets include writers that emit `s3://` (see the linked issue).

/**
 * The path under the table URL for a path under the table `location`. A path
 * outside the location passes through. The match stops at a path boundary, so
 * `s3://bucket/table-archive/x` is not under the location `s3://bucket/table`.
 * @param {string} path
 * @param {{from: string|null, to: string}} target
 */
export function rebasePath(path, target) {
  const { from, to } = target;
  if (!from) return path;
  if (path === from) return to;
  return path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;
}

/**
 * Wrap an icebird resolver so paths under the table's own `location` are read
 * from the URL the table was loaded from.
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 * @param {{from: string|null, to: string}} target
 */
export function rebasedResolver(base, target) {
  return {
    ...base,
    reader(path, byteLength) {
      return base.reader(rebasePath(path, target), byteLength);
    },
  };
}

/**
 * The prefix `rebasedResolver` must replace, from the table metadata. A
 * location that is already an http(s) URL needs no mapping, so the result is
 * null there.
 * @param {{location?: unknown}} metadata
 * @returns {string|null}
 */
export function locationPrefix(metadata) {
  if (typeof metadata?.location !== 'string' || /^https?:\/\//i.test(metadata.location)) return null;
  return metadata.location.replace(/\/+$/, '');
}
