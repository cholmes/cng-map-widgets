// @cngeo/stac -- reading an Iceberg table out of what the user dropped.
//
// The fixtures are the real local testbed tables at
// /Users/cholmes/repos/iceberg-testbed/build/tables (read only, never
// written): `ch-aerodromes`, whose recorded locations are https URLs under
// data.source.coop, and `probe`, whose locations are `file://`. Those two
// cover both halves of the design -- a published table whose files happen to
// be in hand, and a table that CANNOT be read any other way than from the
// drop. When the testbed is absent the path tests are skipped rather than
// failed, and the synthetic drops below still cover the logic.

import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_LOCAL_BYTES,
  MIN_SUFFIX_SEGMENTS,
  chooseMetadataFile,
  classifyLocalDrop,
  localEntries,
  localIcebergSource,
  looksLikeTableMetadata,
  matchBySuffix,
  pathSuffixIndex,
  rangeFetchResolver,
} from '../src/iceberg-local.js';

const TESTBED = '/Users/cholmes/repos/iceberg-testbed/build/tables';

/** A File from bytes, the way a browser hands one over. */
function fileOf(name, contents) {
  const bytes = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents;
  return new File([bytes], name.split('/').pop());
}

/** `{ path, file }` entries for a synthetic drop: `{ 'a/b.json': 'contents' }`. */
function drop(map) {
  return Object.entries(map).map(([p, contents]) => ({ path: p, file: fileOf(p, contents) }));
}

/** Every file of a testbed table folder as `{ path, file }`, as a dropped folder would arrive. */
async function dropTable(name, { exclude = [] } = {}) {
  const root = path.join(TESTBED, name);
  const out = [];
  const walk = async (dir, prefix) => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) await walk(full, rel);
      else if (!exclude.some((pattern) => rel.includes(pattern))) out.push({ path: `${name}/${rel}`, file: fileOf(rel, await readFile(full)) });
    }
  };
  await walk(root, '');
  return out;
}

const testbed = await stat(TESTBED).then(
  () => true,
  () => false,
);

// --- normalising a drop -----------------------------------------------------

test('localEntries takes files, pairs and a lone file', () => {
  const plain = fileOf('v1.metadata.json', '{}');
  assert.deepEqual(localEntries(plain).map((e) => e.path), ['v1.metadata.json']);
  assert.deepEqual(localEntries([plain]).map((e) => e.path), ['v1.metadata.json']);
  assert.deepEqual(localEntries([{ path: 't/metadata/v1.metadata.json', file: plain }]).map((e) => e.path), ['t/metadata/v1.metadata.json']);
  assert.deepEqual(localEntries(null), []);
  assert.deepEqual(localEntries([null, undefined]), []);
});

test('localEntries prefers webkitRelativePath, and cleans the path', () => {
  const file = fileOf('x.parquet', 'x');
  // What <input type="file" webkitdirectory> gives: a read-only relative path.
  Object.defineProperty(file, 'webkitRelativePath', { value: './t/data\\x.parquet' });
  assert.deepEqual(localEntries([file]).map((e) => e.path), ['t/data/x.parquet']);
});

// --- suffix matching --------------------------------------------------------

test('matchBySuffix maps a recorded absolute path onto a dropped file', () => {
  const entries = drop({ 't/metadata/v1.metadata.json': '{}', 't/data/x.parquet': 'x' });
  const index = pathSuffixIndex(entries);
  const hit = matchBySuffix('https://host/a/b/tables/t/data/x.parquet', index);
  assert.equal(hit.entry.path, 't/data/x.parquet');
  assert.equal(hit.segments, 3, 'the longest tail that matches decides');
  // The same file, dropped without its table folder, still matches on two segments.
  const shallow = pathSuffixIndex(drop({ 'data/x.parquet': 'x' }));
  assert.equal(matchBySuffix('s3://bucket/t/data/x.parquet', shallow).entry.path, 'data/x.parquet');
  // s3:// and file:// reduce to their path segments like https does.
  assert.equal(matchBySuffix('file:///Users/me/t/data/x.parquet', index).entry.path, 't/data/x.parquet');
});

