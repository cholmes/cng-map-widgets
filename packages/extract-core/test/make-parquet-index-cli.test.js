// tools/make-parquet-index.mjs, run as a real child process (no network):
// generate an index for a small local fixture parquet file, read it back
// through parquet-index.js, and --check it. Design doc §16 step 3's test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hyparquet from 'hyparquet';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { parseParquetIndex, metadataFromIndex } from '../src/parquet-index.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = join(REPO_ROOT, 'tools', 'make-parquet-index.mjs');

// Task 12: computed_statistics / a data-derived geometry bbox -- a
// `population` column (INT64, so hyparquet decodes it as BigInt -- the
// exact hazard pitfall 5 warns about, exercised here on the GENERATOR side
// rather than only the reader's) and a `bbox` struct column with no
// native GeospatialStatistics at all (a plain numeric struct, not a
// declared geometry type), which is exactly the case `--computed-bbox`
// exists for: there is nothing in the footer to fall back to.
function buildComputedStatsFixtureBytes() {
  const rows = [];
  for (let g = 0; g < 3; g++) {
    for (let r = 0; r < 4; r++) {
      rows.push({
        id: `g${g}-r${r}`,
        population: BigInt(g * 100_000 + r * 1_000), // parquet INT64 -- hyparquet-writer wants a BigInt for an explicit type: 'INT64' column
        bbox: { xmin: g, ymin: r, xmax: g + 1, ymax: r + 1 },
      });
    }
  }
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'id', data: rows.map((r) => r.id), type: 'STRING', nullable: true },
      { name: 'population', data: rows.map((r) => r.population), type: 'INT64', nullable: true },
      { name: 'bbox', data: rows.map((r) => r.bbox) },
    ],
    rowGroupSize: 4,
    createdBy: 'cng-pqidx CLI computed-stats fixture',
  });
  return new Uint8Array(buffer);
}

function buildFixtureBytes() {
  const rows = [];
  for (let g = 0; g < 3; g++) {
    for (let r = 0; r < 4; r++) rows.push({ id: `g${g}-r${r}`, n: g * 10 + r, cat: g % 2 === 0 ? 'a' : 'b' });
  }
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'id', data: rows.map((r) => r.id), type: 'STRING', nullable: true },
      { name: 'n', data: rows.map((r) => r.n), type: 'INT32', nullable: true },
      { name: 'cat', data: rows.map((r) => r.cat), type: 'STRING', nullable: true, encoding: 'RLE_DICTIONARY' },
    ],
    rowGroupSize: 4,
    createdBy: 'cng-pqidx CLI test fixture',
  });
  return new Uint8Array(buffer);
}

async function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cng-pqidx-cli-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('make-parquet-index.mjs generates an index that matches the real footer, and --check accepts it', async () => {
  await withTmpDir(async (dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildFixtureBytes());

    const genOut = execFileSync('node', [CLI, parquetPath, '--columns', 'id,n,cat', '--stats', 'n', '--out', outPath], { encoding: 'utf8' });
    assert.match(genOut, /fixture\.parquet -> /);

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(doc.spec, 'cng-pqidx/1.0');
    assert.deepEqual(doc.coverage.columns, ['id', 'n', 'cat']);
    assert.equal(doc.coverage.complete, true);
    assert.deepEqual(doc.coverage.statistics, ['n']);
    assert.equal(doc.row_groups.num_rows.length, 3); // 12 rows / rowGroupSize 4
    assert.equal(doc.num_rows, 12);

    // --check must accept its own output.
    const checkOut = execFileSync('node', [CLI, parquetPath, '--check', outPath], { encoding: 'utf8' });
    assert.match(checkOut, /checks out against/);

    // And the index it wrote must plan identical ranges to the real footer,
    // read independently here (not just trusting the CLI's own round-trip check).
    const file = {
      byteLength: parquetPathByteLength(parquetPath),
      slice: async (start, end) => sliceFile(parquetPath, start, end),
    };
    const realMetadata = await hyparquet.parquetMetadataAsync(file, { initialFetchSize: 65_536, geoparquet: false });
    const rebuilt = metadataFromIndex(parseParquetIndex(doc));
    for (let g = 0; g < realMetadata.row_groups.length; g++) {
      const real = new Map(realMetadata.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
      const got = new Map(rebuilt.row_groups[g].columns.map((c) => [c.meta_data.path_in_schema.join('.'), c.meta_data]));
      for (const [path, r] of real) {
        const g2 = got.get(path);
        assert.ok(g2, `row group ${g}, leaf "${path}" present`);
        const realStart = r.dictionary_page_offset ?? r.data_page_offset;
        const gotStart = g2.dictionary_page_offset ?? g2.data_page_offset;
        assert.equal(gotStart, realStart, `row group ${g}, leaf "${path}": start`);
        assert.equal(gotStart + g2.total_compressed_size, realStart + r.total_compressed_size, `row group ${g}, leaf "${path}": end`);
      }
    }
  });
});

test('make-parquet-index.mjs --check fails (exit 1) when the index disagrees with the real file', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--out', outPath]);

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.file.byte_length += 1; // corrupt the binding
    writeFileSync(outPath, JSON.stringify(doc));

    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' }));
  });
});

// Reviewer finding 6: `--check` (and the generator's own round-trip check)
// only ever compared byte RANGES against the real footer -- never the
// min/max/null_count statistics a column actually carries, nor a
// geometry's per-row-group bbox. A corrupted statistic (hand-edited, or a
// bug in a future generator change) passed `--check` silently.

