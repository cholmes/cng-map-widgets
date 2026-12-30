// @cngeo/stac -- "paste one URL, get Iceberg tables".
//
// A reader who has an Iceberg table does not know, and should not have to
// say, which of four things the URL they have in hand is: the table's
// metadata.json, the table's root folder, a STAC Collection describing it, or
// a STAC Catalog of many. So nothing here reads the URL's spelling. The
// document that comes back is classified by its own shape
// (`classifyIcebergDocument`), and a URL that yields no usable document at
// all is tried as a table root -- which is the case a spelling test would get
// most wrong, because a table root is a folder and answers with whatever the
// object store feels like:
//
//   MEASURED 2026-12-03, data.source.coop:
//     <table root>        -> 404 + an XML <Error><Code>NoSuchKey</Code>
//     <table root>/       -> 400 + XML
//     <root>/metadata/version-hint.text -> 200 text/plain, body `10`
//
// So an HTTP error status on the URL the reader pasted is NOT the end of the
// story -- it is the normal answer for the one input that still works. Only a
// fetch that fails outright (no response at all: CORS, DNS, offline) is
// reported immediately, because every later request would fail the same way.
//
// This module fetches and tests JSON and nothing else. It imports no reader:
// classifying a catalog of 200 collections must not fetch icebird, and
// `@cngeo/maplibre`'s control calls this long before it draws anything.

import { CngError } from '@cngeo/spec';
import { httpUrl } from './url.js';
import { icebergAssetOf } from './iceberg-asset.js';
import { crsOfGeoType } from './iceberg-crs.js';

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');

/** Documents fetched by one `walkStacCatalog`, unless the caller says otherwise. */
export const MAX_COLLECTIONS = 200;
/** How many levels of `child` links below the root catalog are followed. */
export const MAX_DEPTH = 2;

/**
 * What a document IS, from its own shape -- never from the URL it came from.
 *
 * The Iceberg test is three fields together rather than `format-version`
 * alone: a STAC document can carry a numeric `version` of its own, and a
 * table metadata file always has a schema and either a location or a
 * table-uuid. The STAC tests accept a document with no `type` member (STAC
 * 1.0 collections often have none) by falling back to `extent`, which only a
 * collection has.
 *
 * `rest-config` is an Iceberg REST catalog's `GET /v1/config` answer, which
 * is the one document in this family with no name of its own: it is told by
 * the two members the spec makes REQUIRED, `defaults` and `overrides`, and by
 * nothing else. A static catalog (a tree of JSON files answering the read
 * endpoints, which is what a browser can use) looks exactly like a running
 * one here, and should.
 *
 * @param {unknown} doc
 * @returns {'table'|'collection'|'catalog'|'rest-config'|null}
 */
export function classifyIcebergDocument(doc) {
  if (!isObject(doc)) return null;
  if (isObject(doc.defaults) && isObject(doc.overrides) && typeof doc.stac_version !== 'string' && doc['format-version'] === undefined) {
    return 'rest-config';
  }
  const formatVersion = doc['format-version'];
  const hasSchema = isObject(doc.schemas) || Array.isArray(doc.schemas) || isObject(doc.schema);
  if (typeof formatVersion === 'number' && hasSchema && (typeof doc.location === 'string' || typeof doc['table-uuid'] === 'string')) {
    return 'table';
  }
  if (doc.type === 'Collection') return 'collection';
  if (doc.type === 'Catalog') return 'catalog';
  if (typeof doc.stac_version === 'string') {
    if (isObject(doc.extent)) return 'collection';
    if (Array.isArray(doc.links)) return 'catalog';
  }
  return null;
}

function notATable(message, context) {
  return new CngError(message, 'ICEBERG_NOT_A_TABLE', { retryable: false, context });
}

/**
 * The table metadata's own current schema, and the geometry column in it.
 * A table URL can say more about itself than a STAC collection can -- the
 * schema is right there in the document already fetched -- so the entry for a
 * pasted metadata.json is not poorer than the entry for a collection.
 */
