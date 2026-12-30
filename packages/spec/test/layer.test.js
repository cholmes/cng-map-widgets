import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAYER_SPEC, LAYER_KINDS, RENDERABLE_KINDS, validateLayerSpec, layerSlug } from '../src/layer.js';

const ok = { spec: 'cng-layer/1.0', id: 'a', title: 'A', kind: 'cog', source: { url: 'https://x/y.tif' }, attribution: [] };

test('the contract version and kinds are what the design names', () => {
  assert.equal(LAYER_SPEC, 'cng-layer/1.0');
  assert.deepEqual([...LAYER_KINDS], ['pmtiles-vector', 'raster-tiles', 'cog', 'scenes', 'geojson', 'iceberg', 'timeline', 'table', 'unsupported']);
  assert.deepEqual([...RENDERABLE_KINDS], ['pmtiles-vector', 'raster-tiles', 'cog', 'scenes', 'geojson', 'iceberg', 'timeline']);
  assert.throws(() => LAYER_KINDS.push('wms'));
});

test('a minimal spec validates and comes back as a copy', () => {
  const out = validateLayerSpec(ok);
  assert.deepEqual(out, ok);
  assert.notEqual(out, ok);
  assert.notEqual(out.source, ok.source);
});

test('title defaults to id; attribution defaults to []', () => {
  const out = validateLayerSpec({ spec: 'cng-layer/1.0', id: 'a', kind: 'cog', source: { url: 'https://x/y.tif' } });
  assert.equal(out.title, 'a');
  assert.deepEqual(out.attribution, []);
});

for (const [name, patch, field] of [
  ['wrong spec version', { spec: 'cng-layer/2.0' }, 'spec'],
  ['empty id', { id: '' }, 'id'],
  ['unknown kind', { kind: 'wms' }, 'kind'],
  ['cog without a url', { source: {} }, 'source.url'],
  ['relative url', { source: { url: './y.tif' } }, 'source.url'],
  ['bbox with w > e', { bbox: [10, 0, -10, 5] }, 'bbox'],
  ['bbox with a NaN', { bbox: [0, 0, NaN, 5] }, 'bbox'],
  ['attribution that is not an array', { attribution: 'CC-BY' }, 'attribution'],
]) {
  test(`refuses: ${name}`, () => {
    assert.throws(
      () => validateLayerSpec({ ...ok, ...patch }),
      (e) => e.code === 'LAYER_INVALID' && e.retryable === false && e.context.field === field,
    );
  });
}

test('refuses a non-object', () => {
  assert.throws(() => validateLayerSpec(null), (e) => e.code === 'LAYER_INVALID' && e.context.field === 'spec');
});

test('pmtiles-vector needs a url and a layers array', () => {
  assert.throws(
    () => validateLayerSpec({ ...ok, kind: 'pmtiles-vector', source: { url: 'https://x/t.pmtiles' } }),
    (e) => e.code === 'LAYER_INVALID' && e.context.field === 'source.layers',
  );
  const out = validateLayerSpec({ ...ok, kind: 'pmtiles-vector', source: { url: 'https://x/t.pmtiles', layers: ['roads'] } });
  assert.deepEqual(out.source.layers, ['roads']);
});

test('geojson accepts inline data or a url, not neither', () => {
  validateLayerSpec({ ...ok, kind: 'geojson', source: { data: { type: 'FeatureCollection', features: [] } } });
  validateLayerSpec({ ...ok, kind: 'geojson', source: { url: 'https://x/a.geojson' } });
  assert.throws(() => validateLayerSpec({ ...ok, kind: 'geojson', source: {} }), (e) => e.context.field === 'source');
});

test('scenes needs a collection url and an items description', () => {
  validateLayerSpec({ ...ok, kind: 'scenes', source: { collectionUrl: 'https://x/collection.json', items: { kind: 'partitioned' } } });
  assert.throws(
    () => validateLayerSpec({ ...ok, kind: 'scenes', source: { collectionUrl: 'https://x/collection.json', items: { kind: 'parquet' } } }),
    (e) => e.context.field === 'source.items.url',
  );
});

