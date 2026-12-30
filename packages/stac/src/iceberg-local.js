// @cngeo/stac -- an Apache Iceberg table the user DROPPED on the page.
//
// A table is a folder: `metadata/` holds one or more `*.metadata.json`, a
// manifest list and the manifests; `data/` holds the Parquet files. Dropping
// that folder on a page hands the browser every byte of it already -- there is
// nothing to upload and nothing to serve. What is missing is the mapping from
// the paths the table RECORDED to the files in hand, because a writer records
// absolute locations: `https://data.source.coop/…/tables/ch-aerodromes/data/x.parquet`,
// or `s3://bucket/…`, or `file:///Users/…`. None of those is the dropped file's
// path within the drop.
//
// So paths are matched by their TAIL: a recorded
// `…/tables/ch-aerodromes/metadata/snap-123.avro` is served by a dropped
// `ch-aerodromes/metadata/snap-123.avro`. This is the same idea as the
// rebase-location patch (src/icebird-patches/rebase-location.js), which maps
// the table `location` onto the URL the metadata was fetched from; here the
// target is a File rather than a URL. Two trailing segments are the minimum,
// so a bare `x.parquet` can never match the wrong file, and a tie is refused
// rather than guessed.
//
// What is NOT dropped can still be read: a table whose `location` is http(s)
// reads the rest over the network, so dropping the one `*.metadata.json` file
// of a published table is enough to open it. A table whose locations are
// `s3://`, `gs://` or `file://` has no such fallback -- if the files were not
// in the drop, the table cannot be read, and that is said plainly rather than
// failing later inside a Parquet parser.
//
// The resolver this module builds is icebird's: `{ reader(path, byteLength) ->
// { byteLength, slice(start, end) } }`. It goes to `openIcebergTableWith()`
// in iceberg-table.js, which otherwise reads a table exactly as it does over
// HTTP -- the patches, the CRS handling and the bbox pruning are all unchanged
// by where the bytes come from.

import { CngError } from '@cngeo/spec';
import { remoteByteLength } from '@cngeo/extract-core';

/** The default ceiling on one drop. A table folder is files on disk, not an upload, but a 50 GB drop is a mistake. */
export const MAX_LOCAL_BYTES = 2 * 1024 * 1024 * 1024;

/** The fewest trailing path segments that may identify a dropped file. */
export const MIN_SUFFIX_SEGMENTS = 2;

const METADATA_JSON = /\.metadata\.json(\.gz)?$/i;
const IN_METADATA_DIR = /(^|\/)metadata\/[^/]+$/i;

function cancelled() {
  return new CngError('Reading the dropped Iceberg table was cancelled', 'CANCELLED', { retryable: false });
}

function notATable(message, context) {
  return new CngError(message, 'ICEBERG_NOT_A_TABLE', { retryable: false, context });
}

/**
 * Normalise whatever a browser handed over into `{ path, file }` entries.
 *
 * A `<input type="file" webkitdirectory>` gives Files that carry
 * `webkitRelativePath` (`ch-aerodromes/metadata/v1.metadata.json`); a plain
 * file input or a dropped file gives Files with only a `name`. A caller that
 * walked `DataTransferItem.webkitGetAsEntry()` itself can pass the
 * `{ path, file }` pairs straight in.
 *
 * @param {FileList|File[]|Array<{path: string, file: File}>|File|null|undefined} input
 * @returns {Array<{path: string, file: File}>}
 */
export function localEntries(input) {
  if (!input) return [];
  const list = typeof File !== 'undefined' && input instanceof File ? [input] : Array.from(/** @type {any} */ (input));
  /** @type {Array<{path: string, file: File}>} */
  const out = [];
  for (const item of list) {
    if (!item) continue;
    // An already-built pair, from a caller that walked the drop itself.
    if (item.file && typeof item.path === 'string') {
      const path = cleanPath(item.path) || cleanPath(item.file.name);
      if (path) out.push({ path, file: item.file });
      continue;
    }
    const file = /** @type {File} */ (item);
    if (typeof file.name !== 'string') continue;
    const path = cleanPath(file.webkitRelativePath) || cleanPath(file.name);
    if (path) out.push({ path, file });
  }
  return out;
}

