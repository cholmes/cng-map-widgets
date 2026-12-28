// Test-only: a `cng-pqidx/1.0` document for the `scenes-fixture.js` parquet,
// built from that file's REAL footer by `indexFromMetadata` -- never hand
// written, so a test can never assert against an index the generator would
// not produce -- plus a `fetch` that serves the parquet over Range and the
// index document at a URL of its own.
//
// The index may be served from a different host than the parquet it
// describes (design doc §6.8 rule 2: offsets are absolute), which is what
// makes the whole feature testable before any publisher republishes, and
// is also why these two are separate URLs here.

import './hyparquet-setup.js';
import * as hyparquet from 'hyparquet';
import { indexFromMetadata } from '../../src/parquet-index.js';
import { scenesHost, SCENES_URL } from './scenes-fixture.js';

export const INDEX_URL = 'https://index.invalid/scenes.pqidx.json';

/** An AsyncBuffer over an in-memory Uint8Array -- no network. */
function bufferOf(bytes) {
  return {
    byteLength: bytes.byteLength,
    async slice(start, end) {
      return bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + (end ?? bytes.byteLength));
    },
  };
}

/** The real footer of `bytes`, as `openParquetFile` would read it. */
export async function footerOf(bytes) {
  return hyparquet.parquetMetadataAsync(bufferOf(bytes), { initialFetchSize: 65_536, geoparquet: false });
}

/**
 * A `cng-pqidx/1.0` document for `bytes`, generated from its own footer.
 * @param {Uint8Array} bytes
 * @param {{ columns?: string[], stats?: string[], href?: string, lastModified?: string, byteLength?: number, uncompressed?: boolean }} [options]
 */
export async function indexDocFor(bytes, options = {}) {
  const metadata = await footerOf(bytes);
  const doc = indexFromMetadata(metadata, {
    file: {
      href: options.href ?? SCENES_URL,
      byteLength: options.byteLength ?? bytes.byteLength,
      ...(options.lastModified !== undefined ? { lastModified: options.lastModified } : {}),
    },
    ...(options.columns ? { columns: options.columns } : {}),
    ...(options.stats ? { stats: options.stats } : {}),
    ...(options.uncompressed !== undefined ? { uncompressed: options.uncompressed } : {}),
    generator: 'pqidx-fixture',
  });
  // Through real JSON: what would actually travel over HTTP.
  return JSON.parse(JSON.stringify(doc));
}

/**
 * `scenesHost` plus an index document at `INDEX_URL`.
 *
 * `state.indexStatus` (default 200) and `state.indexBody` (default the
 * generated document) are what a test changes to make the index 404,
 * unparseable, or a different document. `state.lastModified`, when set, is
 * sent on every parquet response -- the other half of the staleness
 * binding (design doc §6.2).
 *
 * @param {Uint8Array} bytes
 * @param {object} indexDoc
 */
export function indexedHost(bytes, indexDoc) {
  const parquet = scenesHost(bytes);
  const state = { indexStatus: 200, indexBody: indexDoc, lastModified: null, indexRequests: 0 };
  const fetch = async (url, init = {}) => {
    if (String(url) === INDEX_URL) {
      state.indexRequests += 1;
      if (state.indexStatus !== 200) return new Response(null, { status: state.indexStatus });
      const body = typeof state.indexBody === 'string' ? state.indexBody : JSON.stringify(state.indexBody);
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const res = await parquet.fetch(url, init);
    if (!state.lastModified) return res;
    const headers = new Headers(res.headers);
    headers.set('last-modified', state.lastModified);
    return new Response(res.status === 206 ? await res.arrayBuffer() : null, { status: res.status, headers });
  };
  return { fetch, state, parquet };
}