test('matchBySuffix needs two segments, so a bare file name cannot match', () => {
  assert.equal(MIN_SUFFIX_SEGMENTS, 2);
  const index = pathSuffixIndex(drop({ 'x.parquet': 'x' }));
  assert.equal(matchBySuffix('https://host/t/data/x.parquet', index), null, 'one segment is not enough to identify a file');
  const deeper = pathSuffixIndex(drop({ 'data/x.parquet': 'x' }));
  assert.ok(matchBySuffix('https://host/t/data/x.parquet', deeper).entry, 'two are');
});

test('matchBySuffix refuses a tie instead of guessing', () => {
  const index = pathSuffixIndex(drop({ 'a/data/x.parquet': 'a', 'b/data/x.parquet': 'b' }));
  const seen = matchBySuffix('https://host/c/data/x.parquet', index);
  assert.equal(seen.entry, undefined);
  assert.equal(seen.ambiguous.length, 2);
  assert.equal(seen.segments, 2);
});

// --- classifying a drop -----------------------------------------------------

const TABLE_METADATA = JSON.stringify({ 'format-version': 3, 'current-schema-id': 0, schemas: [{ 'schema-id': 0, fields: [] }], snapshots: [] });

test('classifyLocalDrop knows a table folder from a lone metadata file', async () => {
  const folder = await classifyLocalDrop(
    drop({
      't/metadata/v2.metadata.json': TABLE_METADATA,
      't/metadata/snap-1.avro': 'Obj\u0001',
      't/data/x.parquet': 'PAR1',
    }),
  );
  assert.equal(folder.kind, 'table-folder');
  assert.equal(folder.tableRoot, 't');
  assert.equal(folder.metadata.path, 't/metadata/v2.metadata.json');

  const lone = await classifyLocalDrop(drop({ 'v2.metadata.json': TABLE_METADATA }));
  assert.equal(lone.kind, 'metadata-file');
  assert.equal(lone.chose, 'only');
});

test('classifyLocalDrop reads a .json that IS table metadata, whatever it is called', async () => {
  const seen = await classifyLocalDrop(drop({ 'table.json': TABLE_METADATA }));
  assert.equal(seen.kind, 'metadata-file');
  assert.equal(seen.chose, 'contents');
  assert.ok(looksLikeTableMetadata(seen.doc));
});

test('classifyLocalDrop sends a STAC document on, and says what an unknown drop was', async () => {
  const collection = await classifyLocalDrop(drop({ 'collection.json': JSON.stringify({ type: 'Collection', id: 'x', links: [] }) }));
  assert.equal(collection.kind, 'stac');
  assert.equal(collection.stac, 'collection');

  const catalog = await classifyLocalDrop(drop({ 'catalog.json': JSON.stringify({ type: 'Catalog', id: 'x', links: [] }) }));
  assert.equal(catalog.kind, 'stac');
  assert.equal(catalog.stac, 'catalog');

  const nothing = await classifyLocalDrop([]);
  assert.equal(nothing.kind, 'unknown');
  assert.match(nothing.reason, /Nothing was dropped/);

  const wrong = await classifyLocalDrop(drop({ 'notes.txt': 'hello', 'x.parquet': 'PAR1' }));
  assert.equal(wrong.kind, 'unknown');
  assert.match(wrong.reason, /No Iceberg table metadata/);
  assert.match(wrong.reason, /notes\.txt/, 'the reason names what was dropped');

  const broken = await classifyLocalDrop(drop({ 'collection.json': '{ not json' }));
  assert.equal(broken.kind, 'unknown');
  assert.match(broken.reason, /not valid JSON/);
});

test('classifyLocalDrop keeps the text of a document it recognised by contents', async () => {
  // A 64-bit snapshot id does not survive `JSON.parse` (pitfall 14), so the
  // reader needs the document's own bytes. The by-NAME path always read them;
  // a document recognised by its CONTENTS used to hand back only the parsed
  // object, and `localIcebergSource` then had nothing to parse losslessly.
  const seen = await classifyLocalDrop(drop({ 'table.json': TABLE_METADATA }));
  assert.equal(typeof seen.text, 'string', 'the text travels with the doc');
  assert.deepEqual(JSON.parse(seen.text), seen.doc);
});

