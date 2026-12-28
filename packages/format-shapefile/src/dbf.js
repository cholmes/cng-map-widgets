// @cngeo/format-shapefile -- dBase III (.dbf) attribute-table writer.
// Zero dependencies: this is ~150 lines of fixed-width binary layout, not
// worth a package. Surfaces Shapefile's real limits as warnings (design
// doc's error-taxonomy requirement) instead of mangling data silently:
// field names over 10 bytes are truncated/deduped, numeric values that
// overflow their declared field width are clamped with '*' padding (the
// classic dBase overflow marker GDAL itself recognizes), and a DATE value
// with a non-midnight time-of-day loses that time component (dBase III's
// 'D' type is date-only).

/** @param {string} name @param {Set<string>} used @returns {{ name: string, truncated: boolean }} */
function dbfFieldName(name, used) {
  let base = String(name).slice(0, 10).toUpperCase().replace(/[^A-Z0-9_]/g, '_') || 'FIELD';
  let truncated = base !== String(name).toUpperCase();
  let candidate = base;
  let n = 1;
  while (used.has(candidate)) {
    const suffix = String(n);
    candidate = base.slice(0, 10 - suffix.length) + suffix;
    truncated = true;
    n += 1;
  }
  used.add(candidate);
  return { name: candidate, truncated };
}

/**
 * @param {string} schemaType - this project's declared column type
 *   ('string'|'int*'|'uint*'|'float*'|'boolean'|'timestamp'|...).
 * @returns {{ type: 'C'|'N'|'F'|'L'|'D', length: number, decimals: number }}
 */
function dbfFieldSpec(schemaType) {
  if (schemaType === 'boolean') return { type: 'L', length: 1, decimals: 0 };
  if (schemaType === 'timestamp') return { type: 'D', length: 8, decimals: 0 };
  if (typeof schemaType === 'string' && schemaType.startsWith('float')) return { type: 'F', length: 32, decimals: 10 };
  // length 18, not 20: GDAL's shapefile driver infers OFTInteger64 for an
  // N field with 0 decimals only when its declared width can't exceed
  // int64's ~19-digit range; 20 digits can represent values int64 can't
  // hold, so GDAL defensively reads it back as a Real instead (found
  // empirically -- see test/shapefile-write.test.js).
  if (typeof schemaType === 'string' && (schemaType.startsWith('int') || schemaType.startsWith('uint'))) return { type: 'N', length: 18, decimals: 0 };
  return { type: 'C', length: 80, decimals: 0 }; // string, and the safe fallback for anything unmapped
}

const UTF8 = new TextEncoder();

/** A field's worth of blanks. */
function blanks(length) {
  return new Uint8Array(length).fill(0x20);
}

/** ASCII text (every non-`C` field's formatted form is ASCII), left in a
 *  `length`-byte field. `align` is `'right'` for dBase's numerics. */
function asciiField(text, length, align) {
  const out = blanks(length);
  const n = Math.min(text.length, length);
  const at = align === 'right' ? length - n : 0;
  for (let i = 0; i < n; i++) out[at + i] = text.charCodeAt(i) & 0x7f;
  return out;
}

/**
 * `text` as exactly `length` bytes of UTF-8, space-padded, cut only on a
 * character boundary.
 *
 * dBase field widths are BYTES. Truncating by JS string length and then
 * clamping the encoded bytes to the width severs a multi-byte sequence:
 * 40 x U+6F22 into an 80-byte field used to end `... 0xE6 0xBC`, which
 * GDAL reads back as a U+FFFD replacement character.
 *
 * `length` UTF-16 code units always encode to at least `length` bytes, so
 * only that prefix is ever examined -- a 4 MB value costs the same as an
 * 80-byte one. A prefix must not end on a lone high surrogate, which
 * would itself encode as U+FFFD.
 *
 * @returns {{ bytes: Uint8Array, kept: number, dropped: boolean }} `kept` counts characters
 */
