// "Paste one URL, get Iceberg tables": classification, the table-root
// fallback, and the catalog walk.
//
// Shaped like the two live catalogs (measured 2026-12-03): the iceberg-go
// fixtures at data.source.coop/c-loftus/iceberg-geo-test-fixtures, whose
// `metadata/version-hint.text` holds the integer `10`, and the DuckDB-written
// testbed tables, whose version-hint holds a UUID and whose metadata file is
// `<uuid>.metadata.json`. A table ROOT URL on that host answers 404 with an
// XML body, which is why an HTTP error on the pasted URL has to fall through
// to the root attempt instead of being reported.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyIcebergDocument, metadataFileNamesFor, resolveIcebergInput, walkStacCatalog } from '../src/iceberg-input.js';

const ROOT = 'https://data.invalid/warehouse/dams';
const META = `${ROOT}/metadata/v10.metadata.json`;

/** An Iceberg v3 table metadata document, shaped like the live fixtures. */
const tableDoc = (overrides = {}) => ({
  'format-version': 3,
  'table-uuid': 'fb9e1a38-0d4c-4f1e-9a6e-1d2c3b4a5e6f',
  location: ROOT,
  'current-schema-id': 0,
  schemas: [
    {
      'schema-id': 0,
      fields: [
        { id: 1, name: 'id', type: 'string' },
        { id: 2, name: 'feature_name', type: 'string' },
        { id: 5, name: 'geometry', type: 'geometry(EPSG:4269)' },
      ],
    },
  ],
  'current-snapshot-id': 2423705212070091269,
  snapshots: [{ 'snapshot-id': 2423705212070091269, 'timestamp-ms': 1764000000000, summary: { operation: 'append', 'total-records': '20000' } }],
  ...overrides,
});

/** A STAC collection with the Portolan Iceberg extension, shaped like the live ones. */
const collectionDoc = (overrides = {}) => ({
  type: 'Collection',
  stac_version: '1.1.0',
  id: 'snapshots_basic',
  title: 'Three append snapshots',
  extent: { spatial: { bbox: [[-174, 17, -66, 71]] }, temporal: { interval: [[null, null]] } },
  'iceberg:catalog_type': 'static',
  'iceberg:current_snapshot_id': '2423705212070091269',
  'iceberg:format_version': 3,
  'table:primary_geometry': 'geometry',
  'table:row_count': 20000,
  'table:columns': [{ name: 'id', type: 'string' }, { name: 'feature_name', type: 'string' }, { name: 'geometry', type: 'geometry' }],
  assets: {
    iceberg: { href: META, type: 'application/vnd.apache.iceberg+json', roles: ['data', 'metadata'] },
  },
  ...overrides,
});

const catalogDoc = (children, overrides = {}) => ({
  type: 'Catalog',
  stac_version: '1.1.0',
  id: 'testbed',
  title: 'Iceberg testbed',
  links: [{ rel: 'self', href: 'https://data.invalid/catalog.json' }, ...children.map((href) => ({ rel: 'child', href, type: 'application/json' }))],
  ...overrides,
});

/**
 * A stub `fetch` over a map of URL -> body. A body may be a string (served as
 * text), an object (as JSON), a number (that HTTP status), or 'network' for a
 * fetch that never answers at all -- what CORS looks like to a page.
 */