function buildStatsFixtureBytes() {
  const rows = [];
  for (let g = 0; g < 3; g++) {
    for (let r = 0; r < 4; r++) rows.push({ id: `g${g}-r${r}`, n: g * 10 + r, geom: { type: 'Point', coordinates: [g, r] } });
  }
  const schema = [
    { name: 'schema', num_children: 3 },
    { type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL', name: 'id', converted_type: 'UTF8' },
    { type: 'INT32', repetition_type: 'OPTIONAL', name: 'n' },
    { type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL', name: 'geom', logical_type: { type: 'GEOMETRY' } },
  ];
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'id', data: rows.map((r) => r.id) },
      { name: 'n', data: rows.map((r) => r.n) },
      { name: 'geom', data: rows.map((r) => r.geom) },
    ],
    schema,
    rowGroupSize: 4,
    createdBy: 'cng-pqidx CLI stats-check fixture',
  });
  return new Uint8Array(buffer);
}

test('make-parquet-index.mjs --check catches a hand-corrupted statistic', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,n,geom', '--stats', 'n', '--out', outPath]);

    // Sanity: the honest index passes.
    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.columns.find((c) => c.path === 'n').min[0] += 1000; // corrupt a min_value
    writeFileSync(outPath, JSON.stringify(doc));

    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' }));
  });
});

test('make-parquet-index.mjs --check catches a hand-corrupted geometry.bbox', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,n,geom', '--out', outPath]);

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.ok(doc.geometry, 'the fixture\'s geom column was auto-detected as the geometry');
    doc.geometry.bbox[0] = [-999, -999, 999, 999]; // corrupt row group 0's bbox
    writeFileSync(outPath, JSON.stringify(doc));

    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' }));
  });
});

test('make-parquet-index.mjs refuses a column that does not exist in the footer', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    writeFileSync(parquetPath, buildFixtureBytes());
    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--columns', 'id,ghost'], { stdio: 'pipe' }));
  });
});

// --- Task 12: computed_statistics / --computed-bbox (pqidx 1.1, additive) ---

test('make-parquet-index.mjs --computed-stats writes data-derived min/max, distinct from the footer statistics', async () => {
  await withTmpDir(async (dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());

    // `--stats ''`: no column gets the FOOTER's own re-encoded statistics
    // (population is otherwise numeric-eligible for the generator's
    // default `--stats` set), so the only source of a min/max anywhere in
    // this document is `--computed-stats`, reading the real data itself.
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--stats', '', '--computed-stats', 'population', '--out', outPath]);

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    // Groups of 4 rows: g=0 -> population 0,1000,2000,3000; g=1 -> 100000..103000; g=2 -> 200000..203000.
    assert.deepEqual(doc.computed_statistics, { population: { min: [0, 100_000, 200_000], max: [3_000, 103_000, 203_000] } });
    // Distinct from `--stats` (which only ever re-encodes the FOOTER's own
    // statistics): this column carries no `columns[].min`/`.max` at all.
    assert.equal(doc.columns.find((c) => c.path === 'population').min, undefined);

    const index = parseParquetIndex(doc);
    assert.deepEqual(index.computedStatistics, doc.computed_statistics);

    // --check re-reads the real data and must accept its own honest output.
    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });
  });
});

test('make-parquet-index.mjs --check catches a doctored computed_statistics max', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-stats', 'population', '--out', outPath]);

    // Sanity: the honest index passes.
    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.computed_statistics.population.max[0] = 999_999; // doctor row group 0's max upward
    writeFileSync(outPath, JSON.stringify(doc));

    assert.throws(
      () => execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' }),
      /computed_statistics/,
      '--check must re-read the real data and catch a max that no longer matches it',
    );
  });
});

test('make-parquet-index.mjs --computed-bbox fills geometry.bbox from the data, marked derived:"data"', async () => {
  await withTmpDir(async (dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());

    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-bbox', 'bbox', '--out', outPath]);

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(doc.geometry.column, 'bbox');
    assert.equal(doc.geometry.derived, 'data');
    // Group g=0: rows r=0..3 -> bbox {xmin:0,ymin:r,xmax:1,ymax:r+1} -> enclosing [0,0,1,4].
    assert.deepEqual(doc.geometry.bbox, [
      [0, 0, 1, 4],
      [1, 0, 2, 4],
      [2, 0, 3, 4],
    ]);

    const index = parseParquetIndex(doc);
    assert.equal(index.geometry.derived, 'data');

    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });
  });
});

test('make-parquet-index.mjs --check catches a doctored data-derived geometry.bbox', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-bbox', 'bbox', '--out', outPath]);

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.geometry.bbox[0] = [-999, -999, 999, 999];
    writeFileSync(outPath, JSON.stringify(doc));

    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' }));
  });
});

test('make-parquet-index.mjs --computed-bbox requires the column to also be named in --columns', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--columns', 'id,population', '--computed-bbox', 'bbox'], { stdio: 'pipe' }));
  });
});

// --- tiny local helpers for an independent (non-CLI) read of the fixture file ---

function parquetPathByteLength(path) {
  return readFileSync(path).byteLength;
}

async function sliceFile(path, start, end) {
  const buf = readFileSync(path);
  return buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + (end ?? buf.byteLength));
}
