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

test('make-parquet-index.mjs refuses a column that does not exist in the footer', async () => {
  await withTmpDir((dir) => {
    const parquetPath = join(dir, 'fixture.parquet');
    writeFileSync(parquetPath, buildFixtureBytes());
    assert.throws(() => execFileSync('node', [CLI, parquetPath, '--columns', 'id,ghost'], { stdio: 'pipe' }));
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