function host(routes) {
  const log = [];
  const fetch = async (url) => {
    const key = String(url);
    log.push(key);
    const body = routes[key];
    if (body === undefined) return new Response('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
    if (body === 'network') throw new TypeError('fetch failed');
    if (typeof body === 'number') return new Response(null, { status: body });
    if (typeof body === 'string') return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, log };
}

// --- classification --------------------------------------------------------

test('a document says what it is: table, collection, catalog, or nothing we know', () => {
  assert.equal(classifyIcebergDocument(tableDoc()), 'table');
  assert.equal(classifyIcebergDocument(collectionDoc()), 'collection');
  assert.equal(classifyIcebergDocument(catalogDoc([])), 'catalog');

  // A STAC 1.0 document with no `type` member still classifies.
  assert.equal(classifyIcebergDocument({ stac_version: '1.0.0', id: 'x', extent: { spatial: {} } }), 'collection');
  assert.equal(classifyIcebergDocument({ stac_version: '1.0.0', id: 'x', links: [] }), 'catalog');

  // `format-version` alone is not an Iceberg table: a schema and a location or uuid are needed too.
  assert.equal(classifyIcebergDocument({ 'format-version': 3 }), null);
  assert.equal(classifyIcebergDocument({ 'format-version': 3, schemas: [] }), null);
  assert.equal(classifyIcebergDocument({ version: 3, schema: {}, location: 'x' }), null);
  for (const junk of [null, undefined, 42, 'text', [], {}]) assert.equal(classifyIcebergDocument(junk), null, String(junk));
});

test('a version-hint body names the metadata file, Hadoop-style or DuckDB-style', () => {
  // iceberg-go, Spark: the integer version. Live fixtures answer `10`.
  assert.deepEqual(metadataFileNamesFor('10'), ['v10.metadata.json', 'v10.gz.metadata.json', '10.metadata.json']);
  assert.deepEqual(metadataFileNamesFor(' 4\n'), ['v4.metadata.json', 'v4.gz.metadata.json', '4.metadata.json']);
  // DuckDB `COPY ... FORMAT iceberg`: the file's UUID stem.
  assert.deepEqual(metadataFileNamesFor('b4b63c08-0183-4cdc-9f8b-d257f668c972'), ['b4b63c08-0183-4cdc-9f8b-d257f668c972.metadata.json']);
  // A hint that already names a file is used as it stands.
  assert.deepEqual(metadataFileNamesFor('v7.metadata.json'), ['v7.metadata.json']);
  assert.deepEqual(metadataFileNamesFor('x.gz.metadata.json'), ['x.gz.metadata.json']);
  // Nothing usable: an empty hint, or one with a path or spaces in it.
  for (const junk of ['', '   ', 'a/b', 'two words']) assert.deepEqual(metadataFileNamesFor(junk), [], JSON.stringify(junk));
});

// --- a metadata.json URL ---------------------------------------------------

test('a metadata.json URL: one table, named for its folder, with its own schema read', async () => {
  const { fetch, log } = host({ [META]: tableDoc() });
  const got = await resolveIcebergInput(META, { fetch });
  assert.equal(got.kind, 'table');
  assert.equal(got.tables.length, 1);
  const [table] = got.tables;
  assert.equal(table.url, META);
  assert.equal(table.title, 'dams', 'the table folder, not the metadata file name');
  assert.equal(table.source, 'url');
  assert.equal(table.snapshotId, null, 'a bare URL pins nothing: read the current snapshot');
  assert.equal(table.geometryColumn, 'geometry', 'found in the table metadata itself');
  assert.deepEqual(table.fields, ['id', 'feature_name'], 'everything but the geometry');
  assert.equal(table.rowCount, 20000, 'from the current snapshot summary');
  assert.equal(log.length, 1, 'one request');
});

test('a document handed in with no URL of its own (a dropped file) still resolves', async () => {
  const got = await resolveIcebergInput({ document: tableDoc() }, { fetch: () => assert.fail('must not fetch') });
  assert.equal(got.kind, 'table');
  assert.equal(got.tables[0].url, null);
  assert.equal(got.tables[0].document['table-uuid'], 'fb9e1a38-0d4c-4f1e-9a6e-1d2c3b4a5e6f', 'the caller can open it without a URL');
});

// --- a STAC collection -----------------------------------------------------

test('a STAC collection: its Iceberg asset, with the snapshot it pins and its columns', async () => {
  const url = 'https://data.invalid/snapshots_basic/collection.json';
  const { fetch } = host({ [url]: collectionDoc() });
  const got = await resolveIcebergInput(url, { fetch });
  assert.equal(got.kind, 'collection');
  assert.equal(got.title, 'Three append snapshots');
  const [table] = got.tables;
  assert.equal(table.url, META);
  assert.equal(table.title, 'Three append snapshots');
  assert.equal(table.id, 'snapshots_basic');
  assert.equal(table.snapshotId, '2423705212070091269', 'the extension pins one');
  assert.equal(table.geometryColumn, 'geometry');
  assert.deepEqual(table.fields, ['id', 'feature_name']);
  assert.equal(table.rowCount, 20000);
  assert.equal(table.collectionUrl, url);
  assert.equal(table.source, 'collection');
  assert.equal(table.unsupported, undefined, 'a static catalog needs no warning');
});

test('a relative asset href resolves against the collection document', async () => {
  const url = 'https://data.invalid/basic/collection.json';
  const doc = collectionDoc({ assets: { iceberg: { href: './warehouse/metadata/v1.metadata.json', type: 'application/vnd.apache.iceberg+json' } } });
  const { fetch } = host({ [url]: doc });
  const got = await resolveIcebergInput(url, { fetch });
  assert.equal(got.tables[0].url, 'https://data.invalid/basic/warehouse/metadata/v1.metadata.json');
});

test('a STAC collection with no Iceberg table says what it does publish', async () => {
  const url = 'https://data.invalid/parishes/collection.json';
  const doc = collectionDoc({
    title: 'Jamaica parishes',
    assets: { tiles: { href: './p.pmtiles', type: 'application/vnd.pmtiles' }, data: { href: './p.parquet', type: 'application/vnd.apache.parquet' } },
  });
  const { fetch } = host({ [url]: doc });
  await assert.rejects(
    () => resolveIcebergInput(url, { fetch }),
    (err) => {
      assert.equal(err.code, 'ICEBERG_NOT_A_TABLE');
      assert.equal(err.retryable, false);
      assert.match(err.message, /Jamaica parishes/);
      assert.match(err.message, /application\/vnd\.pmtiles/, 'names the types it found');
      assert.match(err.message, /parquet/);
      return true;
    },
  );
});

test('a catalog type other than static is reported on the table, not refused', async () => {
  const url = 'https://data.invalid/rest/collection.json';
  const { fetch } = host({ [url]: collectionDoc({ 'iceberg:catalog_type': 'rest' }) });
  const got = await resolveIcebergInput(url, { fetch });
  assert.equal(got.tables.length, 1, 'still offered');
  assert.equal(got.tables[0].catalogType, 'rest');
  assert.match(got.tables[0].unsupported, /rest catalog/);
  assert.match(got.tables[0].unsupported, /credentials/);
});

// --- the table-root fallback ----------------------------------------------

test('a table ROOT url: version-hint.text names the metadata file (Hadoop integer)', async () => {
  const { fetch, log } = host({ [`${ROOT}/metadata/version-hint.text`]: '10', [META]: tableDoc() });
  const got = await resolveIcebergInput(ROOT, { fetch });
  assert.equal(got.kind, 'table');
  assert.equal(got.url, META);
  assert.equal(got.tables[0].source, 'root');
  assert.deepEqual(log, [ROOT, `${ROOT}/metadata/version-hint.text`, META], 'the root 404s first, exactly as source.coop does');
});

test('a table ROOT url, DuckDB style: the hint is a UUID', async () => {
  const uuid = 'b4b63c08-0183-4cdc-9f8b-d257f668c972';
  const file = `${ROOT}/metadata/${uuid}.metadata.json`;
  const { fetch } = host({ [`${ROOT}/metadata/version-hint.text`]: `${uuid}\n`, [file]: tableDoc() });
  const got = await resolveIcebergInput(`${ROOT}/`, { fetch });
  assert.equal(got.url, file, 'a trailing slash does not become a double slash');
});

test('the metadata FOLDER url is read as the table one level up', async () => {
  const { fetch } = host({ [`${ROOT}/metadata/version-hint.text`]: '10', [META]: tableDoc() });
  const got = await resolveIcebergInput(`${ROOT}/metadata`, { fetch });
  assert.equal(got.url, META);
});

test('a URL that is nothing we know lists everything that was tried', async () => {
  const { fetch } = host({ 'https://data.invalid/nope.json': { hello: 'world' } });
  await assert.rejects(
    () => resolveIcebergInput('https://data.invalid/nope.json', { fetch }),
    (err) => {
      assert.equal(err.code, 'ICEBERG_METADATA_NOT_FOUND');
      assert.equal(err.retryable, false);
      assert.match(err.message, /is not an Iceberg table, a STAC collection, a STAC catalog or an Iceberg REST catalog/);
      assert.match(err.message, /no metadata\/version-hint\.text/);
      assert.deepEqual(err.context.tried.map((t) => t.url), [
        'https://data.invalid/nope.json',
        'https://data.invalid/nope.json/metadata/version-hint.text',
        // The last thing a folder-shaped URL can be: a REST catalog root.
        'https://data.invalid/nope.json/v1/config',
      ]);
      assert.equal(err.context.tried[0].outcome, 'JSON of no known shape');
      assert.equal(err.context.tried[1].outcome, 'not found');
      assert.equal(err.context.tried[2].outcome, 'HTTP 404');
      return true;
    },
  );
});

test('a hint that points at a metadata file that is not one is reported with the hint', async () => {
  const { fetch } = host({ [`${ROOT}/metadata/version-hint.text`]: '10', [META]: { not: 'a table' } });
  await assert.rejects(
    () => resolveIcebergInput(ROOT, { fetch }),
    (err) => {
      assert.equal(err.code, 'ICEBERG_METADATA_NOT_FOUND');
      assert.match(err.message, /version-hint\.text says "10"/);
      assert.equal(err.context.tried.length, 6, 'the root, the hint, all three name forms of version 10, and /v1/config');
      assert.deepEqual(err.context.tried.slice(2, 5).map((t) => t.url.split('/').pop()), ['v10.metadata.json', 'v10.gz.metadata.json', '10.metadata.json']);
      return true;
    },
  );
});

// --- failures and cancellation --------------------------------------------

test('a fetch that never answers is CORS or no network, and says so', async () => {
  const { fetch, log } = host({ 'https://elsewhere.invalid/collection.json': 'network' });
  await assert.rejects(
    () => resolveIcebergInput('https://elsewhere.invalid/collection.json', { fetch }),
    (err) => {
      assert.equal(err.code, 'ICEBERG_FETCH_FAILED');
      assert.equal(err.retryable, true);
      assert.match(err.message, /CORS/);
      assert.match(err.message, /Access-Control-Allow-Origin/);
      assert.equal(err.context.url, 'https://elsewhere.invalid/collection.json');
      return true;
    },
  );
  assert.equal(log.length, 1, 'no point trying the root on the same host');
});

test('something that is not an http(s) URL is refused before any fetch', async () => {
  for (const junk of ['s3://bucket/table', 'not a url', '', null]) {
    await assert.rejects(
      () => resolveIcebergInput(junk, { fetch: () => assert.fail('must not fetch') }),
      (err) => {
        assert.equal(err.code, 'ICEBERG_NOT_A_TABLE');
        assert.match(err.message, /not an http\(s\) URL/);
        return true;
      },
      JSON.stringify(junk),
    );
  }
});

test('an aborted signal rejects with CANCELLED', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => resolveIcebergInput(META, { fetch: () => assert.fail('must not fetch'), signal: controller.signal }),
    (err) => err.code === 'CANCELLED',
  );
});

