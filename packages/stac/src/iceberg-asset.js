// @cngeo/stac -- the Iceberg half of a STAC collection.
//
// Fields come from the Portolan STAC Iceberg extension
// (https://github.com/portolan-sdi/stac-iceberg-extension), which prefixes
// them `iceberg:`. The extension allows them on the asset or on the
// collection, so both are read, asset first.
//
// This module fetches nothing and imports no reader: `layersFromCollection`
// runs it over thousands of collections, so it must stay as cheap as a string
// test, and a page that only LISTS Iceberg tables must not fetch icebird.

import { CngError, LAYER_SPEC } from '@cngeo/spec';
import { httpUrl } from './url.js';
import { baseMediaType } from './media-type.js';

export const ICEBERG_MEDIA_TYPE = 'application/vnd.apache.iceberg+json';

const text = (v) => (typeof v === 'string' ? v : '');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A metadata.json href, with query and fragment off, for the extension test. */
const pathOf = (href) => text(href).split('#')[0].split('?')[0];

/**
 * Is this asset an Iceberg table's metadata.json? The media type is matched
 * as a substring, so a parameterised type counts; `.metadata.json` is the
 * fallback for an untyped asset, because every Iceberg writer names the file
 * that way.
 * @param {Record<string, any>} asset
 */
export function isIcebergAsset(asset) {
  if (!isObject(asset)) return false;
  if (baseMediaType(asset.type) === ICEBERG_MEDIA_TYPE || text(asset.type).includes(ICEBERG_MEDIA_TYPE)) return true;
  return /\.metadata\.json(\.gz)?$/i.test(pathOf(asset.href));
}

/** An `iceberg:` field, from the asset first and then its collection. */
function icebergField(asset, collection, name) {
  return asset?.[name] ?? collection?.[name];
}

/**
 * A snapshot id is a decimal string of digits; anything else is not one.
 *
 * A NUMBER is only accepted when it is a SAFE integer. An Iceberg snapshot id
 * is 64-bit and a STAC document that went through `JSON.parse` has already
 * rounded it (`7026158470797148354` -> `7026158470797148000`, AGENTS.md
 * pitfall 14). Stringifying that gives a pin for a snapshot the table does not
 * have -- `resolveSnapshotId` then silently reads the CURRENT snapshot while
 * the layer claims to be pinned. Null instead: the same current snapshot,
 * reached honestly, with no false pin on the LayerSpec.
 */
function snapshotIdOf(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value === 'bigint') return value >= 0n ? String(value) : null;
  return typeof value === 'string' && /^\d+$/.test(value.trim()) ? value.trim() : null;
}

/**
 * The Iceberg table a STAC collection publishes, or null when it publishes
 * none a browser can read.
 *
 * `url` is the asset href when that is an http(s) URL -- the extension
 * defines the href AS the metadata.json -- and `iceberg:metadata_location`
 * only when it is already absolute http(s): a table whose files are named
 * `s3://…` is not fetchable from a page, and a relative location has no base
 * to resolve against on an asset.
 *
 * @param {Record<string, any>} collection A STAC Collection.
 * @param {{ baseUrl: string }} options The collection document's own absolute URL.
 * @returns {{ key: string, url: string, snapshotId: string|null, geometryColumn: string|null,
 *   rowCount: number|null, formatVersion: number|null, tableId: string|null, catalogType: string|null,
 *   fields: string[], raw: string }|null}
 */
export function icebergAssetOf(collection, options = {}) {
  if (!isObject(collection)) return null;
  const baseUrl = httpUrl(options?.baseUrl);
  const assets = Object.entries(isObject(collection.assets) ? collection.assets : {}).filter(([, a]) => isObject(a));
  const found = assets.find(([, a]) => isIcebergAsset(a));
  if (!found) return null;
  const [key, asset] = found;

  const fromHref = httpUrl(asset.href, baseUrl);
  const location = icebergField(asset, collection, 'iceberg:metadata_location');
  const url = fromHref ?? (typeof location === 'string' && /^https?:\/\//i.test(location) ? location : null);
  if (!url) return null;

  const columns = Array.isArray(collection['table:columns']) ? collection['table:columns'].filter(isObject) : [];
  const primary = text(collection['table:primary_geometry']) || null;
  const rows = Number(collection['table:row_count']);
  const version = Number(icebergField(asset, collection, 'iceberg:format_version'));

  return {
    key,
    url,
    raw: text(asset.href),
    snapshotId: snapshotIdOf(icebergField(asset, collection, 'iceberg:current_snapshot_id')),
    geometryColumn: primary,
    rowCount: Number.isFinite(rows) && rows >= 0 ? rows : null,
    formatVersion: Number.isFinite(version) ? version : null,
    tableId: text(icebergField(asset, collection, 'iceberg:table_id')) || null,
    catalogType: text(icebergField(asset, collection, 'iceberg:catalog_type')) || null,
    // Column names a panel can offer as feature properties: everything but the geometry.
    fields: columns.map((c) => text(c.name)).filter((name) => name && name !== primary),
  };
}

/**
 * The `source` of an `iceberg` LayerSpec for a collection's table. Returns
 * null when the collection publishes no readable Iceberg table.
 * @param {Record<string, any>} collection
 * @param {{ baseUrl: string }} options
 */
export function icebergLayerSource(collection, options = {}) {
  const asset = icebergAssetOf(collection, options);
  if (!asset) return null;
  return {
    key: asset.key,
    source: {
      url: asset.url,
      ...(asset.snapshotId ? { snapshotId: asset.snapshotId } : {}),
      ...(asset.geometryColumn ? { geometryColumn: asset.geometryColumn } : {}),
      ...(asset.fields.length ? { fields: asset.fields } : {}),
      ...(asset.rowCount !== null ? { rowCount: asset.rowCount } : {}),
      ...(asset.tableId ? { tableId: asset.tableId } : {}),
    },
  };
}

/**
 * Open the Iceberg table a STAC collection publishes. One request (the
 * table's metadata.json) on top of the collection document the caller
 * already has.
 *
 * Fetches `icebird` the first time it is called -- unlike everything else in
 * this module, which is why it is the only async function here.
 * @param {Record<string, any>} collection
 * @param {{ baseUrl: string, crsDefinitions?: Record<string, string>, signal?: AbortSignal }} options
 * @returns {Promise<import('./iceberg-table.js').IcebergTable>}
 */
export async function openIcebergFromCollection(collection, options = {}) {
  const asset = icebergAssetOf(collection, options);
  if (!asset) {
    throw new CngError('That STAC collection publishes no Iceberg table a browser can read (no asset with an http(s) metadata.json).', 'ICEBERG_INVALID_URL', {
      retryable: false,
      context: { collection: isObject(collection) ? collection.id : undefined },
    });
  }
  const { openIcebergTable } = await import('./iceberg-table.js');
  const table = await openIcebergTable(asset.url, options);
  table.stac = asset;
  return table;
}

/** The LayerSpec version this package writes, re-exported so a caller can assert on it. */
export { LAYER_SPEC };