/** Forward slashes, no leading slash, no `./`, no empty segments. */
function cleanPath(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment && segment !== '.')
    .join('/');
}

/** The segments of a recorded path, with any scheme, host, query and fragment dropped. */
function recordedSegments(path) {
  const text = String(path ?? '').split('#')[0].split('?')[0];
  // `file:///a/b` and `s3://bucket/a/b` both reduce to their path segments;
  // for `s3://` the bucket is a segment, which only ever makes a match
  // MORE specific, never less.
  const withoutScheme = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  return withoutScheme
    .split('/')
    .filter((segment) => segment && segment !== '.')
    .map((segment) => decodeURIComponentSafe(segment));
}

function decodeURIComponentSafe(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Index the dropped entries by every tail of their path, so a recorded path
 * can be matched longest-tail-first. Paths in a table folder are three or
 * four segments deep, so this is a few dozen keys, not a scaling concern.
 * @param {Array<{path: string, file: File}>} entries
 * @returns {Map<string, Array<{path: string, file: File}>>}
 */
export function pathSuffixIndex(entries) {
  /** @type {Map<string, Array<{path: string, file: File}>>} */
  const index = new Map();
  for (const entry of entries) {
    const segments = entry.path.split('/');
    for (let k = MIN_SUFFIX_SEGMENTS; k <= segments.length; k++) {
      const key = segments.slice(segments.length - k).join('/');
      const held = index.get(key);
      if (held) held.push(entry);
      else index.set(key, [entry]);
    }
  }
  return index;
}

/**
 * The dropped file that serves a recorded path, by longest matching tail.
 *
 * The longest tail that matches ANYTHING decides: a shorter one is less
 * specific, so falling back to it after a tie would be guessing. A tie at the
 * deciding length is reported rather than resolved.
 *
 * @param {string} recorded The absolute path the table metadata recorded.
 * @param {Map<string, Array<{path: string, file: File}>>} index From `pathSuffixIndex`.
 * @returns {{ entry: {path: string, file: File}, segments: number }|{ ambiguous: Array<{path: string, file: File}>, segments: number }|null}
 */
export function matchBySuffix(recorded, index) {
  const segments = recordedSegments(recorded);
  for (let k = Math.min(segments.length, 32); k >= MIN_SUFFIX_SEGMENTS; k--) {
    const key = segments.slice(segments.length - k).join('/');
    const found = index.get(key);
    if (!found) continue;
    if (found.length === 1) return { entry: found[0], segments: k };
    return { ambiguous: found, segments: k };
  }
  return null;
}

/** The `*.metadata.json` entries of a drop, and the `metadata/` siblings that make it a table folder. */
function tableParts(entries) {
  const inMetadataDir = entries.filter((e) => IN_METADATA_DIR.test(e.path));
  return {
    metadataFiles: entries.filter((e) => METADATA_JSON.test(e.path)),
    avros: inMetadataDir.filter((e) => /\.avro$/i.test(e.path)),
    versionHint: inMetadataDir.find((e) => /(^|\/)version-hint\.text$/i.test(e.path)),
  };
}

/** `v12.metadata.json` -> 12; anything else -> null. */
function versionOf(path) {
  const name = path.split('/').pop() ?? '';
  const match = name.match(/^v(\d+)\.metadata\.json(\.gz)?$/i);
  return match ? Number(match[1]) : null;
}

/**
 * Which `*.metadata.json` of a table folder is the current one.
 *
 * `metadata/version-hint.text` is the writer's own answer and is preferred:
 * DuckDB's `COPY … FORMAT iceberg` writes a UUID there and names the file
 * `<uuid>.metadata.json`, Hadoop-style writers write `N` for `vN.metadata.json`,
 * and some write the file name itself. Without a hint, the highest `vN` wins;
 * without versions in the names, the lexically last, which at least is stable.
 *
 * @param {Array<{path: string, file: File}>} metadataFiles
 * @param {{path: string, file: File}|undefined} versionHint
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ metadata: {path: string, file: File}, chose: 'version-hint'|'highest-version'|'lexical'|'only' }>}
 */
export async function chooseMetadataFile(metadataFiles, versionHint, signal) {
  if (metadataFiles.length === 1) return { metadata: metadataFiles[0], chose: 'only' };
  if (versionHint) {
    let hint = '';
    try {
      hint = (await versionHint.file.text()).trim();
    } catch {
      hint = ''; // an unreadable hint is not a reason to refuse the table
    }
    if (signal?.aborted) throw cancelled();
    if (hint) {
      const wanted = [hint, `${hint}.metadata.json`, `v${hint}.metadata.json`].map((n) => n.toLowerCase());
      const named = metadataFiles.find((e) => wanted.includes((e.path.split('/').pop() ?? '').toLowerCase()));
      if (named) return { metadata: named, chose: 'version-hint' };
    }
  }
  const versioned = metadataFiles.filter((e) => versionOf(e.path) !== null);
  if (versioned.length) {
    const best = versioned.reduce((a, b) => (versionOf(b.path) > versionOf(a.path) ? b : a));
    return { metadata: best, chose: 'highest-version' };
  }
  const last = [...metadataFiles].sort((a, b) => a.path.localeCompare(b.path)).at(-1);
  return { metadata: last, chose: 'lexical' };
}

/** Does this parsed JSON look like Iceberg table metadata rather than a STAC document? */
export function looksLikeTableMetadata(doc) {
  return Boolean(doc) && typeof doc === 'object' && doc['format-version'] !== undefined && (Array.isArray(doc.schemas) || Boolean(doc.schema) || Array.isArray(doc.snapshots));
}

/**
 * What was dropped.
 *
 *   `table-folder`  -- `metadata/*.metadata.json` plus at least one
 *                      `metadata/*.avro`: a whole table. (`data/` may be
 *                      absent: a table with no rows has no data files.)
 *   `metadata-file` -- one `*.metadata.json`, or a `.json` whose contents are
 *                      table metadata whatever it is called.
 *   `stac`          -- a `.json` that is a STAC Collection or Catalog; the
 *                      caller sends it through `resolveIcebergInput`.
 *   `unknown`       -- with a `reason` naming what was dropped.
 *
 * @param {Array<{path: string, file: File}>} entries
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function classifyLocalDrop(entries, options = {}) {
  const { signal } = options;
  if (signal?.aborted) throw cancelled();
  if (!entries.length) return { kind: 'unknown', reason: 'Nothing was dropped.' };

  const { metadataFiles, avros, versionHint } = tableParts(entries);

  if (metadataFiles.length && avros.length) {
    const { metadata, chose } = await chooseMetadataFile(metadataFiles, versionHint, signal);
    const cut = metadata.path.toLowerCase().lastIndexOf('/metadata/');
    return {
      kind: 'table-folder',
      metadata,
      chose,
      tableRoot: cut > 0 ? metadata.path.slice(0, cut) : '',
      files: entries.length,
    };
  }

  if (metadataFiles.length) {
    const { metadata, chose } = await chooseMetadataFile(metadataFiles, versionHint, signal);
    return { kind: 'metadata-file', metadata, chose };
  }

  const jsons = entries.filter((e) => /\.json$/i.test(e.path));
  if (jsons.length === 1) {
    const only = jsons[0];
    let text;
    let doc;
    try {
      text = await only.file.text();
      doc = JSON.parse(text);
    } catch (cause) {
      return { kind: 'unknown', reason: `"${only.path}" is not valid JSON.`, cause };
    }
    if (signal?.aborted) throw cancelled();
    // `text` travels WITH `doc`: a 64-bit snapshot id does not survive
    // `JSON.parse` (AGENTS.md pitfall 14), so a reader needs the document's
    // own bytes to parse it through icebird's BigInt-preserving parser. The
    // by-name path reads the text for exactly this reason; a document
    // recognised by its CONTENTS instead must not quietly skip it, or a
    // dropped `table.json` time-travels to a snapshot id that was rounded.
    if (looksLikeTableMetadata(doc)) return { kind: 'metadata-file', metadata: only, chose: 'contents', doc, text };

    // iceberg-input.js is this module's sibling for URLs and STAC documents.
    // It is imported lazily and defensively: this module must keep working
    // (with the shape test above) if that classifier is absent or changes.
    try {
      const { classifyIcebergDocument } = await import('./iceberg-input.js');
      // A plain string -- 'table' | 'collection' | 'catalog' | 'rest-config'
      // | null -- not an object with a `kind`. Testing `seen?.kind` made
      // every branch here unreachable, so a document only this classifier
      // recognises (a STAC 1.0 collection with no `type`, a REST config) fell
      // through to the shape test below and was reported as "neither table
      // metadata nor a STAC document".
      const seen = classifyIcebergDocument?.(doc);
      if (seen === 'table') return { kind: 'metadata-file', metadata: only, chose: 'contents', doc, text };
      if (seen === 'collection' || seen === 'catalog') return { kind: 'stac', doc: only, stac: seen, parsed: doc };
      if (seen === 'rest-config') {
        // Recognised, and still not openable from a drop: resolving a REST
        // catalog means walking it from the endpoint this document came from,
        // and a dropped copy carries no URL to walk from.
        return {
          kind: 'unknown',
          reason: `"${only.path}" is an Iceberg REST catalog's config document, which has to be opened by its URL — a dropped copy carries no endpoint to read the catalog from.`,
        };
      }
    } catch {
      /* no sibling classifier: the STAC test below stands in */
    }
    const type = typeof doc?.type === 'string' ? doc.type : '';
    if (/^(Collection|Catalog|Feature|FeatureCollection)$/i.test(type) || Array.isArray(doc?.links)) {
      return { kind: 'stac', doc: only, stac: type.toLowerCase() === 'catalog' ? 'catalog' : 'collection', parsed: doc };
    }
    return { kind: 'unknown', reason: `"${only.path}" is JSON, but neither Iceberg table metadata nor a STAC document.` };
  }

  const names = entries.slice(0, 3).map((e) => e.path);
  return {
    kind: 'unknown',
    reason: `No Iceberg table metadata in what was dropped (${entries.length} file${entries.length === 1 ? '' : 's'}: ${names.join(', ')}${entries.length > 3 ? ', …' : ''}). Drop a table folder, or its metadata/*.metadata.json.`,
  };
}