test('an abort during a catalog walk stops it', async () => {
  const controller = new AbortController();
  const children = Array.from({ length: 20 }, (_, i) => `https://data.invalid/c${i}/collection.json`);
  const routes = { 'https://data.invalid/catalog.json': catalogDoc(children) };
  for (const href of children) routes[href] = collectionDoc();
  const slow = host(routes);
  const fetch = async (url) => {
    const res = await slow.fetch(url);
    if (String(url).includes('/c0/')) controller.abort();
    return res;
  };
  await assert.rejects(() => resolveIcebergInput('https://data.invalid/catalog.json', { fetch, signal: controller.signal, concurrency: 1 }), (err) => err.code === 'CANCELLED');
});

// --- catalog walking ------------------------------------------------------

test('a catalog: every collection with a table, and why the others were skipped', async () => {
  const catalogUrl = 'https://data.invalid/catalog.json';
  const routes = {
    [catalogUrl]: catalogDoc(['./a/collection.json', './b/collection.json', './gone/collection.json', './tiles/collection.json']),
    'https://data.invalid/a/collection.json': collectionDoc({ id: 'a', title: 'A' }),
    'https://data.invalid/b/collection.json': collectionDoc({ id: 'b', title: 'B' }),
    'https://data.invalid/tiles/collection.json': collectionDoc({ id: 'tiles', title: 'Tiles', assets: { t: { href: './t.pmtiles', type: 'application/vnd.pmtiles' } } }),
  };
  const { fetch } = host(routes);
  const got = await resolveIcebergInput(catalogUrl, { fetch });
  assert.equal(got.kind, 'catalog');
  assert.equal(got.title, 'Iceberg testbed');
  assert.deepEqual(got.tables.map((t) => t.id), ['a', 'b']);
  assert.equal(got.tables[0].source, 'catalog');
  assert.equal(got.truncated, false);
  assert.deepEqual(got.skipped.map((s) => s.url).sort(), ['https://data.invalid/gone/collection.json', 'https://data.invalid/tiles/collection.json']);
  assert.match(got.skipped.find((s) => s.url.includes('gone')).reason, /HTTP 404/);
  assert.match(got.skipped.find((s) => s.url.includes('tiles')).reason, /no Iceberg table/);
});