test('timeline needs chunks, each with an id, an http(s) url and its dates', () => {
  const chunk = { id: '2024', start: '20240101', end: '20241231', url: 'https://example.org/2024.pmtiles' };
  const spec = (source) => ({ spec: 'cng-layer/1.0', id: 'fires', kind: 'timeline', source });
  assert.equal(validateLayerSpec(spec({ chunks: [chunk], aggregate: { layer: 'aggregate' } })).source.chunks.length, 1);
  const refused = (source, field) => assert.throws(() => validateLayerSpec(spec(source)), (e) => e.code === 'LAYER_INVALID' && e.context.field === field);
  refused({}, 'source.chunks');
  refused({ chunks: [] }, 'source.chunks');
  refused({ chunks: 'https://example.org/2024.pmtiles' }, 'source.chunks');
  refused({ chunks: [{ ...chunk, id: '' }] }, 'source.chunks[0].id');
  refused({ chunks: [chunk, { ...chunk, id: 'b', url: 's3://bucket/b.pmtiles' }] }, 'source.chunks[1].url');
  refused({ chunks: [{ ...chunk, start: undefined }] }, 'source.chunks[0].start');
  refused({ chunks: [{ ...chunk, end: 42 }] }, 'source.chunks[0].end');
});

test('unsupported carries a reason and the asset types found', () => {
  const out = validateLayerSpec({ ...ok, kind: 'unsupported', source: { reason: 'zarr', assetTypes: ['application/vnd+zarr'] } });
  assert.equal(out.source.reason, 'zarr');
  assert.throws(() => validateLayerSpec({ ...ok, kind: 'unsupported', source: {} }), (e) => e.context.field === 'source.reason');
});

test('a valid bbox and temporal pass through', () => {
  const out = validateLayerSpec({ ...ok, bbox: [-10, -5, 10, 5], temporal: ['2020-01-01T00:00:00Z', null] });
  assert.deepEqual(out.bbox, [-10, -5, 10, 5]);
  assert.deepEqual(out.temporal, ['2020-01-01T00:00:00Z', null]);
});

// Layer documents come from remote catalogs. Anything that may end up in an
// href or an <img src> has to be http(s) before a UI ever sees it.
test('refuses a thumbnail or an attribution url that is not http(s)', () => {
  assert.throws(() => validateLayerSpec({ ...ok, thumbnail: 'javascript:alert(1)' }), (e) => e.code === 'LAYER_INVALID' && e.context.field === 'thumbnail');
  assert.throws(
    () => validateLayerSpec({ ...ok, attribution: [{ text: 'x', url: 'javascript:alert(1)' }] }),
    (e) => e.code === 'LAYER_INVALID' && e.context.field === 'attribution.url',
  );
  const fine = validateLayerSpec({ ...ok, thumbnail: 'https://x/t.jpg', attribution: [{ text: 'x', url: 'https://x/licence' }, { text: 'no url' }] });
  assert.equal(fine.thumbnail, 'https://x/t.jpg');
});

test('every url is checked, including a geojson url given beside inline data', () => {
  assert.throws(
    () => validateLayerSpec({ ...ok, kind: 'geojson', source: { data: { type: 'FeatureCollection', features: [] }, url: 'ftp://x/a.geojson' } }),
    (e) => e.context.field === 'source.url',
  );
});

test('a source that cannot be copied is refused as invalid, not with a raw error', () => {
  assert.throws(() => validateLayerSpec({ ...ok, source: { url: 'https://x/y.tif', onload() {} } }), (e) => e.code === 'LAYER_INVALID' && e.context.field === 'source');
});

test('layerSlug keeps ids usable as MapLibre ids', () => {
  assert.equal(layerSlug('a/b c:d'), 'a-b-c-d');
  assert.equal(layerSlug('ok_id-1'), 'ok_id-1');
  assert.equal(layerSlug('naip:overview_national'), 'naip-overview_national');
});

// --- iceberg ---------------------------------------------------------------
// A kind whose whole source is one URL plus what to read of it, so the checks
// are about what a WRONG value would do on the map: a snapshot id that lost
// precision as a double would draw a different commit with no error, and a
// local ref that is gone would draw nothing.

const iceberg = (source) => ({ spec: 'cng-layer/1.0', id: 't', kind: 'iceberg', source });