function utf8Field(text, length) {
  let prefix = text.length > length ? text.slice(0, length) : text;
  let dropped = prefix.length < text.length;
  if (dropped) {
    const last = prefix.charCodeAt(prefix.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
  }
  const encoded = UTF8.encode(prefix);
  let used = encoded.length;
  if (used > length) {
    dropped = true;
    // Back off to the start of whichever sequence straddles the cut: a
    // UTF-8 continuation byte is 10xxxxxx.
    used = length;
    while (used > 0 && (encoded[used] & 0xc0) === 0x80) used -= 1;
  }
  const bytes = blanks(length);
  bytes.set(encoded.subarray(0, used));
  return { bytes, kept: [...new TextDecoder().decode(encoded.subarray(0, used))].length, dropped };
}

/** @returns {Uint8Array} exactly `spec.length` bytes */
function formatValue(value, spec, warnings, fieldName) {
  if (value === null || value === undefined) return blanks(spec.length);
  if (spec.type === 'C') {
    const { bytes, kept, dropped } = utf8Field(String(value), spec.length);
    if (dropped) {
      warnings.push({
        code: 'shapefile-value-truncated',
        message: `Field "${fieldName}": this value did not fit the field's ${spec.length} bytes; the first ${kept} characters were kept.`,
        context: { field: fieldName, bytes: spec.length, kept },
      });
    }
    return bytes;
  }
  if (spec.type === 'L') return asciiField(value ? 'T' : 'F', spec.length, 'left');
  if (spec.type === 'D') {
    const d = value instanceof Date ? value : new Date(value);
    if (d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() || d.getUTCMilliseconds()) {
      warnings.push({ code: 'shapefile-date-truncated', message: `Field "${fieldName}": dBase's DATE type has no time component; the time-of-day on this value was dropped.`, context: { field: fieldName } });
    }
    if (Number.isNaN(d.getTime())) {
      warnings.push({ code: 'shapefile-value-truncated', message: `Field "${fieldName}": this value is not a date dBase's 'D' type can hold; stored as blank (null).`, context: { field: fieldName, kept: 0 } });
      return blanks(spec.length);
    }
    const yyyy = d.getUTCFullYear().toString().padStart(4, '0');
    const mm = (d.getUTCMonth() + 1).toString().padStart(2, '0');
    const dd = d.getUTCDate().toString().padStart(2, '0');
    return asciiField(`${yyyy}${mm}${dd}`, spec.length, 'left');
  }
  // N or F. A BigInt is formatted as a BigInt: routing it through `Number`
  // rounds silently past 2^53 (9007199254740993n became ...992), which is
  // AGENTS.md pitfall 5's hazard landing in the output file.
  let text;
  if (typeof value === 'bigint') {
    text = spec.decimals > 0 ? `${value}.${'0'.repeat(spec.decimals)}` : value.toString();
  } else {
    const num = Number(value);
    // A non-finite number has no dBase representation at all, and
    // `toFixed`/`String` give exponent form ("1e+21") above 1e21, which a
    // numeric field cannot hold either -- both used to be written as that
    // literal text, which GDAL reads as garbage. The overflow marker is
    // what this file already uses for "could not store it as declared",
    // and GDAL reads an all-'*' numeric field back as null (verified with
    // GDAL 3.10.3; see test/dbf-value-fidelity.test.js).
    text = !Number.isFinite(num) ? '' : spec.decimals > 0 ? num.toFixed(spec.decimals) : String(Math.trunc(num));
    if (text === '' || /e/i.test(text)) text = '*'.repeat(spec.length + 1);
  }
  if (text.length > spec.length) {
    warnings.push({ code: 'shapefile-numeric-overflow', message: `Field "${fieldName}": value ${value} doesn't fit its ${spec.length}-character dBase field; stored as overflow ("*").`, context: { field: fieldName, value: typeof value === 'bigint' ? value.toString() : value } });
    text = '*'.repeat(spec.length);
  }
  return asciiField(text, spec.length, 'right');
}

/** The byte that ends a .dbf file. */
export const DBF_EOF = 0x1a;

/**
 * Collects warnings the way a streaming writer needs them: folded by code
 * and field, counted, and so bounded by the SCHEMA rather than by the row
 * count.
 *
 * `dbfRecord` raises a warning for every value it could not store as
 * declared, and a column that always needs one -- a `timestamp` carrying a
 * time-of-day, a numeric column wider than its field, a non-ASCII name
 * column -- produces one per row. On a plain array that was measured at
 * 5,000 warnings and 875 KB of JSON for 5,000 rows, growing with the
 * download that the rewrite's whole point is to keep bounded (and
 * `download()` re-emits each one as an event, so it was also 5,000
 * events). The useful information is "this column needed it, N times".
 *
 * Anything with a `push` works where this does, so a caller that really
 * wants every occurrence can still pass an array.
 *
 * @returns {{ push: (w: { code: string, message: string, context?: object }) => void, list: () => { code: string, message: string, context?: object }[] }}
 */
export function createWarningCollector() {
  /** @type {Map<string, { code: string, message: string, context?: object, occurrences: number }>} */
  const seen = new Map();
  return {
    push(warning) {
      // The subject is the field, named `field` by a per-VALUE warning and
      // `original` by the per-COLUMN rename one. Folding on the code alone
      // would collapse two different columns' renames into one and lose a
      // name the user needs.
      const key = `${warning.code}\u0000${warning.context?.field ?? warning.context?.original ?? ''}`;
      const found = seen.get(key);
      if (found) found.occurrences += 1;
      else seen.set(key, { ...warning, occurrences: 1 });
    },
    list() {
      return [...seen.values()].map(({ occurrences, ...warning }) => ({
        ...warning,
        message: occurrences > 1 ? `${warning.message} (${occurrences.toLocaleString('en-US')} values in this download.)` : warning.message,
        context: { ...warning.context, occurrences },
      }));
    },
  };
}

/**
 * The field descriptors for a set of columns, decided from the DECLARED
 * column types alone -- never from the values. That is what lets the
 * streaming writer emit a correct .dbf header without having seen a row:
 * the only header field a row can change is the record count.
 *
 * @param {readonly { name: string, schemaType: string }[]} columns
 * @returns {{ fields: { name: string, type: 'C'|'N'|'F'|'L'|'D', length: number, decimals: number }[], warnings: { code: string, message: string, context?: object }[] }}
 */
export function dbfFields(columns) {
  const warnings = [];
  const used = new Set();
  const fields = columns.map((c) => {
    const { name, truncated } = dbfFieldName(c.name, used);
    if (truncated) warnings.push({ code: 'shapefile-field-name-truncated', message: `Column "${c.name}" was renamed to "${name}" to fit dBase's 10-character field-name limit.`, context: { original: c.name, renamed: name } });
    return { ...dbfFieldSpec(c.schemaType), name };
  });
  return { fields, warnings };
}

/** 1 byte of deletion flag + every field's width. @param {readonly { length: number }[]} fields */
export function dbfRecordLength(fields) {
  return 1 + fields.reduce((sum, f) => sum + f.length, 0);
}

/** @param {readonly { length: number }[]} fields */
export function dbfHeaderLength(fields) {
  return 32 + fields.length * 32 + 1;
}

/**
 * The .dbf header: 32 fixed bytes, one 32-byte descriptor per field, a
 * terminator. `numRecords` is the one value only the end of the run knows.
 *
 * @param {readonly { name: string, type: string, length: number, decimals: number }[]} fields
 * @param {number} numRecords
 * @returns {Uint8Array}
 */
export function dbfHeader(fields, numRecords) {
  const headerLength = dbfHeaderLength(fields);
  const buf = new Uint8Array(headerLength);
  const view = new DataView(buf.buffer);

  buf[0] = 0x03; // dBase III, no memo
  const now = new Date();
  buf[1] = Math.max(0, now.getUTCFullYear() - 1900) & 0xff;
  buf[2] = now.getUTCMonth() + 1;
  buf[3] = now.getUTCDate();
  view.setUint32(4, numRecords, true);
  view.setUint16(8, headerLength, true);
  view.setUint16(10, dbfRecordLength(fields), true);
  buf[29] = 0x08; // "language driver id" byte; paired with a sidecar .cpg "UTF-8" file (GDAL's documented modern convention) rather than a legacy codepage number

  let offset = 32;
  const encoder = new TextEncoder();
  for (const f of fields) {
    buf.set(encoder.encode(f.name).slice(0, 10), offset);
    buf[offset + 11] = f.type.charCodeAt(0);
    buf[offset + 16] = f.length;
    buf[offset + 17] = f.decimals;
    offset += 32;
  }
  buf[offset] = 0x0d; // field descriptor terminator
  return buf;
}

/**
 * One fixed-width .dbf record. Appends to `warnings` for a value that did
 * not survive dBase's types intact (a clamped number, a dropped
 * time-of-day).
 *
 * @param {readonly { name: string, type: string, length: number, decimals: number }[]} fields
 * @param {readonly unknown[]} values - in `fields` order
 * @param {{ code: string, message: string, context?: object }[]} warnings
 * @returns {Uint8Array}
 */
export function dbfRecord(fields, values, warnings) {
  const buf = new Uint8Array(dbfRecordLength(fields));
  buf[0] = 0x20; // not deleted
  let offset = 1;
  for (let i = 0; i < fields.length; i++) {
    // `formatValue` returns exactly `fields[i].length` BYTES -- the width
    // dBase means -- so there is nothing left to clamp here. Encoding a
    // string and clamping it afterwards is what used to cut a multi-byte
    // character in half.
    buf.set(formatValue(values[i], fields[i], warnings, fields[i].name), offset);
    offset += fields[i].length;
  }
  return buf;
}

/**
 * The whole table in one buffer. Kept for callers that already have every
 * row in memory; the format plugin uses the three pieces above instead.
 *
 * @param {{ name: string, schemaType: string }[]} columns
 * @param {unknown[][]} rows - one array of raw values per row, in `columns` order.
 * @returns {{ bytes: Uint8Array, warnings: { code: string, message: string, context?: object }[] }}
 */
export function writeDbf(columns, rows) {
  const { fields, warnings } = dbfFields(columns);
  const recordLength = dbfRecordLength(fields);
  const header = dbfHeader(fields, rows.length);

  const buf = new Uint8Array(header.length + rows.length * recordLength + 1);
  buf.set(header, 0);
  let offset = header.length;
  for (const row of rows) {
    buf.set(dbfRecord(fields, row, warnings), offset);
    offset += recordLength;
  }
  buf[offset] = DBF_EOF;

  return { bytes: buf, warnings };
}