test('a child on another host is followed, not stripped', async () => {
  // The testbed catalog links the c-loftus fixtures catalog on a different account.
  const catalogUrl = 'https://data.invalid/catalog.json';
  const foreign = 'https://other-host.invalid/fixtures/catalog.json';
  const routes = {
    [catalogUrl]: catalogDoc(['./own/collection.json', foreign]),
    'https://data.invalid/own/collection.json': collectionDoc({ id: 'own' }),
    [foreign]: catalogDoc(['./far/collection.json'], { id: 'fixtures' }),
    'https://other-host.invalid/fixtures/far/collection.json': collectionDoc({ id: 'far', title: 'Far away' }),
  };
  const { fetch } = host(routes);
  const got = await resolveIcebergInput(catalogUrl, { fetch, maxDepth: 3 });
  assert.deepEqual(got.tables.map((t) => t.id).sort(), ['far', 'own']);
  assert.equal(got.tables.find((t) => t.id === 'far').url, META);
  assert.deepEqual(got.skipped, []);
});

test('nested catalogs are walked to maxDepth, and a level not reached is truncated', async () => {
  const routes = {
    'https://data.invalid/catalog.json': catalogDoc(['./sub/catalog.json']),
    'https://data.invalid/sub/catalog.json': catalogDoc(['./deep/catalog.json', './t/collection.json'], { id: 'sub' }),
    'https://data.invalid/sub/t/collection.json': collectionDoc({ id: 'shallow' }),
    'https://data.invalid/sub/deep/catalog.json': catalogDoc(['./t/collection.json'], { id: 'deep' }),
    'https://data.invalid/sub/deep/t/collection.json': collectionDoc({ id: 'deepest' }),
  };
  const { fetch } = host(routes);

  const two = await resolveIcebergInput('https://data.invalid/catalog.json', { fetch });
  assert.deepEqual(two.tables.map((t) => t.id), ['shallow'], 'default maxDepth 2 reaches the sub-catalog but not below it');
  assert.equal(two.truncated, true, 'there was a level it never looked at');

  const three = await resolveIcebergInput('https://data.invalid/catalog.json', { fetch, maxDepth: 3 });
  assert.deepEqual(three.tables.map((t) => t.id).sort(), ['deepest', 'shallow']);
  assert.equal(three.truncated, false);
});

