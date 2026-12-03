// icebird patch: short-reads.
//
// Ported from portolan-browser (ISC, `src/utils/icebirdPatches/shortReads.js`,
// PR portolan-sdi/portolan-browser#150).
//
// Upstream: hyparquet, which icebird uses to read the Parquet data files.
// Issue: none filed. The defect depends on the network, not on the table.
//
// Defect: a range request can come back with `206` and the right headers and
// still deliver fewer bytes than the range holds, when a network hop cuts a
// large body short. hyparquet does not check the length; it parses the short
// buffer and fails far from the cause, with a message such as "Invalid typed
// array length".
//
// Patch: compare the length of each range read with the length it asked for,
// read the range again up to SHORT_READ_RETRIES more times, then fail with a
// message that names the file and the range.
//
// UNVERIFIED here, and not verifiable from a table: whether it fires depends
// on the network. Remove it when hyparquet checks range lengths itself.

/** How many more times a short range read is tried before it fails. */
export const SHORT_READ_RETRIES = 2;

/**
 * Wrap an icebird resolver so a range read must return every byte it asked for.
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 */
export function verifiedResolver(base) {
  return {
    ...base,
    async reader(path, byteLength) {
      const source = await base.reader(path, byteLength);
      return {
        ...source,
        async slice(start, end) {
          const wanted = Math.min(end ?? source.byteLength, source.byteLength) - start;
          let received = 0;
          for (let attempt = 0; attempt <= SHORT_READ_RETRIES; attempt++) {
            const buffer = await source.slice(start, end);
            received = buffer.byteLength;
            if (received === wanted) return buffer;
          }
          throw new Error(`Short read from ${path}: asked for ${wanted} bytes at ${start} and got ${received}`);
        },
      };
    },
  };
}
