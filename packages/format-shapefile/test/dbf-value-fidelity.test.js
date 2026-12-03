// What a value that does not fit dBase's types actually becomes.
//
// The package README's headline promise for this file is "Shapefile's real
// limits, surfaced as warnings -- not silent mangling". Three kinds of
// value broke that promise silently, and this file pins each one. GDAL is
// the arbiter where it is installed: `runTool` so that a validator failure
// says what GDAL said.
//
// 1. A `C` field was truncated by JS STRING length and then its bytes cut
//    to the field's byte width, which severs a multi-byte UTF-8 sequence.
//    Measured before the fix, 40 x U+6F22 into an 80-byte field: the field
//    ended ... 0xE6 0xBC, and `ogrinfo` read the value back as
//    "漢...漢�". No warning was raised, for truncation or for the
//    mangling.
// 2. A BigInt was routed through `Number`, so 9007199254740993n was
//    written as 9007199254740992 -- a different number, no warning. That
//    is AGENTS.md pitfall 5's hazard (hyparquet decodes INT64 as BigInt)
//    arriving in the output file.
// 3. A non-finite or exponent-form number was written as the TEXT "NaN" /
//    "1e+21" into a numeric field, no warning. GDAL reads an all-'*' or
//    all-blank numeric field back as null (verified), so the overflow
//    marker this package already uses is the representable answer.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbfFields, dbfRecord } from '../src/dbf.js';
import { createShapefileFormat } from '../src/shapefile-writer.js';
import { runTool, hasTool } from './helpers/run-tool.js';

const HAS_OGR = hasTool('ogrinfo') && hasTool('ogr2ogr');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** The bytes of field `i` of a one-record .dbf, without its padding. */
function fieldBytes(fields, values, warnings = []) {
  const rec = dbfRecord(fields, values, warnings);
  const out = [];
  let at = 1;
  for (const f of fields) {
    out.push(rec.subarray(at, at + f.length));
    at += f.length;
  }
  return out;
}

const STRING_FIELDS = dbfFields([{ name: 'name', schemaType: 'string' }]).fields;

test('a C field is always valid UTF-8, however the truncation falls', () => {
  // 1-, 2-, 3- and 4-byte characters, at every length around the 80-byte
  // field width, so a cut lands inside a sequence in many of them.
  for (const ch of ['a', 'é', '漢', '\u{1f600}']) {
    for (let n = 1; n <= 120; n++) {
      const [bytes] = fieldBytes(STRING_FIELDS, [ch.repeat(n)]);
      assert.equal(bytes.length, 80);
      assert.doesNotThrow(() => dec.decode(bytes), `${JSON.stringify(ch)} x ${n} produced invalid UTF-8`);
      // And nothing was replaced: every character that survived is the
      // original one, never U+FFFD.
      assert.ok(!dec.decode(bytes).includes('�'), `${JSON.stringify(ch)} x ${n} produced a replacement character`);
    }
  }
});

test('a C field that did not fit says so, instead of truncating in silence', () => {
  const warnings = [];
  fieldBytes(STRING_FIELDS, ['漢'.repeat(40)], warnings);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'shapefile-value-truncated');
  assert.equal(warnings[0].context.field, 'NAME');
  // 80 bytes holds 26 three-byte characters, not 40.
  assert.equal(warnings[0].context.kept, 26);

  // A value that fits raises nothing.
  const quiet = [];
  fieldBytes(STRING_FIELDS, ['Liechtenstein'], quiet);
  assert.deepEqual(quiet, []);

  // Exactly 80 bytes fits exactly, and is not reported.
  const exact = [];
  const [bytes] = fieldBytes(STRING_FIELDS, ['x'.repeat(80)], exact);
  assert.deepEqual(exact, []);
  assert.equal(dec.decode(bytes), 'x'.repeat(80));
});

test('a C field never ends on half of a surrogate pair', () => {
  // 20 emoji is 80 bytes exactly; 21 must drop one whole emoji, not three
  // bytes of the last one.
  const [full] = fieldBytes(STRING_FIELDS, ['\u{1f600}'.repeat(20)]);
  assert.equal(dec.decode(full), '\u{1f600}'.repeat(20));
  const [over] = fieldBytes(STRING_FIELDS, ['\u{1f600}'.repeat(21)]);
  assert.equal(dec.decode(over), '\u{1f600}'.repeat(20));
});

test('a very long value costs no more than the field it goes into', () => {
  // A 4 MB string must not be encoded whole to take 80 bytes of it.
  const huge = 'x'.repeat(4 * 1024 * 1024);
  const started = performance.now();
  const [bytes] = fieldBytes(STRING_FIELDS, [huge]);
  assert.equal(dec.decode(bytes), 'x'.repeat(80));
  assert.ok(performance.now() - started < 50, 'encoding the whole value would dominate here');
});