test('maxCollections caps the work and says it did', async () => {
  const children = Array.from({ length: 10 }, (_, i) => `https://data.invalid/c${i}/collection.json`);
  const routes = { 'https://data.invalid/catalog.json': catalogDoc(children) };
  children.forEach((href, i) => {
    routes[href] = collectionDoc({ id: `c${i}` });
  });
  const { fetch, log } = host(routes);
  const got = await resolveIcebergInput('https://data.invalid/catalog.json', { fetch, maxCollections: 4, concurrency: 1 });
  assert.equal(got.truncated, true);
  assert.equal(got.tables.length, 4);
  assert.equal(log.length, 5, 'the catalog itself plus four children');
});

test('a child linked twice is fetched once', async () => {
  const routes = {
    'https://data.invalid/catalog.json': catalogDoc(['./a/collection.json', './a/collection.json', 'https://data.invalid/a/collection.json']),
    'https://data.invalid/a/collection.json': collectionDoc({ id: 'a' }),
  };
  const { fetch, log } = host(routes);
  const got = await resolveIcebergInput('https://data.invalid/catalog.json', { fetch });
  assert.equal(got.tables.length, 1);
  assert.equal(log.filter((u) => u.includes('/a/')).length, 1);
});

test('a child whose address a browser cannot fetch is skipped, not fatal', async () => {
  const routes = { 'https://data.invalid/catalog.json': catalogDoc(['s3://bucket/t/collection.json', './ok/collection.json']), 'https://data.invalid/ok/collection.json': collectionDoc({ id: 'ok' }) };
  const { fetch } = host(routes);
  const got = await resolveIcebergInput('https://data.invalid/catalog.json', { fetch });
  assert.deepEqual(got.tables.map((t) => t.id), ['ok']);
  assert.deepEqual(got.skipped, [{ url: 's3://bucket/t/collection.json', reason: 'its address is not http(s)' }]);
});