function tableFacts(metadata) {
  const schemas = Array.isArray(metadata.schemas) ? metadata.schemas : [];
  const current = schemas.find((s) => s?.['schema-id'] === metadata['current-schema-id']) ?? schemas.at(-1) ?? metadata.schema ?? {};
  const fields = Array.isArray(current.fields) ? current.fields : [];
  const typeOf = (field) => (typeof field?.type === 'string' ? field.type : (field?.type?.type ?? ''));
  const geometry = fields.find((field) => crsOfGeoType(typeOf(field)) !== null) ?? null;
  const snapshots = Array.isArray(metadata.snapshots) ? metadata.snapshots : [];
  const currentId = metadata['current-snapshot-id'];
  const snapshot = snapshots.find((s) => String(s?.['snapshot-id']) === String(currentId));
  const rows = Number(snapshot?.summary?.['total-records']);
  return {
    geometryColumn: geometry?.name ?? null,
    fields: fields.map((f) => text(f?.name)).filter((name) => name && name !== geometry?.name),
    rowCount: Number.isFinite(rows) ? rows : null,
    snapshotCount: snapshots.length,
  };
}

/**
 * A catalog type other than `static` is not refused: the browser reads a
 * table's own files and never talks to a catalog, so a table in a REST, Glue
 * or Hive catalog is as readable as a static one AS LONG AS the metadata
 * location it publishes is fetchable without credentials. That is the part
 * this cannot know in advance, so it is said rather than guessed.
 */
function unsupportedCatalogNote(catalogType) {
  if (!catalogType || catalogType.toLowerCase() === 'static') return undefined;
  return (
    `This table is registered in a ${catalogType} catalog. The browser reads the table's own files directly and never talks to a catalog, ` +
    'so it will work if the metadata location is fetchable without credentials -- and fail at the first read if it is not.'
  );
}

/** The last meaningful path segment of a URL: what a reader calls the table. */
function nameFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const last = parts.at(-1) ?? '';
    // `…/table/metadata/v10.metadata.json` is the table `table`, not `v10`.
    if (/\.metadata\.json(\.gz)?$/i.test(last)) return parts.at(-3) ?? parts.at(-2) ?? last;
    return last;
  } catch {
    return url;
  }
}

/**
 * One table, as a picker shows it. `url` is the metadata.json to open; it is
 * null only for a document handed in with no URL of its own (a dropped file).
 * @typedef {Object} IcebergTableEntry
 * @property {string|null} url
 * @property {string} title
 * @property {string} id
 * @property {string|null} snapshotId   The snapshot a STAC document pins, or null for "current".
 * @property {string|null} geometryColumn
 * @property {string[]} fields
 * @property {number|null} rowCount
 * @property {string|null} collectionUrl
 * @property {'url'|'collection'|'catalog'|'root'|'rest'} source
 * @property {string|null} catalogType
 * @property {string} [unsupported]     Why this one may not be readable. Show it; do not hide the table.
 * @property {object} [document]        The metadata document, when it was handed in rather than fetched.
 */

/** A table entry from a metadata document. */
function entryFromTable(url, metadata, source, extra = {}) {
  const facts = tableFacts(metadata);
  const name = url ? nameFromUrl(url) : (text(metadata['table-uuid']) || 'Iceberg table');
  return {
    url: url ?? null,
    title: name,
    id: text(metadata['table-uuid']) || name,
    snapshotId: null,
    geometryColumn: facts.geometryColumn,
    fields: facts.fields,
    rowCount: facts.rowCount,
    collectionUrl: null,
    source,
    catalogType: null,
    ...(url ? {} : { document: metadata }),
    ...extra,
  };
}

/** A table entry from a STAC collection that publishes one. */
function entryFromCollection(collection, collectionUrl, asset, source) {
  const note = unsupportedCatalogNote(asset.catalogType);
  return {
    url: asset.url,
    title: text(collection.title) || text(collection.id) || nameFromUrl(asset.url),
    id: text(collection.id) || nameFromUrl(asset.url),
    snapshotId: asset.snapshotId,
    geometryColumn: asset.geometryColumn,
    fields: asset.fields,
    rowCount: asset.rowCount,
    collectionUrl: collectionUrl ?? null,
    source,
    catalogType: asset.catalogType,
    ...(note ? { unsupported: note } : {}),
  };
}