test('an iceberg spec needs only a metadata.json URL', () => {
  const out = validateLayerSpec(iceberg({ url: 'https://h/t/metadata/v1.metadata.json' }));
  assert.equal(out.kind, 'iceberg');
  assert.equal(out.source.url, 'https://h/t/metadata/v1.metadata.json');
  assert.ok(RENDERABLE_KINDS.includes('iceberg'), 'and it is drawable');
});

test('an iceberg spec carries what to read of the table', () => {
  const out = validateLayerSpec(
    iceberg({
      url: 'https://h/t/metadata/v1.metadata.json',
      snapshotId: '2423705212070091269',
      geometryColumn: 'geom',
      fields: ['id', 'name'],
      maxFeatures: 1000,
      followView: false,
      rowCount: 20000,
    }),
  );
  assert.equal(out.source.snapshotId, '2423705212070091269', 'kept as a string: 64-bit ids do not survive a double');
  assert.deepEqual(out.source.fields, ['id', 'name']);
  assert.equal(out.source.followView, false);
});

test('an iceberg spec may turn the byte budget off with Infinity', () => {
  // The documented off-switch (AGENTS.md pitfall 18, and `features()` takes
  // it): a `Number.isFinite` test refused the one value the docs name.
  const out = validateLayerSpec(iceberg({ url: 'https://h/t/metadata/v1.metadata.json', maxBytes: Infinity }));
  assert.equal(out.source.maxBytes, Infinity);
  // A finite budget still has to be a positive number of bytes.
  for (const bad of [0, -1, Number.NaN, '32']) {
    assert.throws(
      () => validateLayerSpec(iceberg({ url: 'https://h/t/metadata/v1.metadata.json', maxBytes: bad })),
      (err) => err.code === 'LAYER_INVALID' && err.context.field === 'source.maxBytes',
      `maxBytes: ${String(bad)}`,
    );
  }
});

test('a dropped iceberg table names itself instead of a URL', () => {
  const out = validateLayerSpec(iceberg({ local: true, ref: 'dropped:ch-aerodromes' }));
  assert.equal(out.source.ref, 'dropped:ch-aerodromes');
  assert.throws(() => validateLayerSpec(iceberg({ local: true })), (err) => err.code === 'LAYER_INVALID' && err.context.field === 'source.ref');
});

test('an iceberg spec can ask for a working copy, with or without its rails', () => {
  const base = { url: 'https://h/t/metadata/v1.metadata.json' };
  assert.equal(validateLayerSpec(iceberg({ ...base, copy: true })).source.copy, true);
  assert.equal(validateLayerSpec(iceberg({ ...base, copy: false })).source.copy, false, 'false is as valid as absent');
  assert.equal(validateLayerSpec(iceberg(base)).source.copy, undefined);
  const sized = validateLayerSpec(iceberg({ ...base, copy: { budget: 48 * 1024 * 1024, maxRows: 200000 } }));
  assert.equal(sized.source.copy.maxRows, 200000);
  // The one that mattered: a truthy value the renderer cannot act on used to
  // pass, and the layer then silently took the re-read path instead.
  assert.throws(
    () => validateLayerSpec(iceberg({ ...base, copy: 'yes-please' })),
    (err) => err.code === 'LAYER_INVALID' && err.context.field === 'source.copy',
  );
});

