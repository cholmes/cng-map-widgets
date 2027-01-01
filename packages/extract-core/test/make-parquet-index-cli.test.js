// tools/make-parquet-index.mjs, run as a real child process (no network):
// generate an index for a small local fixture parquet file, read it back
// through parquet-index.js, and --check it. Design doc §16 step 3's test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

// --- Review findings 1, 3, 6, 8, 9, 10, 11 -------------------------------
//
// The family: the generator turned a publisher MISTAKE into a silently
// published claim, and `--check` re-derived it with identical guards and so
// blessed it. Each test below drives the real CLI the way the mistake is
// actually made.

/** Like the computed-stats fixture, but with a DOUBLE column carrying ±Infinity in group 0. */
function buildInfinityFixtureBytes() {
  const measure = [];
  for (let g = 0; g < 3; g++) {
    for (let r = 0; r < 4; r++) measure.push(g === 0 && r === 1 ? Infinity : g * 10 + r);
  }
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'id', data: measure.map((_, i) => `r${i}`), type: 'STRING', nullable: true },
      { name: 'measure', data: measure, type: 'DOUBLE', nullable: true },
    ],
    rowGroupSize: 4,
    createdBy: 'cng-pqidx CLI infinity fixture',
  });
  return new Uint8Array(buffer);
}

/** Run the CLI expecting a ZERO exit; returns stdout+stderr (warnings go to stderr). @param {string[]} args the whole command line, `node` first. */
function runOk(args) {
  const res = spawnSync(args[0], args.slice(1), { encoding: 'utf8' });
  assert.equal(res.status, 0, `expected a zero exit from: ${args.join(' ')}\n${res.stdout}${res.stderr}`);
  return `${res.stdout}${res.stderr}`;
}