/** The asset media types a collection publishes, for the "that is not a table" message. */
function assetTypesOf(collection) {
  const assets = Object.values(isObject(collection.assets) ? collection.assets : {}).filter(isObject);
  const types = [...new Set(assets.map((a) => text(a.type)).filter(Boolean))];
  if (types.length) return types.join(', ');
  const hrefs = assets.map((a) => text(a.href)).filter(Boolean);
  return hrefs.length ? `untyped assets (${hrefs.slice(0, 3).join(', ')})` : 'no assets at all';
}

function abortIfCancelled(signal) {
  if (signal?.aborted) throw new CngError('Iceberg input resolution cancelled', 'CANCELLED', { retryable: false });
}

/**
 * Fetch and parse JSON, reporting rather than throwing for everything that
 * leaves the next attempt worth making.
 *
 * `{ ok: true, document }` on a document, `{ ok: false, reason, status? }`
 * for an HTTP status, a body that is not JSON, or JSON of no known shape.
 * THROWS `ICEBERG_FETCH_FAILED` only when there is no response at all --
 * CORS, DNS, offline -- because every other URL on that host would fail the
 * same way and trying them wastes the reader's time.
 */
async function fetchJson(fetchImpl, url, signal) {
  abortIfCancelled(signal);
  let response;
  try {
    response = await fetchImpl(url, signal ? { signal } : undefined);
  } catch (cause) {
    if (signal?.aborted) throw new CngError('Iceberg input resolution cancelled', 'CANCELLED', { retryable: false, cause });
    throw new CngError(
      `${url} could not be reached at all. In a browser that is usually CORS: the host has to send ` +
        '`Access-Control-Allow-Origin` (and allow the `Range` header) for a page to read it. It can also be a wrong host, or no network.',
      'ICEBERG_FETCH_FAILED',
      { cause, context: { url } },
    );
  }
  abortIfCancelled(signal);
  if (!response?.ok) {
    const status = response?.status ?? 0;
    return { ok: false, status, reason: `HTTP ${status}` };
  }
  try {
    return { ok: true, document: await response.json() };
  } catch {
    return { ok: false, status: response.status, reason: 'the body is not JSON' };
  }
}

/** Fetch plain text; null for anything that is not a 200. */
async function fetchText(fetchImpl, url, signal) {
  abortIfCancelled(signal);
  try {
    const response = await fetchImpl(url, signal ? { signal } : undefined);
    if (!response?.ok) return null;
    return (await response.text()).trim();
  } catch (cause) {
    if (signal?.aborted) throw new CngError('Iceberg input resolution cancelled', 'CANCELLED', { retryable: false, cause });
    return null;
  }
}

/**
 * The metadata file names a `version-hint.text` body points at, best first.
 *
 * Two writers, two conventions, both live and both verified: a Hadoop-style
 * writer (iceberg-go, Spark) writes the integer version -- `10` means
 * `v10.metadata.json` -- and DuckDB's `COPY ... FORMAT iceberg` writes the
 * file's UUID stem, `<uuid>.metadata.json`. A hint that already names a file
 * is used as it stands.
 * @param {string} hint
 * @returns {string[]}
 */
export function metadataFileNamesFor(hint) {
  const value = text(hint).trim();
  if (!value || /[\s/\\]/.test(value)) return [];
  if (/\.metadata\.json(\.gz)?$/i.test(value)) return [value];
  if (/^\d+$/.test(value)) return [`v${value}.metadata.json`, `v${value}.gz.metadata.json`, `${value}.metadata.json`];
  return [`${value}.metadata.json`];
}

/** A URL with its trailing slashes off, and a `/metadata` tail treated as the folder it is. */
function tableRootOf(url) {
  const trimmed = url.replace(/\/+$/, '');
  // A reader who browsed to the table's `metadata/` folder and copied the
  // address bar has given us the table, one level down.
  return trimmed.replace(/\/metadata$/i, '');
}