test('walkStacCatalog is usable on its own, and counts what it read', async () => {
  const routes = {
    'https://data.invalid/catalog.json': catalogDoc(['./a/collection.json', './b/collection.json']),
    'https://data.invalid/a/collection.json': collectionDoc({ id: 'a' }),
    'https://data.invalid/b/collection.json': collectionDoc({ id: 'b' }),
  };
  const { fetch } = host(routes);
  const walked = await walkStacCatalog(catalogDoc(['./a/collection.json', './b/collection.json']), { baseUrl: 'https://data.invalid/catalog.json', fetch });
  assert.equal(walked.visited, 2, 'the root document was already in hand');
  assert.deepEqual(walked.tables.map((t) => t.id), ['a', 'b']);
});

test('an Iceberg metadata file linked straight from a catalog is a table too', async () => {
  const routes = { 'https://data.invalid/catalog.json': catalogDoc([META]), [META]: tableDoc() };
  const { fetch } = host(routes);
  const got = await resolveIcebergInput('https://data.invalid/catalog.json', { fetch });
  assert.deepEqual(got.tables.map((t) => t.title), ['dams']);
});

// --- live ------------------------------------------------------------------

const FIXTURES_CATALOG = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json';
const HILBERT_ROOT = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/warehouse/fixtures/hilbert_sorted';

// The one network-touching test in this file (the convention
// packages/extract-core/test/integration.test.js sets). Skipped rather than
// failed when data.source.coop is unreachable.
let networkOk = true;
try {
  const res = await fetch(FIXTURES_CATALOG);
  networkOk = res.ok;
} catch {
  networkOk = false;
}