/**
 * An icebird resolver that reads an http(s) path by range request. The
 * fallback for a table whose files were not dropped: `cache: 'no-store'`
 * because Chrome serialises concurrent reads of one URL behind its cache lock
 * (AGENTS.md pitfall 8), and the size comes from a ranged GET rather than a
 * HEAD, because some hosts answer HEAD with the gzip length (pitfall in
 * @cngeo/stac's CatalogIndex, same cause).
 * @param {{ fetch?: typeof fetch }} [options]
 */
export function rangeFetchResolver(options = {}) {
  const fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args));
  return {
    async reader(path, byteLength) {
      const hinted = Number(byteLength);
      const size = Number.isFinite(hinted) && hinted > 0 ? hinted : await remoteByteLength(path, fetchImpl);
      return {
        byteLength: size,
        async slice(start, end) {
          // A zero-length read asks for nothing, and `??` does not catch
          // `end: 0` -- `bytes=0--1` is a malformed range a store answers 416
          // to, which surfaced as ICEBERG_READ_FAILED on a table that asked
          // for an empty slice. Answer it here instead of over the network.
          const stop = end ?? size;
          if (stop <= start) return new ArrayBuffer(0);
          const last = stop - 1;
          const response = await fetchImpl(path, { headers: { Range: `bytes=${start}-${last}` }, cache: 'no-store' });
          if (!response.ok) {
            throw new CngError(`HTTP ${response.status} reading ${path}`, 'ICEBERG_READ_FAILED', { context: { url: path, status: response.status } });
          }
          return response.arrayBuffer();
        },
      };
    },
  };
}