/**
 * Run `work`, and if it refuses with `ICEBERG_METADATA_NOT_FOUND` carrying no
 * `tried` list of its own, add the one this resolution has built.
 *
 * `walkIcebergRest` is a public function in its own right, so it cannot know
 * what was tried before it was called -- but `context.tried` is documented
 * (AGENTS.md: "a failure says what was tried"), and a REST walk that fails at
 * `/v1/namespaces` used to drop every attempt that led there, which is most
 * of what a reader needs to see.
 * @template T
 * @param {{url: string, outcome: string}[]} tried
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withTried(tried, work) {
  try {
    return await work();
  } catch (err) {
    if (err?.code === 'ICEBERG_METADATA_NOT_FOUND' && isObject(err.context) && !Array.isArray(err.context.tried)) {
      err.context.tried = [...tried, { url: err.context.url ?? '', outcome: 'the REST catalog could not be listed' }];
    }
    throw err;
  }
}

/**
 * Resolve whatever a reader pasted, dropped or linked into Iceberg tables.
 *
 * @param {string|{ url?: string, document?: object }} input A URL, or a document already parsed
 *   (a dropped file) with the URL it came from when there is one.
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetch]
 * @param {number} [options.maxDepth] Levels of `child` links below a catalog. Default 2.
 * @param {number} [options.maxCollections] Documents one catalog walk may fetch. Default 200.
 * @param {number} [options.concurrency] Catalog documents fetched at once. Default 6.
 * @returns {Promise<{ kind: 'table'|'collection'|'catalog', url: string|null, title?: string,
 *   tables: IcebergTableEntry[], skipped?: {url: string, reason: string}[], truncated?: boolean }>}
 */
export async function resolveIcebergInput(input, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;
  abortIfCancelled(signal);

  const given = typeof input === 'string' ? { url: input } : (input ?? {});
  const url = httpUrl(given.url) ?? null;
  if (!url && !isObject(given.document)) {
    throw notATable(`${JSON.stringify(given.url ?? input)} is not an http(s) URL, and no document was given to read instead.`, { url: given.url });
  }

  /** @type {{url: string, outcome: string}[]} */
  const tried = [];

  let document = isObject(given.document) ? given.document : null;
  if (!document) {
    const first = await fetchJson(fetchImpl, url, signal);
    tried.push({ url, outcome: first.ok ? (classifyIcebergDocument(first.document) ?? 'JSON of no known shape') : first.reason });
    if (first.ok) document = first.document;
  }

  const kind = classifyIcebergDocument(document);

  if (kind === 'table') return { kind: 'table', url, tables: [entryFromTable(url, document, url ? 'url' : 'root')] };

  if (kind === 'collection') {
    const asset = icebergAssetOf(document, { baseUrl: url });
    if (!asset) {
      throw notATable(
        `${text(document.title) || text(document.id) || url} is a STAC collection, but it publishes no Iceberg table a browser can read. It publishes: ${assetTypesOf(document)}.`,
        { url, collection: text(document.id) || undefined },
      );
    }
    return { kind: 'collection', url, title: text(document.title) || text(document.id), tables: [entryFromCollection(document, url, asset, 'collection')] };
  }

  if (kind === 'catalog') {
    const walked = await walkStacCatalog(document, { ...options, fetch: fetchImpl, baseUrl: url });
    return { kind: 'catalog', url, title: text(document.title) || text(document.id), ...walked };
  }

  if (kind === 'rest-config') {
    const walked = await withTried(tried, () => walkIcebergRest(document, { ...options, fetch: fetchImpl, baseUrl: url }));
    return { kind: 'rest-catalog', url, title: restTitleOf(url), ...walked };
  }

  // Nothing usable came back, so the URL is tried as the table's root folder.
  if (!url) throw notATable('The document given is not an Iceberg table, a STAC collection or a STAC catalog.', {});
  const root = tableRootOf(url);
  const hintUrl = `${root}/metadata/version-hint.text`;
  const hint = await fetchText(fetchImpl, hintUrl, signal);
  tried.push({ url: hintUrl, outcome: hint === null ? 'not found' : `hint "${hint}"` });

  for (const name of metadataFileNamesFor(hint ?? '')) {
    const candidate = `${root}/metadata/${name}`;
    const attempt = await fetchJson(fetchImpl, candidate, signal);
    const shape = attempt.ok ? classifyIcebergDocument(attempt.document) : null;
    tried.push({ url: candidate, outcome: attempt.ok ? (shape ?? 'JSON of no known shape') : attempt.reason });
    if (shape === 'table') return { kind: 'table', url: candidate, tables: [entryFromTable(candidate, attempt.document, 'root')] };
  }

  // Still nothing. A REST catalog's ROOT is the other folder-shaped URL a
  // reader can have in hand -- `…/iceberg-rest`, copied from a catalog's
  // links or from an ATTACH statement -- and it answers at `/v1/config`.
  const configUrl = `${root}/v1/config`;
  const config = await fetchJson(fetchImpl, configUrl, signal);
  const configShape = config.ok ? classifyIcebergDocument(config.document) : null;
  tried.push({ url: configUrl, outcome: config.ok ? (configShape ?? 'JSON of no known shape') : config.reason });
  if (configShape === 'rest-config') {
    const walked = await withTried(tried, () => walkIcebergRest(config.document, { ...options, fetch: fetchImpl, baseUrl: configUrl }));
    return { kind: 'rest-catalog', url: configUrl, title: restTitleOf(configUrl), ...walked };
  }

  throw new CngError(
    `${url} is not an Iceberg table, a STAC collection, a STAC catalog or an Iceberg REST catalog, and it is not a table root either: ` +
      `${hint === null ? 'it has no metadata/version-hint.text' : `its version-hint.text says "${hint}", but no metadata file of that version could be read`}. ` +
      `Tried: ${tried.map((t) => `${t.url} (${t.outcome})`).join('; ')}.`,
    'ICEBERG_METADATA_NOT_FOUND',
    { retryable: false, context: { url, tried } },
  );
}