test('classifyLocalDrop recognises an Iceberg REST config and says why it cannot be opened', async () => {
  // The sibling classifier returns a STRING, so testing `seen?.kind` made
  // every branch that consults it unreachable: this document used to be
  // reported as "neither table metadata nor a STAC document".
  const seen = await classifyLocalDrop(drop({ 'config.json': JSON.stringify({ defaults: {}, overrides: {} }) }));
  assert.equal(seen.kind, 'unknown');
  assert.match(seen.reason, /REST catalog/);
  assert.match(seen.reason, /no endpoint/, 'and says what is missing, not just that it failed');
});

test('localIcebergSource does not demand the metadata documents this one superseded', async () => {
  // `metadata-log` names SUPERSEDED metadata files. Only a commit writes
  // them and no read ever opens one, so requiring them in the drop refused a
  // table whose every manifest and data file was present.
  const metadata = {
    'format-version': 3,
    location: 'file:///t',
    schemas: [],
    snapshots: [],
    'metadata-log': [
      { 'timestamp-ms': 1, 'metadata-file': 'file:///t/metadata/v1.metadata.json' },
      { 'timestamp-ms': 2, 'metadata-file': 'file:///t/metadata/v2.metadata.json' },
    ],
  };
  const source = await localIcebergSource(drop({ 'metadata/v3.metadata.json': JSON.stringify(metadata) }));
  assert.ok(source, 'the drop is readable without its own history');
});

test('chooseMetadataFile prefers version-hint.text, then vN, then the last name', async () => {
  const uuid = '546a1a0c-d521-4a26-8483-87d02feb6feb';
  const duckdb = drop({
    [`t/metadata/${uuid}.metadata.json`]: TABLE_METADATA,
    't/metadata/01a23dcb-5bde-7994-8a98-7004fdd4f669.metadata.json': TABLE_METADATA,
    't/metadata/version-hint.text': `${uuid}\n`,
    't/metadata/snap-1.avro': 'Obj\u0001',
  });
  const byHint = await classifyLocalDrop(duckdb);
  assert.equal(byHint.chose, 'version-hint');
  assert.equal(byHint.metadata.path, `t/metadata/${uuid}.metadata.json`);

  // A Hadoop-style hint is the bare number N for vN.metadata.json.
  const hadoop = drop({ 't/metadata/v9.metadata.json': TABLE_METADATA, 't/metadata/v10.metadata.json': TABLE_METADATA, 't/metadata/version-hint.text': '9' });
  const { metadata: nine, chose: hintRule } = await chooseMetadataFile(hadoop.filter((e) => e.path.endsWith('.metadata.json')), hadoop.at(-1));
  assert.equal(hintRule, 'version-hint');
  assert.equal(nine.path, 't/metadata/v9.metadata.json');

  // No hint: v10 beats v9, numerically and not lexically.
  const { metadata: ten, chose: versionRule } = await chooseMetadataFile(hadoop.filter((e) => e.path.endsWith('.metadata.json')), undefined);
  assert.equal(versionRule, 'highest-version');
  assert.equal(ten.path, 't/metadata/v10.metadata.json');

  // Neither: the lexically last, which is at least stable.
  const unversioned = drop({ 't/metadata/a.metadata.json': TABLE_METADATA, 't/metadata/b.metadata.json': TABLE_METADATA });
  const { chose: lexical, metadata: last } = await chooseMetadataFile(unversioned, undefined);
  assert.equal(lexical, 'lexical');
  assert.equal(last.path, 't/metadata/b.metadata.json');
});

test('classifyLocalDrop lets the sibling classifier decide, where a shape test alone would not', async () => {
  // A STAC 1.0 collection with no `type` member and no `links`: the regex
  // fallback in this module recognises NEITHER, and `classifyIcebergDocument`
  // recognises it by `stac_version` + `extent`. It used to be tested as
  // `seen?.kind`, which is `undefined` for the STRING that function returns,
  // so every branch consulting it was dead and this document was reported as
  // "neither table metadata nor a STAC document".
  const old = await classifyLocalDrop(
    drop({ 'c.json': JSON.stringify({ stac_version: '1.0.0', id: 'x', extent: { spatial: { bbox: [[-1, -1, 1, 1]] } } }) }),
  );
  assert.equal(old.kind, 'stac');
  assert.equal(old.stac, 'collection');
});