/** The scheme of a recorded path (`https`, `s3`, `file`), or '' when it is relative. */
function schemeOf(path) {
  return (String(path ?? '').match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] ?? '').toLowerCase();
}

const FETCHABLE = new Set(['http', 'https']);

/**
 * Open an Iceberg table from dropped files.
 *
 * Returns the parsed metadata and an icebird resolver that serves every path
 * it can from the drop and falls back to the network for the rest -- which is
 * what makes dropping a single `*.metadata.json` of a published table work.
 *
 * Throws `ICEBERG_NOT_A_TABLE` when the drop holds no table metadata,
 * `ICEBERG_LOCAL_PATHS` when the table records paths a browser cannot fetch
 * and the matching files were not dropped, and `UPLOAD_TOO_LARGE` over
 * `maxBytes`.
 *
 * @param {FileList|File[]|Array<{path: string, file: File}>|File} input
 * @param {Object} [options]
 * @param {number} [options.maxBytes] Default `MAX_LOCAL_BYTES`.
 * @param {{reader: Function}} [options.fetchResolver] How a path that was not dropped is read.
 * @param {typeof fetch} [options.fetch] For `rangeFetchResolver`, and for tests.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ metadata: any, tableUrl: string, resolver: {reader: Function},
 *   local: { files: number, bytes: number, mapped: number, remote: number, ambiguous: string[], chose: string, root: string } }>}
 */