test('live: the fixtures catalog walks to its 7 Iceberg tables, and a table root resolves', { skip: networkOk ? false : 'data.source.coop unreachable' }, async () => {
  const got = await resolveIcebergInput(FIXTURES_CATALOG, {});
  assert.equal(got.kind, 'catalog');
  assert.equal(got.tables.length, 7, `7 fixture tables, got ${got.tables.length}`);
  assert.deepEqual(got.skipped, []);
  assert.equal(got.truncated, false);
  for (const table of got.tables) {
    assert.match(table.url, /^https:\/\/data\.source\.coop\/.+\/metadata\/v\d+\.metadata\.json$/, table.url);
    assert.equal(table.source, 'catalog');
    assert.equal(table.catalogType, 'static');
    assert.equal(table.geometryColumn, 'geometry');
    assert.ok(table.snapshotId === null || /^\d+$/.test(table.snapshotId), 'a pinned snapshot is digits');
  }

  // The same tables, reached from a table ROOT instead. The version the hint
  // names moves whenever the fixture's owner rewrites it (v10 until December
  // 2026, v11 after), so the hint is read here rather than frozen: what is
  // under test is that resolution FOLLOWS it.
  const hint = (await fetch(`${HILBERT_ROOT}/metadata/version-hint.text`).then((r) => r.text())).trim();
  assert.match(hint, /^\d+$/, `version-hint.text: ${hint}`);
  const root = await resolveIcebergInput(HILBERT_ROOT, {});
  assert.equal(root.kind, 'table');
  assert.equal(root.url, `${HILBERT_ROOT}/metadata/v${hint}.metadata.json`);
  assert.equal(root.tables[0].source, 'root');
  assert.equal(root.tables[0].geometryColumn, 'geometry');
  assert.equal(root.tables[0].rowCount, 20000);
});

// --- an Iceberg REST catalog ------------------------------------------------
//
// Shaped like the testbed's static one (measured 2026-12-29):
// data.source.coop/portolan-mirrors/iceberg-testbed/hydrography/iceberg-rest
// is a tree of JSON files answering the protocol's four read endpoints, and
// 15 tables come back from it in about 3.6 s.

const REST = 'https://data.invalid/hydrography/iceberg-rest';
const CONFIG = `${REST}/v1/config`;
const restRoutes = (overrides = {}) => ({
  [CONFIG]: { defaults: {}, overrides: {}, endpoints: ['GET /v1/{prefix}/namespaces'] },
  [`${REST}/v1/namespaces`]: { namespaces: [['nhdplus_hr']] },
  [`${REST}/v1/namespaces/nhdplus_hr/tables`]: {
    identifiers: [{ namespace: ['nhdplus_hr'], name: 'nhd_flowline' }, { namespace: ['nhdplus_hr'], name: 'nhd_area' }],
  },
  [`${REST}/v1/namespaces/nhdplus_hr/tables/nhd_flowline`]: { 'metadata-location': META, metadata: tableDoc() },
  [`${REST}/v1/namespaces/nhdplus_hr/tables/nhd_area`]: { 'metadata-location': `${ROOT}/metadata/v11.metadata.json`, metadata: tableDoc() },
  ...overrides,
});

test('a /v1/config document is a REST catalog, told by `defaults` and `overrides` alone', () => {
  assert.equal(classifyIcebergDocument({ defaults: {}, overrides: {} }), 'rest-config');
  assert.equal(classifyIcebergDocument({ defaults: {}, overrides: {}, endpoints: [] }), 'rest-config');
  // And nothing else in the family is mistaken for one.
  assert.equal(classifyIcebergDocument(tableDoc()), 'table');
  assert.equal(classifyIcebergDocument(collectionDoc({ defaults: {}, overrides: {} })), 'collection');
  assert.equal(classifyIcebergDocument({ defaults: {} }), null, 'both members are required');
});