test('classifyLocalDrop recognises an Iceberg REST config and says why it cannot be opened', async () => {
  const seen = await classifyLocalDrop(drop({ 'config.json': JSON.stringify({ defaults: {}, overrides: {} }) }));
  assert.equal(seen.kind, 'unknown');
  assert.match(seen.reason, /REST catalog/);
  assert.match(seen.reason, /no endpoint/, 'and says what is missing, not just that it failed');
});

// --- opening a dropped table ------------------------------------------------

test('localIcebergSource refuses a drop that is not a table', async () => {
  await assert.rejects(() => localIcebergSource(drop({ 'notes.txt': 'hello' })), (err) => err.code === 'ICEBERG_NOT_A_TABLE');
  await assert.rejects(
    () => localIcebergSource(drop({ 'collection.json': JSON.stringify({ type: 'Collection', id: 'x' }) })),
    (err) => err.code === 'ICEBERG_NOT_A_TABLE' && /STAC collection/.test(err.message),
  );
  await assert.rejects(
    () => localIcebergSource(drop({ 'x.metadata.json': JSON.stringify({ id: 'not a table' }) })),
    (err) => err.code === 'ICEBERG_NOT_A_TABLE' && /no format-version/.test(err.message),
  );
});

test('localIcebergSource refuses a drop over maxBytes', async () => {
  await assert.rejects(
    () => localIcebergSource(drop({ 'v1.metadata.json': TABLE_METADATA }), { maxBytes: 4 }),
    (err) => err.code === 'UPLOAD_TOO_LARGE' && err.context.max === 4,
  );
  assert.equal(MAX_LOCAL_BYTES, 2 * 1024 * 1024 * 1024);
});

test('localIcebergSource falls back to the network for a path that was not dropped', async () => {
  const metadata = {
    'format-version': 3,
    location: 'https://host/tables/t',
    schemas: [{ 'schema-id': 0, fields: [] }],
    snapshots: [{ 'snapshot-id': 1, 'manifest-list': 'https://host/tables/t/metadata/snap-1.avro' }],
  };
  const asked = [];
  const fetchResolver = {
    reader(url) {
      asked.push(url);
      return Promise.resolve({ byteLength: 3, slice: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer) });
    },
  };
  const source = await localIcebergSource(drop({ 'v1.metadata.json': JSON.stringify(metadata) }), { fetchResolver });
  assert.equal(source.tableUrl, 'https://host/tables/t', 'an http(s) location is the table address');
  const reader = await source.resolver.reader('https://host/tables/t/metadata/snap-1.avro');
  assert.equal(reader.byteLength, 3);
  assert.deepEqual(asked, ['https://host/tables/t/metadata/snap-1.avro']);
  assert.equal(source.local.remote, 1);
  assert.equal(source.local.mapped, 0);
});

test('localIcebergSource refuses an ambiguous local match at read time', async () => {
  const metadata = {
    'format-version': 3,
    location: 'file:///tmp/c',
    schemas: [],
    snapshots: [],
  };
  const source = await localIcebergSource(
    drop({ 'c/metadata/v1.metadata.json': JSON.stringify(metadata), 'a/data/x.parquet': 'a', 'b/data/x.parquet': 'b', 'c/metadata/snap-1.avro': 'Obj\u0001' }),
  );
  await assert.rejects(
    () => source.resolver.reader('file:///tmp/c/data/x.parquet'),
    (err) => err.code === 'ICEBERG_LOCAL_PATHS' && /Two or more dropped files/.test(err.message),
  );
  assert.equal(source.local.ambiguous.length, 2);
});