/** Run the CLI expecting a non-zero exit; returns stdout+stderr. @param {string[]} args the whole command line, `node` first. */
function runFails(args) {
  try {
    execFileSync(args[0], args.slice(1), { stdio: 'pipe', encoding: 'utf8' });
  } catch (err) {
    return `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  assert.fail(`expected a non-zero exit from: ${args.join(' ')}`);
}

test('finding 1: --computed-stats on a non-numeric column is refused, not published as all-nulls', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());

    // `id` is a STRING column: every group's min/max comes out null. Before
    // the fix this wrote `{ id: { min: [null,null,null], max: [...] } }`,
    // warned about nothing, and `--check` re-derived the same nulls and passed.
    const out = runFails(['node', CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-stats', 'id', '--out', outPath]);
    assert.match(out, /no finite bounds/);
    assert.match(out, /\bid\b/);
  });
});

test('finding 1: a column with SOME null groups is legitimate and still published', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    // measure is Infinity in group 0 -> that group alone goes null (finding 8).
    writeFileSync(parquetPath, buildInfinityFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,measure', '--stats', '', '--computed-stats', 'measure', '--out', outPath], { stdio: 'pipe' });

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    // Finding 8: a group holding ±Infinity claims NOTHING. Skipping the row
    // instead (the old `finite()` guard) would have published max[0] = 3 --
    // a bound that excludes the +Infinity row, i.e. a pruner dropping a
    // group that really matches.
    assert.deepEqual(doc.computed_statistics.measure.min, [null, 10, 20]);
    assert.deepEqual(doc.computed_statistics.measure.max, [null, 13, 23]);
    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });
  });
});

test('finding 2: an INT64 bound past 2^53 is published WIDENED, and --check agrees', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    // One row group. min = 2^53+3 (Number() rounds UP), max = 2^53+5
    // (rounds... whichever way; both bounds must still enclose the truth).
    const data = [9007199254740995n, 9007199254740997n, 9007199254740996n];
    const buffer = parquetWriteBuffer({
      columnData: [
        { name: 'id', data: ['a', 'b', 'c'], type: 'STRING', nullable: true },
        { name: 'big', data, type: 'INT64', nullable: true },
      ],
      rowGroupSize: 3,
      createdBy: 'cng-pqidx CLI bigint-widening fixture',
    });
    writeFileSync(parquetPath, new Uint8Array(buffer));
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,big', '--stats', '', '--computed-stats', 'big', '--out', outPath], { stdio: 'pipe' });

    const { min, max } = JSON.parse(readFileSync(outPath, 'utf8')).computed_statistics.big;
    // The published bounds must ENCLOSE the true ones, never exclude them:
    // a min rounded up prunes away the group holding the real match.
    assert.ok(BigInt(min[0]) <= 9007199254740995n, `min ${min[0]} must not exceed the true min`);
    assert.ok(BigInt(max[0]) >= 9007199254740997n, `max ${max[0]} must not fall below the true max`);

    // --check re-derives through the SAME widening, so an honest file passes...
    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });
    // ...and a value nudged INWARD still fails.
    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.computed_statistics.big.max[0] = 9007199254740992;
    writeFileSync(outPath, JSON.stringify(doc));
    assert.match(runFails(['node', CLI, parquetPath, '--check', outPath]), /computed_statistics/);
  });
});

test('finding 3: --computed-bbox on a column that is not an {xmin,ymin,xmax,ymax} struct is refused', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());

    // Before the fix: geometry.bbox was [null, null, null], BUT
    // coverage.geometry_statistics was set anyway and the "no geometry bbox
    // available -- full scan" warning was suppressed by the mere presence
    // of the (empty) geometry block.
    const out = runFails(['node', CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-bbox', 'population', '--out', outPath]);
    assert.match(out, /no finite bounds in any row group/);
  });
});

test('finding 3: a document with no usable geometry bbox still warns "full scan"', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    const out = runOk(['node', CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-stats', 'population', '--out', outPath]);
    assert.match(out, /no geometry bbox available/);
  });
});

test('finding 6: a document carrying a §6.9 feature declares cng-pqidx/1.1, and --check accepts it', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-stats', 'population', '--out', outPath], { stdio: 'pipe' });

    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(doc.spec, 'cng-pqidx/1.1');
    // And the reader accepts it (the §6.8 rule-1 regex), computed block and all.
    assert.ok(parseParquetIndex(doc).computedStatistics.population);
    execFileSync('node', [CLI, parquetPath, '--check', outPath], { stdio: 'pipe' });

    // A 1.1 feature declared as 1.0 is refused: the minor is the one signal
    // a 1.0 client has, and a document lying about it breaks §6.8 rule 1.
    doc.spec = 'cng-pqidx/1.0';
    writeFileSync(outPath, JSON.stringify(doc));
    assert.match(runFails(['node', CLI, parquetPath, '--check', outPath]), /6\.9 feature|1\.1/);
  });
});

test('finding 6: a 1.0 document with no §6.9 feature still declares 1.0', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--out', outPath], { stdio: 'pipe' });
    assert.equal(JSON.parse(readFileSync(outPath, 'utf8')).spec, 'cng-pqidx/1.0');
  });
});

test('finding 9: --check-sample bounds the computed_statistics re-read to N row groups', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-stats', 'population', '--out', outPath], { stdio: 'pipe' });

    const out = execFileSync('node', [CLI, parquetPath, '--check', outPath, '--check-sample', '2'], { encoding: 'utf8', stdio: 'pipe' });
    assert.match(out, /checked on 2\/3 row groups/);
    assert.match(out, /spot check, not a proof/);

    // A doctored value in a SAMPLED group is still caught (groups 0 and 2 here).
    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.computed_statistics.population.max[0] = 999_999;
    writeFileSync(outPath, JSON.stringify(doc));
    assert.match(runFails(['node', CLI, parquetPath, '--check', outPath, '--check-sample', '2']), /computed_statistics/);
  });
});

test('finding 10: --computed-bbox refuses to overwrite a footer-native geometry bbox', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    writeFileSync(parquetPath, buildStatsFixtureBytes());
    const out = runFails(['node', CLI, parquetPath, '--columns', 'id,n,geom', '--geometry', 'geom', '--computed-bbox', 'n']);
    assert.match(out, /would overwrite the footer-native geometry bbox/);
  });
});

test('finding 11: --computed-stats / --computed-bbox / --check-sample with no value fail cleanly, not with a TypeError', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    writeFileSync(parquetPath, buildFixtureBytes());
    for (const flag of ['--computed-stats', '--computed-bbox']) {
      const out = runFails(['node', CLI, parquetPath, flag]);
      assert.match(out, new RegExp(`${flag} requires a value`));
      assert.doesNotMatch(out, /TypeError/);
    }
    assert.match(runFails(['node', CLI, parquetPath, '--check-sample']), /--check-sample requires a value/);
    assert.match(runFails(['node', CLI, parquetPath, '--check-sample', 'nope']), /positive integer/);
  });
});

test('finding 4: --check refuses a computed_statistics block a 1.1 reader would drop', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    const outPath = join(dir, 'fixture.pqidx.json');
    writeFileSync(parquetPath, buildComputedStatsFixtureBytes());
    execFileSync('node', [CLI, parquetPath, '--columns', 'id,population,bbox', '--computed-stats', 'population', '--out', outPath], { stdio: 'pipe' });

    // The reader DROPS this block rather than refusing the document
    // (finding 4) -- which would otherwise let `--check` pass by finding
    // nothing to check. The generator is where it is a failure.
    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    doc.computed_statistics.population.max = [0];
    writeFileSync(outPath, JSON.stringify(doc));
    assert.match(runFails(['node', CLI, parquetPath, '--check', outPath]), /present but unusable/);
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
