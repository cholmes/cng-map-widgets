// `resolveDataset()` -- the §2.4 derivation when the collection JSON comes
// over the network, as opposed to `descriptorFromCollection()` (same
// derivation on a document the caller already has; see
// descriptor-from-collection.test.js).
//
// Fix (imagery-first-load): a cold Sentinel-2-like search fetched the
// collection document three times (the page, `resolveDataset`, and
// `enumeratePartitions`'s `stac-items` enumeration). This covers the
// `options.collectionDocument` seam `resolveDataset` now accepts, and the
// write-back it performs when IT is the one that fetches the document, so
// a caller downstream (`planRequest`/`describeDataset`) can reuse it for a
// `stac-items` enumeration without fetching the collection a second time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDataset, descriptorFromCollection } from '../src/dataset-resolve.js';

const COLLECTION_URL = 'https://example.test/mock/detections/collection.json';

function hiveCollection() {
  return {
    id: 'detections',
    'partition:scheme': 'hive',
    'partition:glob': './year=*/*.parquet',
    'partition:keys': [{ name: 'year', type: 'int32' }],
    'table:columns': [{ name: 'geometry', type: 'geometry' }, { name: 'datetime', type: 'timestamp' }],
    assets: {},
  };
}

function portolanDescriptor() {
  return { spec: 'cng-dataset/1.0', id: 'detections', source: { kind: 'portolan-collection', url: COLLECTION_URL } };
}

test('resolveDataset: with options.collectionDocument, the collection is never fetched', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    throw new Error('must not be called: the document was already supplied');
  };
  const resolved = await resolveDataset(portolanDescriptor(), { fetch: fetchImpl, collectionDocument: hiveCollection() });
  assert.deepEqual(calls, []);
  assert.equal(resolved.source.kind, 'hive');
  assert.equal(resolved.source.enumeration.kind, 'stac-items');
  // Same derivation as the in-memory path, so a caller cannot tell which one ran.
  assert.deepEqual(resolved, descriptorFromCollection(hiveCollection(), { id: 'detections', baseUrl: COLLECTION_URL }));
});

test('resolveDataset: with no collectionDocument, it fetches exactly once and writes the document back onto options', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => hiveCollection() };
  };
  const options = { fetch: fetchImpl };
  const resolved = await resolveDataset(portolanDescriptor(), options);
  assert.deepEqual(calls, [COLLECTION_URL]);
  assert.equal(resolved.source.kind, 'hive');
  // The write-back: a caller (planRequest/describeDataset) that goes on to
  // enumerate this resolved source's `stac-items` partitions can forward
  // `options.collectionDocument` and skip fetching the collection again.
  assert.deepEqual(options.collectionDocument, hiveCollection());
});

test('resolveDataset: a non-portolan-collection source is returned unchanged, collectionDocument or not', async () => {
  const descriptor = { spec: 'cng-dataset/1.0', id: 'x', source: { kind: 'parquet', url: 'https://example.test/x.parquet' } };
  const fetchImpl = async () => {
    throw new Error('must not be called');
  };
  assert.equal(await resolveDataset(descriptor, { fetch: fetchImpl }), descriptor);
  assert.equal(await resolveDataset(descriptor, { fetch: fetchImpl, collectionDocument: {} }), descriptor);
});

// Design doc §8: the explicit and opt-in index-discovery fields live on the
// source a CALLER hands in, and resolving a `portolan-collection` replaces
// that source wholesale -- so they have to be carried, or the only mechanism
// available for a collection that declares no indexes silently does nothing.
test('resolveDataset carries indexUrl/indexes/indexNaming from the source it was given onto the one it derives', async () => {
  const indexes = { 'https://example.test/mock/detections/year=2025/detections.parquet': 'http://localhost:8123/2025.pqidx.json' };
  const resolved = await resolveDataset(
    { spec: 'cng-dataset/1.0', id: 'detections', source: { kind: 'portolan-collection', url: COLLECTION_URL, indexes, indexNaming: '{stem}.pqidx.json' } },
    { collectionDocument: hiveCollection() },
  );
  assert.equal(resolved.source.kind, 'hive');
  assert.deepEqual(resolved.source.indexes, indexes);
  assert.equal(resolved.source.indexNaming, '{stem}.pqidx.json');
});

test('resolveDataset adds no index fields to a source that declared none, and never reads them off the collection', async () => {
  const collection = { ...hiveCollection(), 'cng:index_spec': 'cng-pqidx/1.0', 'cng:index_naming': '{stem}.pqidx.json' };
  const resolved = await resolveDataset({ spec: 'cng-dataset/1.0', id: 'detections', source: { kind: 'portolan-collection', url: COLLECTION_URL } }, { collectionDocument: collection });
  assert.ok(!('indexes' in resolved.source));
  assert.ok(!('indexNaming' in resolved.source));
  assert.ok(!('indexUrl' in resolved.source));
});