test('localIcebergSource carries the metadata TEXT of a file recognised by its contents', async () => {
  // A 64-bit snapshot id is a bare JSON number and `JSON.parse` rounds it
  // (AGENTS.md pitfall 14). A file NAMED `*.metadata.json` had its text read
  // for exactly that reason; one recognised by its contents instead skipped
  // it, so a dropped `table.json` time-travelled to an id that does not exist.
  const text = '{"format-version":3,"location":"https://host/tables/t","current-snapshot-id":7026158470797148354,'
    + '"schemas":[{"schema-id":0,"fields":[]}],"snapshots":[]}';
  const source = await localIcebergSource(drop({ 'table.json': text }));
  assert.equal(source.metadataText, text, 'the bytes, for icebird’s BigInt-preserving parser');
  assert.notEqual(
    String(JSON.parse(text)['current-snapshot-id']),
    '7026158470797148354',
    'and this is why: JSON.parse loses the last digits',
  );
});

test('localIcebergSource says a recorded path matched TWO dropped files, not none', async () => {
  // The suffix index found the file twice over. Reporting that as "was not in
  // what was dropped" sent a reader to drop MORE files, which is the opposite
  // of the fix; the resolver's own branch already worded it correctly.
  const metadata = {
    'format-version': 3,
    location: 'file:///tmp/c',
    schemas: [],
    snapshots: [{ 'snapshot-id': 1, 'manifest-list': 'file:///tmp/c/metadata/snap-1.avro' }],
  };
  await assert.rejects(
    () => localIcebergSource(
      drop({
        'c/metadata/v1.metadata.json': JSON.stringify(metadata),
        'a/metadata/snap-1.avro': 'Obj\u0001',
        'b/metadata/snap-1.avro': 'Obj\u0001',
      }),
    ),
    (err) => err.code === 'ICEBERG_LOCAL_PATHS'
      && /Two or more dropped files/.test(err.message)
      && !/not in what was dropped/.test(err.message),
  );
});

test('rangeFetchResolver answers a zero-length read without asking the network', async () => {
  // `(end ?? size) - 1` does not catch `end: 0`: `bytes=0--1` is malformed and
  // a store answers 416, which surfaced as ICEBERG_READ_FAILED.
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init?.headers?.Range ?? null);
    return { ok: true, headers: new Headers({ 'content-range': 'bytes 0-0/8' }), arrayBuffer: async () => new ArrayBuffer(1) };
  };
  const resolver = rangeFetchResolver({ fetch: fetchImpl });
  const reader = await resolver.reader('https://host/t/metadata/snap.avro', 8);
  const empty = await reader.slice(0, 0);
  assert.equal(empty.byteLength, 0);
  assert.deepEqual(calls, [], 'nothing was fetched for a read of nothing');
});

test('localIcebergSource names an unfetchable path that was not dropped', async () => {
  const metadata = {
    'format-version': 3,
    location: 's3://bucket/t',
    schemas: [],
    snapshots: [{ 'snapshot-id': 1, 'manifest-list': 's3://bucket/t/metadata/snap-1.avro' }],
  };
  await assert.rejects(
    () => localIcebergSource(drop({ 'v1.metadata.json': JSON.stringify(metadata) })),
    (err) => err.code === 'ICEBERG_LOCAL_PATHS' && /s3:\/\//.test(err.message) && err.context.scheme === 's3',
  );
});

// --- the real testbed tables ------------------------------------------------

test('a dropped table folder maps every recorded path onto a dropped file (ch-aerodromes, https locations)', { skip: !testbed }, async () => {
  const entries = await dropTable('ch-aerodromes');
  const seen = await classifyLocalDrop(entries);
  assert.equal(seen.kind, 'table-folder');
  assert.equal(seen.tableRoot, 'ch-aerodromes');
  assert.equal(seen.chose, 'only', 'this table has one metadata.json; the hint is not needed');

  const source = await localIcebergSource(entries, {
    fetchResolver: {
      reader(url) {
        throw new Error(`nothing should be fetched, but ${url} was`);
      },
    },
  });
  assert.equal(source.tableUrl, 'https://data.source.coop/portolan-mirrors/iceberg-testbed/standalone/ch-aerodromes/table');
  assert.equal(source.metadata['format-version'], 3);
  assert.ok(source.local.bytes > 0);

  // Every path the table records -- and the data file inside its manifest --
  // comes from the drop, with no network at all.
  const recorded = [
    ...source.metadata.snapshots.map((s) => s['manifest-list']),
    `${source.tableUrl}/data/${entries.find((e) => e.path.includes('/data/')).path.split('/').pop()}`,
  ];
  for (const url of recorded) {
    const reader = await source.resolver.reader(url);
    assert.ok(reader.byteLength > 0, `${url} served locally`);
    const head = new Uint8Array(await reader.slice(0, 4));
    assert.equal(head.length, 4, 'a ranged slice of a File');
  }
  assert.equal(source.local.mapped, recorded.length);
  assert.equal(source.local.remote, 0);
});