test('a BigInt past 2^53 is written exactly, not rounded through a double', () => {
  const fields = dbfFields([{ name: 'id', schemaType: 'int64' }]).fields;
  const warnings = [];
  const [bytes] = fieldBytes(fields, [9007199254740993n], warnings);
  assert.equal(new TextDecoder().decode(bytes).trim(), '9007199254740993');
  assert.deepEqual(warnings, []);

  // And one that genuinely cannot fit 18 characters is still the overflow
  // marker, with the warning it always had.
  const over = [];
  const [wide] = fieldBytes(fields, [10n ** 30n], over);
  assert.equal(new TextDecoder().decode(wide), '*'.repeat(18));
  assert.equal(over[0].code, 'shapefile-numeric-overflow');
});

test('a non-finite or exponent-form number becomes the overflow marker, with a warning', () => {
  const fields = dbfFields([{ name: 'v', schemaType: 'float64' }]).fields;
  for (const value of [NaN, Infinity, -Infinity, 1e21, -1e21]) {
    const warnings = [];
    const [bytes] = fieldBytes(fields, [value], warnings);
    const text = new TextDecoder().decode(bytes);
    assert.equal(text, '*'.repeat(32), `${value} wrote ${JSON.stringify(text)}`);
    assert.equal(warnings.length, 1, `${value} raised ${warnings.length} warnings`);
    assert.equal(warnings[0].code, 'shapefile-numeric-overflow');
  }
  // An ordinary value is untouched.
  const quiet = [];
  const [ok] = fieldBytes(fields, [1.5], quiet);
  assert.equal(new TextDecoder().decode(ok).trim(), '1.5000000000');
  assert.deepEqual(quiet, []);
});

test('null and undefined stay blank, which GDAL reads as null', () => {
  const fields = dbfFields([{ name: 'v', schemaType: 'float64' }, { name: 's', schemaType: 'string' }]).fields;
  const warnings = [];
  const [num, str] = fieldBytes(fields, [null, undefined], warnings);
  assert.equal(new TextDecoder().decode(num), ' '.repeat(32));
  assert.equal(new TextDecoder().decode(str), ' '.repeat(80));
  assert.deepEqual(warnings, []);
});

test('GDAL reads every one of those values back as the fix intends', { skip: !HAS_OGR }, async () => {
  const wkbPoint = (x, y) => {
    const buf = new Uint8Array(21);
    const v = new DataView(buf.buffer);
    buf[0] = 1;
    v.setUint32(1, 1, true);
    v.setFloat64(5, x, true);
    v.setFloat64(13, y, true);
    return buf;
  };

  const schema = [
    { name: 'name', type: 'string' },
    { name: 'id', type: 'int64' },
    { name: 'score', type: 'float64' },
    { name: 'geometry', type: 'geometry' },
  ];
  const chunks = [];
  const format = createShapefileFormat({ backend: 'node' });
  const writer = await format.open({
    writer: { write: (b) => void chunks.push(b), close: async () => {} },
    schema,
    geometryColumn: 'geometry',
    crs: 'EPSG:4326',
    options: {},
    attribution: [],
  });
  await writer.writeBatch({
    rows: 3,
    columns: {
      // 26 three-byte characters fit; the 27th does not.
      name: ['漢'.repeat(40), 'Zürich', 'plain'],
      id: [9007199254740993n, 42n, null],
      score: [NaN, 1.5, null],
    },
    geometry: [wkbPoint(1, 1), wkbPoint(2, 2), wkbPoint(3, 3)],
  });
  const result = await writer.close();

  const total = chunks.reduce((n, c) => n + c.length, 0);
  const zip = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    zip.set(c, at);
    at += c.length;
  }
  const dir = mkdtempSync(join(tmpdir(), 'cng-shp-fidelity-'));
  const path = join(dir, 'features.shp.zip');
  writeFileSync(path, Buffer.from(zip));

  const csv = runTool('ogr2ogr', ['-f', 'CSV', '/vsistdout/', path]);
  const lines = csv.trim().split('\n');
  assert.match(lines[0], /^NAME,ID,SCORE/);
  // No replacement character anywhere in what GDAL read back.
  assert.ok(!csv.includes('�'), `GDAL read a replacement character: ${JSON.stringify(csv)}`);
  // The truncated name is 26 whole characters.
  assert.ok(lines[1].startsWith(`${'漢'.repeat(26)},`), `row 1 was ${JSON.stringify(lines[1])}`);
  // The exact BigInt survived the round trip through the file.
  assert.match(lines[1], /,9007199254740993,/);
  // NaN came back as an empty (null) field, not the text "NaN".
  assert.ok(lines[1].endsWith(','), `row 1 should end on an empty SCORE: ${JSON.stringify(lines[1])}`);
  // The `F` field declares 10 decimals, so GDAL reads the padding back too.
  assert.equal(lines[2], 'Zürich,42,1.5000000000');

  // And the writer said what it had to change.
  const codes = result.warnings.map((w) => w.code);
  assert.ok(codes.includes('shapefile-value-truncated'), JSON.stringify(codes));
  assert.ok(codes.includes('shapefile-numeric-overflow'), JSON.stringify(codes));
});