export async function localIcebergSource(input, options = {}) {
  const { signal } = options;
  const entries = localEntries(input);
  if (signal?.aborted) throw cancelled();

  const bytes = entries.reduce((sum, e) => sum + (Number(e.file.size) || 0), 0);
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_LOCAL_BYTES;
  if (bytes > maxBytes) {
    throw new CngError(`What was dropped is ${bytes} bytes; the limit is ${maxBytes} bytes.`, 'UPLOAD_TOO_LARGE', {
      retryable: false,
      context: { limit: 'bytes', max: maxBytes, actual: bytes, files: entries.length },
    });
  }

  const drop = await classifyLocalDrop(entries, { signal });
  if (drop.kind !== 'table-folder' && drop.kind !== 'metadata-file') {
    throw notATable(
      drop.kind === 'stac'
        ? `"${drop.doc.path}" is a STAC ${drop.stac}, not an Iceberg table. Open it as a catalog instead.`
        : drop.reason,
      { kind: drop.kind, files: entries.length },
    );
  }

  let metadata = drop.doc;
  /** The metadata file's own text, kept so a reader can parse it losslessly (see below). */
  let metadataText = drop.text ?? null;
  if (!metadata) {
    let text;
    try {
      text = await drop.metadata.file.text();
    } catch (cause) {
      throw notATable(`"${drop.metadata.path}" could not be read.`, { path: drop.metadata.path, cause });
    }
    metadataText = text;
    try {
      metadata = JSON.parse(text);
    } catch (cause) {
      throw notATable(`"${drop.metadata.path}" is not valid JSON.`, { path: drop.metadata.path, cause });
    }
  }
  if (signal?.aborted) throw cancelled();
  if (!looksLikeTableMetadata(metadata)) {
    throw notATable(`"${drop.metadata.path}" is JSON, but not Iceberg table metadata: it has no format-version.`, { path: drop.metadata.path });
  }

  const index = pathSuffixIndex(entries);
  const location = typeof metadata.location === 'string' ? metadata.location : '';
  const locationScheme = schemeOf(location);

  // Every path the metadata document itself records. Checking these NOW is
  // what turns "a Parquet parser failed on an s3:// URL eight requests later"
  // into one sentence about what was missing from the drop.
  // `metadata-log` is deliberately NOT here. It names the metadata documents
  // this one superseded, which only a commit writes and no read ever opens:
  // requiring them refused a table whose every manifest and data file was
  // present, because the drop did not include its own history.
  const recorded = [...(metadata.snapshots ?? []).map((s) => s?.['manifest-list']).filter((p) => typeof p === 'string')];
  /** @type {string[]} */
  const unreadable = [];
  /** @type {Array<{path: string, candidates: string[]}>} */
  const ambiguousRecorded = [];
  for (const path of recorded) {
    const scheme = schemeOf(path);
    if (FETCHABLE.has(scheme)) continue;
    const match = matchBySuffix(path, index);
    if (match?.entry) continue;
    // A path that matched SEVERAL dropped files is the opposite complaint
    // from one that matched none: the files are there, twice over. Reporting
    // it as "not in what was dropped" sent a reader to drop more files, which
    // is exactly the wrong move -- the resolver's own branch below already
    // words this case correctly, and so does this one now.
    if (match?.ambiguous) {
      ambiguousRecorded.push({ path, candidates: match.ambiguous.map((e) => e.path) });
      continue;
    }
    unreadable.push(path);
  }
  if (ambiguousRecorded.length) {
    const first = ambiguousRecorded[0];
    throw new CngError(
      `Two or more dropped files could be "${first.path}" (${first.candidates.slice(0, 3).join(', ')}). Drop one table folder at a time.`,
      'ICEBERG_LOCAL_PATHS',
      { retryable: false, context: { path: first.path, candidates: first.candidates.slice(0, 5), files: entries.length } },
    );
  }
  if (unreadable.length) {
    const scheme = schemeOf(unreadable[0]) || 'a relative path';
    throw new CngError(
      `This Iceberg table records its files as ${scheme === 'a relative path' ? scheme : `${scheme}://`} locations, which a browser cannot fetch, and ${unreadable.length} of them ${unreadable.length === 1 ? 'was' : 'were'} not in what was dropped. Drop the whole table folder (metadata/ and data/).`,
      'ICEBERG_LOCAL_PATHS',
      { retryable: false, context: { scheme, missing: unreadable.slice(0, 3), files: entries.length } },
    );
  }

  const fetchResolver = options.fetchResolver ?? rangeFetchResolver({ fetch: options.fetch });
  const counts = { mapped: 0, remote: 0 };
  /** @type {string[]} */
  const ambiguous = [];

  const resolver = {
    /**
     * @param {string} path The absolute path the table recorded.
     * @param {number} [byteLength]
     */
    async reader(path, byteLength) {
      if (signal?.aborted) throw cancelled();
      const match = matchBySuffix(path, index);
      if (match?.ambiguous) {
        const paths = match.ambiguous.map((e) => e.path);
        for (const p of paths) if (!ambiguous.includes(p)) ambiguous.push(p);
        throw new CngError(
          `Two or more dropped files could be "${path}" (${paths.slice(0, 3).join(', ')}). Drop one table folder at a time.`,
          'ICEBERG_LOCAL_PATHS',
          { retryable: false, context: { path, candidates: paths.slice(0, 5) } },
        );
      }
      if (match?.entry) {
        counts.mapped += 1;
        const { file } = match.entry;
        // The byteLength hint is ignored for a local file: the File knows its
        // own size, and a short hint is exactly the defect the avro-deflate
        // patch exists for.
        return {
          byteLength: file.size,
          slice: (start, end) => file.slice(start, end ?? file.size).arrayBuffer(),
        };
      }
      const scheme = schemeOf(path);
      if (!FETCHABLE.has(scheme)) {
        throw new CngError(
          `"${path}" is ${scheme ? `a ${scheme}:// location` : 'a relative path'}, which a browser cannot fetch, and no dropped file matches it. Drop the whole table folder (metadata/ and data/).`,
          'ICEBERG_LOCAL_PATHS',
          { retryable: false, context: { scheme, missing: [path], files: entries.length } },
        );
      }
      counts.remote += 1;
      return fetchResolver.reader(path, byteLength);
    },
  };

  return {
    metadata,
    // `metadata` above was parsed with `JSON.parse`, which is LOSSY for an
    // Iceberg table: a 64-bit snapshot id is written as a bare JSON number,
    // and `7026158470797148354` comes back as `7026158470797148000` -- so
    // time travel asked icebird for a snapshot that does not exist (seen in
    // the browser, 2026-12-03). The fields this module reads are not at
    // risk, so the shape tests above stand; a READER is handed the text as
    // well and parses it with icebird's own `parseIcebergJson`, which keeps
    // such a literal as a BigInt. `openIcebergTableWith` prefers it.
    metadataText,
    // An http(s) `location` is the table's real address, so the rest of it can
    // be read remotely and the layer has a stable identity. Otherwise there is
    // no URL to give: `local:<folder>` is a LABEL, never fetched -- every read
    // of such a table is served from the drop or refused above.
    tableUrl: FETCHABLE.has(locationScheme) ? location.replace(/\/+$/, '') : `local:${drop.tableRoot || drop.metadata.path}`,
    resolver,
    local: {
      files: entries.length,
      bytes,
      get mapped() {
        return counts.mapped;
      },
      get remote() {
        return counts.remote;
      },
      ambiguous,
      chose: drop.chose ?? 'only',
      root: drop.tableRoot ?? '',
      kind: drop.kind,
    },
  };
}