test('a REST catalog: its tables, named for the identifier, read over the three GETs', async () => {
  const { fetch, log } = host(restRoutes());
  const got = await resolveIcebergInput(CONFIG, { fetch });
  assert.equal(got.kind, 'rest-catalog');
  assert.equal(got.tables.length, 2);
  const [first] = got.tables;
  assert.equal(first.title, 'nhdplus_hr.nhd_flowline', 'the namespace and the name, not the folder the files happen to sit in');
  assert.equal(first.url, META, 'the metadata-location is what gets opened');
  assert.equal(first.source, 'rest');
  assert.equal(first.catalogType, 'rest');
  // The loadTable answer carries the metadata, so the listing is as rich as a
  // STAC one without a second read.
  assert.equal(first.rowCount, 20000);
  assert.equal(first.geometryColumn, 'geometry');
  assert.equal(got.tables[0].url !== got.tables[1].url, true, 'two tables, two metadata files');
  // Four reads for two tables: config, namespaces, the table list, two loads.
  assert.equal(log.length, 5);
  assert.equal(log.filter((u) => u.endsWith('/v1/namespaces')).length, 1);
});

test('a bare REST root resolves too: it is asked for /v1/config when nothing else works', async () => {
  const { fetch, log } = host(restRoutes());
  const got = await resolveIcebergInput(REST, { fetch });
  assert.equal(got.kind, 'rest-catalog');
  assert.equal(got.url, CONFIG);
  assert.equal(got.tables.length, 2);
  // The table-root attempt comes FIRST and costs one 404: a root with a
  // version-hint is a table, and that must not change.
  assert.ok(log.includes(`${REST}/metadata/version-hint.text`));
});

test('a REST table a browser cannot open is skipped, with the reason, not offered', async () => {
  const { fetch } = host(restRoutes({
    [`${REST}/v1/namespaces/nhdplus_hr/tables/nhd_area`]: { 'metadata-location': 's3://warehouse/nhd_area/metadata/v1.metadata.json', metadata: tableDoc() },
  }));
  const got = await resolveIcebergInput(CONFIG, { fetch });
  assert.equal(got.tables.length, 1);
  assert.equal(got.skipped.length, 1);
  assert.match(got.skipped[0].reason, /not an http\(s\) URL/);
  assert.match(got.skipped[0].reason, /s3:\/\/warehouse/);
});

test('a REST catalog whose namespaces cannot be read says so, naming the status', async () => {
  const { fetch } = host({ [CONFIG]: { defaults: {}, overrides: {} }, [`${REST}/v1/namespaces`]: 401 });
  await assert.rejects(resolveIcebergInput(CONFIG, { fetch }), (err) => {
    assert.equal(err.code, 'ICEBERG_METADATA_NOT_FOUND');
    assert.match(err.message, /HTTP 401/);
    assert.match(err.message, /credentials/);
    // AGENTS.md: "a failure says what was tried" -- `context.tried` is the
    // list. This branch used to drop it, so a reader was told about one URL
    // and not about the config document that led there.
    assert.ok(Array.isArray(err.context.tried), 'the tried list survives the REST branch');
    assert.ok(err.context.tried.some((t) => t.url === CONFIG), 'including the config document');
    assert.ok(err.context.tried.some((t) => t.url.endsWith('/v1/namespaces')));
    return true;
  });
});

test('a REST catalog that routes under a prefix is followed there', async () => {
  const { fetch, log } = host({
    [CONFIG]: { defaults: {}, overrides: { prefix: 'ws' } },
    [`${REST}/v1/ws/namespaces`]: { namespaces: [['a', 'b']] },
    [`${REST}/v1/ws/namespaces/a%1Fb/tables`]: { identifiers: [{ namespace: ['a', 'b'], name: 't' }] },
    [`${REST}/v1/ws/namespaces/a%1Fb/tables/t`]: { 'metadata-location': META, metadata: tableDoc() },
  });
  const got = await resolveIcebergInput(CONFIG, { fetch });
  assert.equal(got.tables.length, 1);
  assert.equal(got.tables[0].title, 'a.b.t', 'a multi-level namespace, joined with the unit separator in the URL');
  assert.ok(log.some((u) => u.includes('/v1/ws/namespaces/a%1Fb/tables')));
});

test('more REST tables than asked for is truncation, not silence', async () => {
  const { fetch } = host(restRoutes());
  const got = await resolveIcebergInput(CONFIG, { fetch, maxCollections: 1 });
  assert.equal(got.tables.length, 1);
  assert.equal(got.truncated, true);
});