for (const [name, source, field] of [
  ['no url at all', {}, 'source.url'],
  ['an s3 url', { url: 's3://bucket/t/metadata/v1.metadata.json' }, 'source.url'],
  ['a snapshot id that is not digits', { url: 'https://h/t/metadata/v1.metadata.json', snapshotId: 'latest' }, 'source.snapshotId'],
  ['a snapshot id past the safe integer range', { url: 'https://h/t/metadata/v1.metadata.json', snapshotId: 2423705212070091269 }, 'source.snapshotId'],
  ['an empty geometry column', { url: 'https://h/t/metadata/v1.metadata.json', geometryColumn: '' }, 'source.geometryColumn'],
  ['fields that are not names', { url: 'https://h/t/metadata/v1.metadata.json', fields: [1, 2] }, 'source.fields'],
  ['a maxFeatures of zero', { url: 'https://h/t/metadata/v1.metadata.json', maxFeatures: 0 }, 'source.maxFeatures'],
  ['a followView that is not a boolean', { url: 'https://h/t/metadata/v1.metadata.json', followView: 'yes' }, 'source.followView'],
  ['a copy that is a bare string', { url: 'https://h/t/metadata/v1.metadata.json', copy: 'yes-please' }, 'source.copy'],
  ['a copy that is an array', { url: 'https://h/t/metadata/v1.metadata.json', copy: [48] }, 'source.copy'],
  ['a copy budget of zero', { url: 'https://h/t/metadata/v1.metadata.json', copy: { budget: 0 } }, 'source.copy.budget'],
  ['a fractional copy maxRows', { url: 'https://h/t/metadata/v1.metadata.json', copy: { maxRows: 1.5 } }, 'source.copy.maxRows'],
  ['an infinite copy budget', { url: 'https://h/t/metadata/v1.metadata.json', copy: { budget: Infinity } }, 'source.copy.budget'],
]) {
  test(`an iceberg spec with ${name} is refused, naming the field`, () => {
    assert.throws(
      () => validateLayerSpec(iceberg(source)),
      (err) => err.code === 'LAYER_INVALID' && err.context.field === field,
    );
  });
}
// `raster-tiles` (issue #19): a server-rendered XYZ tileset, read off a
// tiles-service TileJSON. The one tier of the seamless raster ladder that
// needs no client renderer beyond a MapLibre raster source.
test('raster-tiles needs tile templates, each an absolute http(s) URL', () => {
  const tiles = { ...ok, kind: 'raster-tiles', source: { tiles: ['https://t/raster/x/p/{z}/{x}/{y}.png'] } };
  assert.equal(validateLayerSpec(tiles).source.tiles.length, 1);
  assert.throws(() => validateLayerSpec({ ...tiles, source: { tiles: [] } }), (e) => e.context.field === 'source.tiles');
  assert.throws(() => validateLayerSpec({ ...tiles, source: {} }), (e) => e.context.field === 'source.tiles');
  assert.throws(() => validateLayerSpec({ ...tiles, source: { tiles: ['/r/{z}/{x}/{y}.png'] } }), (e) => e.context.field === 'source.tiles[0]');
});

test('raster-tiles checks the numbers a MapLibre raster source reads', () => {
  const base = { ...ok, kind: 'raster-tiles', source: { tiles: ['https://t/{z}/{x}/{y}.png'] } };
  const full = validateLayerSpec({ ...base, source: { ...base.source, minzoom: 0, maxzoom: 16, tileSize: 256, bounds: [-180, -85, 180, 85] } });
  assert.equal(full.source.maxzoom, 16);
  for (const field of ['minzoom', 'maxzoom', 'tileSize']) {
    assert.throws(() => validateLayerSpec({ ...base, source: { ...base.source, [field]: '16' } }), (e) => e.context.field === `source.${field}`);
  }
  assert.throws(() => validateLayerSpec({ ...base, source: { ...base.source, bounds: [-180, -85, 180] } }), (e) => e.context.field === 'source.bounds');
});

test('raster-tiles is a renderable kind', () => {
  assert.equal(LAYER_KINDS.includes('raster-tiles'), true);
  assert.equal(RENDERABLE_KINDS.includes('raster-tiles'), true);
});

// A `cog` source may state the display range of a file that carries none of
// its own -- anything with more than 8 bits a sample. See the cog renderer in
// @cngeo/maplibre for what a consumer does with it.
test('a cog source.rescale must be [min, max] with max > min, and is optional', () => {
  const spec = validateLayerSpec({ ...ok, source: { url: 'https://x/y.tif', rescale: [456, 1174] } });
  assert.deepEqual(spec.source.rescale, [456, 1174]);
  assert.equal(validateLayerSpec(ok).source.rescale, undefined);
  for (const bad of [[5, 5], [10, 5], [1], [1, 2, 3], ['1', '2'], [1, NaN], 'wide', {}]) {
    assert.throws(
      () => validateLayerSpec({ ...ok, source: { url: 'https://x/y.tif', rescale: bad } }),
      (err) => err.code === 'LAYER_INVALID' && err.context.field === 'source.rescale',
      JSON.stringify(bad),
    );
  }
});