/**
 * Every Iceberg table under a STAC catalog, breadth-first over `child` links.
 *
 * Items are not followed: an Iceberg table is a collection-level asset, and a
 * catalog of imagery items would cost thousands of requests to learn nothing.
 *
 * Every href is resolved against the document it was found in, so a child on
 * ANOTHER HOST is followed as readily as a sibling -- the testbed catalog has
 * exactly that shape, one external child pointing at a different account on
 * the same object store. A child that cannot be read, or that is a collection
 * with no Iceberg table, is listed in `skipped` and costs the walk nothing.
 *
 * @param {object} doc The root catalog document.
 * @param {Object} options
 * @param {string} options.baseUrl The root catalog's own URL.
 * @param {typeof fetch} [options.fetch]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxDepth]
 * @param {number} [options.maxCollections]
 * @param {number} [options.concurrency]
 * @returns {Promise<{ tables: IcebergTableEntry[], skipped: {url: string, reason: string}[], truncated: boolean, visited: number }>}
 */
export async function walkStacCatalog(doc, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;
  const maxDepth = Number.isFinite(options.maxDepth) ? Math.max(0, Math.trunc(options.maxDepth)) : MAX_DEPTH;
  const maxCollections = Number.isFinite(options.maxCollections) ? Math.max(1, Math.trunc(options.maxCollections)) : MAX_COLLECTIONS;
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 6));
  const rootUrl = httpUrl(options.baseUrl) ?? null;

  /** @type {IcebergTableEntry[]} */
  const tables = [];
  /** @type {{url: string, reason: string}[]} */
  const skipped = [];
  /** Absolute URLs already queued or read: one document is never fetched twice. */
  const seen = new Set(rootUrl ? [rootUrl] : []);
  let visited = 0;
  let truncated = false;

  /** `child` links of one document, absolute, deduplicated. */
  const childrenOf = (document, base) => {
    const links = Array.isArray(document?.links) ? document.links.filter(isObject) : [];
    const out = [];
    for (const link of links) {
      if (link.rel !== 'child') continue;
      const href = httpUrl(link.href, base ?? undefined);
      if (!href) {
        if (text(link.href)) skipped.push({ url: text(link.href), reason: 'its address is not http(s)' });
        continue;
      }
      if (seen.has(href)) continue;
      seen.add(href);
      out.push(href);
    }
    return out;
  };

  let level = childrenOf(doc, rootUrl);
  for (let depth = 0; depth < maxDepth && level.length; depth++) {
    if (visited >= maxCollections) {
      truncated = true;
      break;
    }
    /** @type {string[]} */
    const next = [];
    const queue = [...level];
    let at = 0;
    const worker = async () => {
      for (;;) {
        abortIfCancelled(signal);
        if (visited >= maxCollections) {
          truncated = true;
          return;
        }
        const childUrl = queue[at++];
        if (!childUrl) return;
        visited += 1;
        const got = await fetchJson(fetchImpl, childUrl, signal);
        if (!got.ok) {
          skipped.push({ url: childUrl, reason: got.reason });
          continue;
        }
        const shape = classifyIcebergDocument(got.document);
        if (shape === 'catalog') {
          next.push(...childrenOf(got.document, childUrl));
          continue;
        }
        if (shape === 'collection') {
          const asset = icebergAssetOf(got.document, { baseUrl: childUrl });
          if (asset) tables.push(entryFromCollection(got.document, childUrl, asset, 'catalog'));
          else skipped.push({ url: childUrl, reason: `no Iceberg table (publishes ${assetTypesOf(got.document)})` });
          continue;
        }
        if (shape === 'table') {
          tables.push(entryFromTable(childUrl, got.document, 'catalog'));
          continue;
        }
        skipped.push({ url: childUrl, reason: 'it is not a STAC catalog, a STAC collection or an Iceberg table' });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    // A level we never started on is work not done, and the reader is told.
    if (next.length && depth + 1 >= maxDepth) truncated = true;
    level = next;
  }
  if (level.length && maxDepth === 0) truncated = true;

  return { tables, skipped, truncated, visited };
}

/** The catalog root a `/v1/config` URL (or a bare REST root) belongs to. */
function restRootOf(url) {
  const [withoutQuery] = String(url).split(/[?#]/);
  return withoutQuery.replace(/\/+$/, '').replace(/\/v1\/config$/i, '');
}

/** What to call a REST catalog that, unlike a STAC catalog, publishes no title. */
function restTitleOf(url) {
  return nameFromUrl(restRootOf(url)) || 'Iceberg REST catalog';
}

/**
 * Every table in an Iceberg REST catalog, over the protocol's read endpoints.
 *
 * This is NOT a client for a running catalog service: it sends no
 * credentials, calls no `/v1/oauth/tokens`, and writes nothing. It asks the
 * three GETs that a STATIC catalog -- a tree of JSON files on object storage,
 * which is what the testbed's `hydrography/iceberg-rest` is -- can answer:
 *
 *   GET /v1/{prefix}/namespaces
 *   GET /v1/{prefix}/namespaces/{ns}/tables
 *   GET /v1/{prefix}/namespaces/{ns}/tables/{table}      (one per table)
 *
 * A credentialled service answers the same three, so one that is open to the
 * browser works here too; one that is not fails at the first of them, with
 * its own status, and says so.
 *
 * The per-table load is what costs: it is also what pays, because its answer
 * carries BOTH the `metadata-location` to open and the metadata document
 * itself, so the row count, the snapshot count and the geometry column are
 * known without a second read. A table whose metadata location is not
 * http(s) -- an `s3://` URI, which is the common case for a warehouse not
 * published for the web -- is listed in `skipped` rather than offered as a
 * table that cannot be opened.
 *
 * Multi-level namespaces are joined with the unit separator the spec
 * prescribes (0x1F) and percent-encoded.
 *
 * @param {object} config The `/v1/config` document.
 * @param {Object} options
 * @param {string} options.baseUrl The URL that document came from.
 * @param {typeof fetch} [options.fetch]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxCollections] Tables loaded. Default 200.
 * @param {number} [options.concurrency] Tables loaded at once. Default 6.
 * @returns {Promise<{ tables: IcebergTableEntry[], skipped: {url: string, reason: string}[], truncated: boolean, visited: number }>}
 */
export async function walkIcebergRest(config, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;
  const maxTables = Number.isFinite(options.maxCollections) ? Math.max(1, Math.trunc(options.maxCollections)) : MAX_COLLECTIONS;
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 6));
  const root = restRootOf(httpUrl(options.baseUrl) ?? text(options.baseUrl));

  // A catalog may route every request under a prefix it chooses itself; the
  // config document is where it says so.
  const prefix = text(config?.overrides?.prefix) || text(config?.defaults?.prefix) || '';
  const v1 = `${root}/v1${prefix ? `/${encodeURIComponent(prefix)}` : ''}`;

  /** @type {{url: string, reason: string}[]} */
  const skipped = [];

  const namespacesUrl = `${v1}/namespaces`;
  const listed = await fetchJson(fetchImpl, namespacesUrl, signal);
  if (!listed.ok) {
    throw new CngError(
      `${root} answers at /v1/config, so it is an Iceberg REST catalog, but ${namespacesUrl} could not be read (${listed.reason}). ` +
        'A static catalog publishes that file; a running service may need credentials this page does not have.',
      'ICEBERG_METADATA_NOT_FOUND',
      { retryable: false, context: { url: namespacesUrl, status: listed.status } },
    );
  }
  const namespaces = Array.isArray(listed.document?.namespaces) ? listed.document.namespaces : [];

  /** @type {{levels: string[], name: string, path: string}[]} */
  const identifiers = [];
  for (const namespace of namespaces) {
    abortIfCancelled(signal);
    const levels = (Array.isArray(namespace) ? namespace : [namespace]).map(text).filter(Boolean);
    if (!levels.length) continue;
    const path = encodeURIComponent(levels.join('\u001f'));
    const tablesUrl = `${v1}/namespaces/${path}/tables`;
    const got = await fetchJson(fetchImpl, tablesUrl, signal);
    if (!got.ok) {
      skipped.push({ url: tablesUrl, reason: got.reason });
      continue;
    }
    const found = Array.isArray(got.document?.identifiers) ? got.document.identifiers : [];
    for (const identifier of found) {
      const name = text(identifier?.name);
      if (name) identifiers.push({ levels, name, path });
    }
  }

  const wanted = identifiers.slice(0, maxTables);
  /** @type {(IcebergTableEntry|null)[]} Kept by position: the catalog's order is the reader's. */
  const loaded = new Array(wanted.length).fill(null);
  let at = 0;
  const worker = async () => {
    for (;;) {
      abortIfCancelled(signal);
      const index = at++;
      const identifier = wanted[index];
      if (!identifier) return;
      const label = [...identifier.levels, identifier.name].join('.');
      const tableUrl = `${v1}/namespaces/${identifier.path}/tables/${encodeURIComponent(identifier.name)}`;
      const got = await fetchJson(fetchImpl, tableUrl, signal);
      if (!got.ok) {
        skipped.push({ url: tableUrl, reason: got.reason });
        continue;
      }
      const metadata = isObject(got.document?.metadata) ? got.document.metadata : null;
      if (!metadata) {
        skipped.push({ url: tableUrl, reason: 'the catalog answered without the table metadata' });
        continue;
      }
      const location = httpUrl(text(got.document['metadata-location']));
      if (!location) {
        skipped.push({
          url: tableUrl,
          reason: `its metadata location is not an http(s) URL a browser can read (${text(got.document['metadata-location']) || 'it published none'})`,
        });
        continue;
      }
      loaded[index] = entryFromTable(location, metadata, 'rest', { title: label, id: label, catalogType: 'rest' });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, wanted.length) }, worker));

  return {
    tables: loaded.filter(Boolean),
    skipped,
    truncated: identifiers.length > wanted.length,
    visited: namespaces.length + wanted.length,
  };
}