test('a dropped file:// table reads only from the drop, and says so when a file is missing (probe)', { skip: !testbed }, async () => {
  const whole = await dropTable('probe');
  const source = await localIcebergSource(whole);
  assert.match(source.tableUrl, /^local:/, 'a file:// location is no address: the tableUrl is a label');
  const list = source.metadata.snapshots[0]['manifest-list'];
  assert.match(list, /^file:\/\//);
  assert.ok((await source.resolver.reader(list)).byteLength > 0, 'served from the drop');

  // Without the manifest list, the table cannot be read at all -- and that is
  // said up front, from the metadata document, not eight requests later.
  const withoutManifests = await dropTable('probe', { exclude: ['snap-'] });
  await assert.rejects(
    () => localIcebergSource(withoutManifests),
    (err) => err.code === 'ICEBERG_LOCAL_PATHS' && /file:\/\//.test(err.message) && err.context.missing.length === 1,
  );

  // Without the data file, the table OPENS (the metadata and manifests are
  // there); the failure arrives when that file is read, naming it.
  const withoutData = await dropTable('probe', { exclude: ['/data/'] });
  const partial = await localIcebergSource(withoutData);
  await assert.rejects(
    () => partial.resolver.reader(`${source.metadata.location}/data/missing.parquet`),
    (err) => err.code === 'ICEBERG_LOCAL_PATHS' && /cannot fetch/.test(err.message),
  );
});

test('icebird reads a dropped table through the resolver, with no network (ch-aerodromes)', { skip: !testbed }, async () => {
  const [{ icebergMetadata, icebergManifests }, { readDataFile }, { splitManifestEntries }, { patchedResolver, locationPrefix }] = await Promise.all([
    import('icebird'),
    import('icebird/src/read.js'),
    import('icebird/src/manifest.js'),
    import('../src/icebird-patches/index.js'),
  ]);

  const entries = await dropTable('ch-aerodromes');
  const source = await localIcebergSource(entries, {
    fetchResolver: {
      reader(url) {
        throw new Error(`nothing should be fetched, but ${url} was`);
      },
    },
  });
  const metadataFile = entries.find((e) => /\.metadata\.json$/.test(e.path)).path.split('/').pop();
  const { resolver, rebase } = patchedResolver(source.resolver, source.tableUrl);
  const metadata = await icebergMetadata({ tableUrl: source.tableUrl, metadataFileName: metadataFile, resolver });
  rebase.from = locationPrefix(metadata);
  const manifests = await icebergManifests({ metadata, resolver });
  const { dataEntries } = splitManifestEntries(manifests);
  assert.ok(dataEntries.length >= 1, 'the manifests came out of the dropped avro files');

  const schema = metadata.schemas.find((s) => s['schema-id'] === metadata['current-schema-id']);
  const geometry = schema.fields.find((f) => String(f.type).startsWith('geometry') || String(f.type).startsWith('geography'));
  assert.ok(geometry, 'the testbed tables have a native geometry column');
  let first;
  for await (const batch of readDataFile({
    dataEntry: dataEntries[0],
    fileRowStart: 0,
    fileRowEnd: 1,
    schema,
    metadata,
    resolver,
    rowLineage: metadata['format-version'] >= 3,
    wantedColumns: [geometry.name],
  })) {
    first = batch[0];
    break;
  }
  assert.ok(first?.[geometry.name]?.type, `a GeoJSON geometry out of a dropped Parquet file: ${JSON.stringify(first?.[geometry.name]).slice(0, 80)}`);
  assert.equal(source.local.remote, 0, 'the whole read was local');
});
