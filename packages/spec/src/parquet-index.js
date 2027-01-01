// @cngeo/extract-core -- `cng-pqidx/1.0`: a published index of a parquet
// footer (spec-draft/parquet-sidecar.md). This module is the whole format:
// a pure reader (`parseParquetIndex`, `metadataFromIndex`, `indexCovers`)
// and the inverse a generator needs (`indexFromMetadata`), kept together so
// the two cannot drift.
//
// Pure: no I/O, no lazy loading, no dependency on hyparquet at import time.
// Browser-safe: no `node:` imports. `tools/make-parquet-index.mjs` is the
// only thing in this repo that fetches bytes and hands them to
// `indexFromMetadata`; `packages/extract-core/src/parquet-io.js` (a later
// step, not this one) is the only thing that will fetch an index document
// and hand it to `parseParquetIndex`/`metadataFromIndex`.
//
// Design doc: spec-draft/parquet-sidecar.md section 6 (the format, §6
// numbers below mirror its subsections), section 9.1/9.4 (this module's
// contract and what counts as a rejection).

/** The one `spec` value a 1.0 client accepts (design doc §6.1, §6.8 rule 1). */
export const INDEX_SPEC = 'cng-pqidx/1.0';

/**
 * Thrown by `parseParquetIndex` and `indexFromMetadata` for a document (or a
 * request) this module cannot work with. Per design doc §9.4, this is
 * deliberately NOT a new `@cngeo/spec` `CngError` code: an index that
 * cannot be used is not a public error, it is a fallback the (future)
 * client seam catches and turns into the `index-unusable` warning
 * (`reason` here maps 1:1 onto that warning's `reason` field: `'spec'` for
 * a mismatched `spec` value, `'invalid'` for everything else a document
 * gets wrong). A generator-side misuse (a requested column that does not
 * exist, a malformed `options.file`) also uses this class with
 * `reason: 'invalid'`, since both are "this is not a thing this module can
 * turn into a working index/metadata object".
 */
export class ParquetIndexError extends Error {
  /**
   * @param {string} message
   * @param {'spec'|'invalid'} reason
   * @param {Record<string, unknown>} [context]
   */
  constructor(message, reason, context) {
    super(message);
    this.name = 'ParquetIndexError';
    this.reason = reason;
    this.context = context;
  }
}

/** @param {string} msg @param {Record<string, unknown>} [context] */
function invalid(msg, context) {
  return new ParquetIndexError(`Invalid cng-pqidx document: ${msg}`, 'invalid', context);
}

/**
 * Finding 12: every byte offset, length, row/value count this document
 * carries MUST be a JSON number that is a non-negative safe integer --
 * never negative, never fractional, never NaN/Infinity, never past
 * `Number.MAX_SAFE_INTEGER` (which `metadataFromIndex`'s `BigInt(...)`
 * would otherwise accept silently, producing a plan that reads the wrong
 * bytes with no warning at all).
 * @param {unknown} v
 */
function isNonNegativeSafeInteger(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

// ---------------------------------------------------------------------------
// base64 <-> Uint8Array, with no node: import (design doc §6.6.1's `{b64}`
// escape for a raw-bytes statistic with no converted form). `atob`/`btoa`
// are global in every browser and in Node >= 16 -- no import needed either
// side, so this stays true to the module's "no node: imports" rule.
// ---------------------------------------------------------------------------

/** @param {Uint8Array} bytes */
function b64encode(bytes) {
  if (typeof btoa === 'function') {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }
  // eslint-disable-next-line no-undef -- Node fallback, never reached in a browser.
  return Buffer.from(bytes).toString('base64');
}

/** @param {string} str */
function b64decode(str) {
  if (typeof atob === 'function') {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  // eslint-disable-next-line no-undef -- Node fallback, never reached in a browser.
  return new Uint8Array(Buffer.from(str, 'base64'));
}

/** @param {unknown} v */
function isB64Box(v) {
  return typeof v === 'object' && v !== null && typeof (/** @type {any} */ (v).b64) === 'string';
}

/** A statistic value as read from JSON, revived to what hyparquet would hand back: `{b64}` -> `Uint8Array`, everything else verbatim. @param {unknown} v */
function reviveStat(v) {
  if (v === undefined || v === null) return null;
  if (isB64Box(v)) return b64decode(/** @type {any} */ (v).b64);
  return v;
}

/**
 * The inverse of `reviveStat`, for the generator: a raw statistic value ->
 * something JSON can carry. Exported (task 12) so `tools/make-parquet-index.mjs`
 * can apply the exact same BigInt/Uint8Array/Date coercion to a
 * data-computed `computed_statistics` min/max as `indexFromMetadata` does
 * to a footer-derived one, rather than a second, possibly-diverging
 * implementation of pitfall 5's rule.
 * @param {unknown} v
 */
export function jsonableStat(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'bigint') return Number(v); // pitfall 5: coerce bigint, never drop it
  if (v instanceof Uint8Array) return { b64: b64encode(v) };
  if (v instanceof Date) return v.toISOString();
  return v;
}

// ---------------------------------------------------------------------------
// Schema tree walking -- the one piece of logic §6.4's "pruned thrift
// schema, depth-first, num_children" needs on both sides: the parser uses
// it to check a covered column's whole subtree really is present and that
// every one of its leaves has a `columns[]` entry (a "half-covered struct"
// is invalid); the generator uses it to prune a real footer's schema the
// same way `make_search_sidecar.mjs`'s `pruneSchema()` does.
// ---------------------------------------------------------------------------

/**
 * Length, in schema-array slots, of the depth-first subtree rooted at `schema[i]`.
 * @param {any[]} schema @param {number} i @returns {number}
 */
function subtreeLength(schema, i) {
  const el = schema[i];
  if (!el) throw invalid(`schema element ${i} is missing`);
  const n = el.num_children ?? 0;
  let length = 1;
  let idx = i + 1;
  for (let k = 0; k < n; k++) {
    const childLen = subtreeLength(schema, idx);
    length += childLen;
    idx += childLen;
  }
  return length;
}

/**
 * Every leaf (a node with no children) under `schema[i]`'s subtree, as dotted
 * `path_in_schema`-style strings -- `hyparquet`'s own join convention.
 * @param {any[]} schema @param {number} i @param {string[]} prefix @returns {string[]}
 */
function leafPathsOf(schema, i, prefix) {
  const el = schema[i];
  const n = el.num_children ?? 0;
  const path = [...prefix, el.name];
  if (n === 0) return [path.join('.')];
  const leaves = [];
  let idx = i + 1;
  for (let k = 0; k < n; k++) {
    leaves.push(...leafPathsOf(schema, idx, path));
    idx += subtreeLength(schema, idx);
  }
  return leaves;
}

/**
 * The root's direct children, each as `{ name, startIndex, length, leaves }`
 * -- one entry per top-level column, in file order, `leaves` the dotted
 * paths of everything under it (a scalar column's own name, for a struct/
 * list/map every leaf beneath it).
 * @param {any[]} schema @returns {{ name: string, startIndex: number, length: number, leaves: string[] }[]}
 */
function topLevelSubtrees(schema) {
  if (!Array.isArray(schema) || schema.length === 0) throw invalid('schema must be a non-empty array');
  const root = schema[0];
  const n = root.num_children ?? 0;
  const out = [];
  let idx = 1;
  for (let k = 0; k < n; k++) {
    if (!schema[idx]) throw invalid(`schema root declares ${n} children but element ${idx} is missing`);
    const length = subtreeLength(schema, idx);
    const leaves = leafPathsOf(schema, idx, []);
    out.push({ name: schema[idx].name, startIndex: idx, length, leaves });
    idx += length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// parseParquetIndex
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ParquetIndex
 * @property {string} spec
 * @property {string} [generated]
 * @property {string} [generator]
 * @property {{ href: string, byte_length: number, footer_length?: number, last_modified?: string, etag?: string|null }} file
 * @property {number} num_rows
 * @property {{ columns: string[], complete: boolean, file_columns?: string[], statistics: string[], geometry_statistics?: string[] }} coverage
 * @property {any[]} schema
 * @property {{ num_rows: number[] }} row_groups
 * @property {any[]} columns
 * @property {{ column: string, bbox: (number[]|null)[], bbox_split?: (number[][]|null)[], derived?: string }} [geometry]
 * @property {Record<string, { min: (number|null)[], max: (number|null)[] }>} [computedStatistics] pqidx 1.1, additive (design doc §6.9): `computed_statistics` on the wire, validated and BigInt-coerced here, `undefined` when the document carries none -- see `parseComputedStatistics` below.
 */

/**
 * Parse (and validate) a `cng-pqidx/1.0` document. Pure: no network, no
 * lazy loading. Accepts either an already-`JSON.parse`d value or a raw
 * JSON string (so "unparseable JSON" -- design doc §9.4's third rejection
 * -- is this function's problem too, not just the caller's).
 *
 * Rejections (design doc §9.4): a `spec` that is not `cng-pqidx/1.0`
 * (`reason: 'spec'`); anything else wrong with the document --
 * unparseable JSON, a missing/mistyped required field, a parallel array
 * whose length is not `row_groups.num_rows.length`, a half-covered struct
 * (a covered top-level column whose schema subtree has a leaf with no
 * `columns[]` entry) -- all `reason: 'invalid'`.
 *
 * @param {unknown} json
 * @param {{ url?: string }} [_opts] accepted per the design doc §9.1 signature; not read by this pure function (it exists for a future caller to pass the index's own URL through error context without this module needing to know it yet).
 * @returns {ParquetIndex}
 */
export function parseParquetIndex(json, _opts = {}) {
  let doc = json;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch (cause) {
      throw invalid(`not valid JSON (${/** @type {Error} */ (cause).message})`);
    }
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw invalid('document is not a JSON object');
  }
  const d = /** @type {Record<string, any>} */ (doc);

  // §6.8 rule 1: only a MAJOR version bump means refuse. A 1.0 client MUST
  // read any `cng-pqidx/1.<n>` by ignoring unknown keys (finding 9) --
  // this used to accept the one literal string `cng-pqidx/1.0` and
  // nothing else, which refused a perfectly readable `1.1` document.
  if (typeof d.spec !== 'string' || !/^cng-pqidx\/1\.\d+$/.test(d.spec)) {
    throw new ParquetIndexError(`Invalid cng-pqidx document: spec is ${JSON.stringify(d.spec)}, expected "cng-pqidx/1.<minor>"`, 'spec', { spec: d.spec });
  }

  // --- envelope ---
  if (typeof d.num_rows !== 'number') throw invalid('num_rows must be a number');
  if (typeof d.file !== 'object' || d.file === null) throw invalid('file is required');
  if (typeof d.file.href !== 'string' || !d.file.href) throw invalid('file.href is required');
  if (typeof d.file.byte_length !== 'number') throw invalid('file.byte_length is required');
  if (typeof d.coverage !== 'object' || d.coverage === null) throw invalid('coverage is required');
  if (!Array.isArray(d.coverage.columns)) throw invalid('coverage.columns must be an array');
  if (typeof d.coverage.complete !== 'boolean') throw invalid('coverage.complete must be a boolean');
  if (d.coverage.complete === false && !Array.isArray(d.coverage.file_columns)) {
    // D4: required when !complete.
    throw invalid('coverage.file_columns is required when coverage.complete is false');
  }
  if (!Array.isArray(d.coverage.statistics)) throw invalid('coverage.statistics must be an array (may be empty)');
  if (d.coverage.geometry_statistics !== undefined && !Array.isArray(d.coverage.geometry_statistics)) {
    throw invalid('coverage.geometry_statistics must be an array when present');
  }
  if (!Array.isArray(d.schema) || d.schema.length === 0) throw invalid('schema must be a non-empty array');
  if (typeof d.row_groups !== 'object' || d.row_groups === null || !Array.isArray(d.row_groups.num_rows)) {
    throw invalid('row_groups.num_rows must be an array');
  }
  if (!Array.isArray(d.columns)) throw invalid('columns must be an array');

  const n = d.row_groups.num_rows.length;
  for (let g = 0; g < n; g++) {
    if (!isNonNegativeSafeInteger(d.row_groups.num_rows[g])) throw invalid(`row_groups.num_rows[${g}] must be a non-negative safe integer`);
  }

  // --- schema vs coverage.columns: every covered column is a whole subtree,
  // every leaf of it has a columns[] entry (no half-covered struct) ---
  const subtrees = topLevelSubtrees(d.schema);
  const schemaNames = new Set(subtrees.map((s) => s.name));
  const coveredNames = new Set(d.coverage.columns);
  for (const name of coveredNames) {
    if (!schemaNames.has(name)) throw invalid(`coverage.columns names "${name}", which is not a top-level column of schema`);
  }
  for (const name of schemaNames) {
    if (!coveredNames.has(name)) throw invalid(`schema has a top-level column "${name}" not named in coverage.columns`);
  }
  const columnPaths = new Set(d.columns.map((c) => c?.path));
  for (const subtree of subtrees) {
    for (const leaf of subtree.leaves) {
      if (!columnPaths.has(leaf)) {
        throw invalid(`column "${subtree.name}" is covered but its leaf "${leaf}" has no entry in columns[] (half-covered struct)`);
      }
    }
  }

  // §6.4/§6.6 (finding 7): `columns[]` MUST be in schema-leaf order --
  // the exact depth-first, file-order sequence the (pruned) schema's
  // covered subtrees walk. Checked by comparing the WHOLE sequence, which
  // also catches a `columns[]` entry for a leaf outside any covered
  // subtree (an "extra" the half-covered-struct check above cannot see,
  // since that one only ever looks for a MISSING entry).
  const expectedOrder = subtrees.flatMap((s) => s.leaves);
  const actualOrder = d.columns.map((c) => c?.path);
  if (actualOrder.length !== expectedOrder.length || actualOrder.some((p, i) => p !== expectedOrder[i])) {
    throw invalid(
      `columns[] must be in schema-leaf order: expected [${expectedOrder.join(', ')}], got [${actualOrder.join(', ')}]`,
    );
  }

  // --- columns[]: required fields, and every parallel array has length n ---
  for (const col of d.columns) {
    if (typeof col !== 'object' || col === null) throw invalid('every columns[] entry must be an object');
    if (typeof col.path !== 'string' || !col.path) throw invalid('columns[].path is required');
    if (typeof col.type !== 'string') throw invalid(`columns[] entry "${col.path}": type is required`);
    if (typeof col.codec !== 'string') throw invalid(`columns[] entry "${col.path}": codec is required`);
    if (!Array.isArray(col.encodings)) throw invalid(`columns[] entry "${col.path}": encodings must be an array`);
    for (const field of ['offset', 'length']) {
      if (!Array.isArray(col[field]) || col[field].length !== n) {
        throw invalid(`columns[] entry "${col.path}": ${field} must be an array of length ${n} (row_groups.num_rows.length)`);
      }
      for (let g = 0; g < n; g++) {
        if (!isNonNegativeSafeInteger(col[field][g])) {
          throw invalid(`columns[] entry "${col.path}": ${field}[${g}] must be a non-negative safe integer`);
        }
      }
    }
    for (const field of ['uncompressed', 'dict', 'min', 'max']) {
      if (col[field] !== undefined && (!Array.isArray(col[field]) || col[field].length !== n)) {
        throw invalid(`columns[] entry "${col.path}": ${field}, when present, must be an array of length ${n}`);
      }
    }
    if (Array.isArray(col.uncompressed)) {
      for (let g = 0; g < n; g++) {
        if (!isNonNegativeSafeInteger(col.uncompressed[g])) {
          throw invalid(`columns[] entry "${col.path}": uncompressed[${g}] must be a non-negative safe integer`);
        }
      }
    }
    if (Array.isArray(col.num_values) && col.num_values.length !== n) {
      throw invalid(`columns[] entry "${col.path}": num_values, as an array, must have length ${n}`);
    }
    if (col.num_values === undefined) throw invalid(`columns[] entry "${col.path}": num_values is required`);
    for (const v of Array.isArray(col.num_values) ? col.num_values : [col.num_values]) {
      if (!isNonNegativeSafeInteger(v)) throw invalid(`columns[] entry "${col.path}": num_values must be a non-negative safe integer (scalar or per-group)`);
    }
    if (Array.isArray(col.null_count) && col.null_count.length !== n) {
      throw invalid(`columns[] entry "${col.path}": null_count, as an array, must have length ${n}`);
    }
  }

  // --- geometry (optional) ---
  if (d.geometry !== undefined) {
    if (typeof d.geometry !== 'object' || d.geometry === null) throw invalid('geometry must be an object when present');
    if (typeof d.geometry.column !== 'string') throw invalid('geometry.column is required when geometry is present');
    if (!coveredNames.has(d.geometry.column)) throw invalid(`geometry.column "${d.geometry.column}" is not a covered column`);
    if (!Array.isArray(d.geometry.bbox) || d.geometry.bbox.length !== n) {
      throw invalid(`geometry.bbox must be an array of length ${n}`);
    }
    if (d.geometry.bbox_split !== undefined && (!Array.isArray(d.geometry.bbox_split) || d.geometry.bbox_split.length !== n)) {
      // Carried, not interpreted: §6.7 specifies it as optional and this
      // module's job is only to accept and preserve it for a later client.
      throw invalid(`geometry.bbox_split, when present, must be an array of length ${n}`);
    }
    // §6.9 (pqidx 1.1, additive): `derived: "data"` says this bbox was
    // read from the column's own rows, not a re-encoding of the footer's
    // native GeospatialStatistics -- carried, not interpreted, same as
    // `bbox_split` above. Any other string is accepted too (forward
    // compatibility with a later provenance value); only the TYPE is
    // checked here.
    if (d.geometry.derived !== undefined && typeof d.geometry.derived !== 'string') {
      throw invalid('geometry.derived, when present, must be a string');
    }
  }

  // --- computed_statistics (optional, §6.9: pqidx 1.1, additive) ---
  const computedStatistics = parseComputedStatistics(d, n);
  if (computedStatistics !== undefined) d.computedStatistics = computedStatistics;

  return /** @type {ParquetIndex} */ (d);
}

/**
 * Validate and normalize `computed_statistics` (design doc §6.9, pqidx
 * 1.1, additive): a publisher-computed min/max per row group, for any
 * top-level column, DERIVED FROM THE COLUMN'S OWN DATA rather than a
 * re-encoding of the footer (contrast `columns[].min`/`.max`, which hard
 * rule 5 requires be reproducible from the footer alone -- this block is
 * the one exception, and is re-derivable from the DATA instead, which is
 * what the generator's `--check` re-reads and compares against).
 *
 * A 1.0 client ignores this key outright (hard rule 1: unknown keys are
 * ignored). A 1.1-aware caller gets it back as `index.computedStatistics`
 * -- camelCase, unlike every other field this module round-trips
 * verbatim, because it is a derived, VALIDATED copy, not the raw document
 * value: every number is coerced from `BigInt` (pitfall 5) and checked
 * finite, `null` means "unknown for this group, never prune by it" (the
 * same convention §6.6.1 already uses for a footer statistic), and a
 * document with no `computed_statistics` key at all leaves
 * `index.computedStatistics` `undefined` -- never an object of all-`null`
 * entries, which would be a bound source with nothing to say dressed up
 * as one.
 * @param {Record<string, any>} d the raw document (already past the envelope checks above)
 * @param {number} n `row_groups.num_rows.length`
 * @returns {Record<string, { min: (number|null)[], max: (number|null)[] }> | undefined}
 */
function parseComputedStatistics(d, n) {
  if (d.computed_statistics === undefined) return undefined;
  const raw = d.computed_statistics;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalid('computed_statistics must be an object when present');
  }
  /** @type {Record<string, { min: (number|null)[], max: (number|null)[] }>} */
  const out = {};
  for (const [path, stat] of Object.entries(raw)) {
    if (typeof stat !== 'object' || stat === null || Array.isArray(stat)) {
      throw invalid(`computed_statistics["${path}"] must be an object`);
    }
    /** @type {{ min: (number|null)[], max: (number|null)[] }} */
    const entry = { min: [], max: [] };
    for (const field of /** @type {const} */ (['min', 'max'])) {
      const arr = stat[field];
      if (!Array.isArray(arr) || arr.length !== n) {
        throw invalid(`computed_statistics["${path}"].${field} must be an array of length ${n}`);
      }
      entry[field] = arr.map((v, i) => {
        if (v === null || v === undefined) return null;
        const num = typeof v === 'bigint' ? Number(v) : v;
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          throw invalid(`computed_statistics["${path}"].${field}[${i}] must be a finite number or null`);
        }
        return num;
      });
    }
    out[path] = entry;
  }
  return out;
}

// ---------------------------------------------------------------------------
// metadataFromIndex
// ---------------------------------------------------------------------------

/** `value[g]` if `value` is an array, else `value` itself (the scalar-collapse rule, §6.6: num_values/null_count may be "the same for every group"). */
function at(value, g) {
  return Array.isArray(value) ? value[g] : value;
}

/**
 * Rebuild a hyparquet-shaped `FileMetaData` (BigInts and all -- pitfall 5)
 * from a parsed `ParquetIndex`, exactly the object `parquetMetadataAsync`
 * would have produced reading the real footer for the covered columns.
 * Downstream (`parquet-io.js`'s `decodeRowGroups`, `prune.js`, `estimate.js`,
 * `engine-hyparquet.js`) reads it unchanged (design doc §9.1).
 *
 * @param {ParquetIndex} index
 * @returns {any} a `hyparquet` `FileMetaData`
 */
export function metadataFromIndex(index) {
  const n = index.row_groups.num_rows.length;
  const geometryColumn = index.geometry?.column;
  const row_groups = [];
  for (let g = 0; g < n; g++) {
    const columns = index.columns.map((col) => {
      const offset = at(col.offset, g);
      const length = at(col.length, g);
      const hasDict = Array.isArray(col.dict) ? Boolean(col.dict[g]) : false;
      const numValues = at(col.num_values, g);
      const uncompressed = col.uncompressed !== undefined ? at(col.uncompressed, g) : undefined;
      /** @type {any} */
      const meta_data = {
        type: col.type,
        encodings: col.encodings,
        path_in_schema: col.path.split('.'),
        codec: col.codec,
        num_values: BigInt(numValues),
        total_compressed_size: BigInt(length),
        data_page_offset: BigInt(offset),
        // Omitted, not zeroed, when the index never carried one for this
        // column (finding 3): `0n` is a real, different answer ("this
        // chunk decodes to zero uncompressed bytes") from "unknown", and a
        // reader that reads a MISSING figure as the former silently models
        // an empty column. `avgColumnBytesPerRow` (prune.js) is what turns
        // that correctly back into `null` rather than a wrong average.
        ...(uncompressed !== undefined ? { total_uncompressed_size: BigInt(uncompressed) } : {}),
        ...(hasDict ? { dictionary_page_offset: BigInt(offset) } : {}),
      };
      const min = col.min !== undefined ? reviveStat(at(col.min, g)) : undefined;
      const max = col.max !== undefined ? reviveStat(at(col.max, g)) : undefined;
      const nullCountRaw = col.null_count !== undefined ? at(col.null_count, g) : undefined;
      if (min !== null && min !== undefined) {
        meta_data.statistics ??= {};
        meta_data.statistics.min_value = min;
        meta_data.statistics.min = min;
      }
      if (max !== null && max !== undefined) {
        meta_data.statistics ??= {};
        meta_data.statistics.max_value = max;
        meta_data.statistics.max = max;
      }
      if (nullCountRaw !== null && nullCountRaw !== undefined) {
        meta_data.statistics ??= {};
        meta_data.statistics.null_count = BigInt(nullCountRaw);
      }
      if (geometryColumn && col.path === geometryColumn) {
        const bbox = index.geometry?.bbox?.[g];
        if (bbox) {
          meta_data.geospatial_statistics = { bbox: { xmin: bbox[0], ymin: bbox[1], xmax: bbox[2], ymax: bbox[3] } };
          // §6.7's antimeridian split, the one thing this format can say
          // that a parquet footer cannot. Carried under a key of its own,
          // deliberately NOT one thrift defines, so nothing can mistake it
          // for a real `GeospatialStatistics` field; `parquet-io.js`'s
          // `decodeRowGroups` is what reads it back out.
          const split = index.geometry?.bbox_split?.[g];
          if (Array.isArray(split) && split.length > 0) meta_data.geospatial_statistics.bbox_split = split;
        }
      }
      return { file_offset: 0n, meta_data };
    });
    const total_byte_size = columns.reduce((sum, c) => sum + c.meta_data.total_compressed_size, 0n);
    row_groups.push({ num_rows: BigInt(index.row_groups.num_rows[g]), columns, total_byte_size });
  }
  return {
    version: 2,
    created_by: index.generator ?? 'cng-pqidx',
    num_rows: BigInt(index.num_rows),
    schema: index.schema,
    row_groups,
    metadata_length: 0,
  };
}

// ---------------------------------------------------------------------------
// indexCovers
// ---------------------------------------------------------------------------

/**
 * Whether `index` covers a set of (top-level) `columns` a query needs.
 * Design doc §9.2: this is the synchronous, no-request check that decides
 * index-vs-footer before any fetch.
 * @param {ParquetIndex} index
 * @param {string[]} columns
 * @returns {{ ok: true } | { ok: false, missing: string[] }}
 */
export function indexCovers(index, columns) {
  const missing = coverageMisses(index.coverage, columns);
  return missing.length ? { ok: false, missing } : { ok: true };
}

/**
 * The same test against a bare `coverage` block, for a caller that kept the
 * coverage of a plan it built earlier and no longer has the document
 * (plan-cache.js keeps exactly that, per design doc §9.3).
 * @param {{ columns: string[] }|null|undefined} coverage
 * @param {string[]} columns
 * @returns {string[]} the columns `coverage` does not name; empty when it covers them all.
 */
export function coverageMisses(coverage, columns) {
  const have = new Set(coverage?.columns ?? []);
  return columns.filter((c) => !have.has(c));
}

// ---------------------------------------------------------------------------
// indexFromMetadata -- the generator's half. Kept in this module ("so the
// reader and writer cannot drift") rather than in tools/make-parquet-index.mjs,
// which only drives this function with real bytes and writes its result.
// ---------------------------------------------------------------------------

const TIMESTAMP_CONVERTED = new Set(['TIMESTAMP_MILLIS', 'TIMESTAMP_MICROS', 'DATE', 'TIME_MILLIS', 'TIME_MICROS']);

/** Is this leaf's own type one the generator's default `--stats` set covers: numeric, temporal, or boolean? @param {any} element */
function isDefaultStatsEligible(element) {
  if (element.type === 'BOOLEAN') return true;
  if (element.type === 'INT32' || element.type === 'INT64' || element.type === 'FLOAT' || element.type === 'DOUBLE') {
    // A DECIMAL stored as INT32/INT64 is still numeric; JSON/UTF8 never land here.
    return element.converted_type !== 'JSON';
  }
  if (TIMESTAMP_CONVERTED.has(element.converted_type)) return true;
  if (element.logical_type?.type === 'TIMESTAMP' || element.logical_type?.type === 'DATE' || element.logical_type?.type === 'TIME') return true;
  return false;
}

/**
 * @param {any[]} rowGroups hyparquet `RowGroup[]` (real footer metadata)
 * @returns {{ path: string, type: string, codec: string, encodings: string[] }[][]} per-group column metas, path-indexed via the returned Map-friendly array -- see `metaMapsOf`.
 */
function metaMapsOf(rowGroups) {
  return rowGroups.map((rg) => {
    /** @type {Map<string, any>} */
    const map = new Map();
    for (const col of rg.columns) {
      if (col.meta_data) map.set(col.meta_data.path_in_schema.join('.'), col.meta_data);
    }
    return map;
  });
}

/** @param {unknown[]} arr */
function scalarIfConstant(arr) {
  return arr.every((v) => v === arr[0]) ? arr[0] : arr;
}

/**
 * Build a `cng-pqidx/1.0` document from a real hyparquet `FileMetaData`
 * (as `parquetMetadataAsync`/`parquetMetadata` return it -- BigInts and
 * all). The inverse of `metadataFromIndex`.
 *
 * @param {any} metadata a hyparquet `FileMetaData`
 * @param {{
 *   file: { href: string, byteLength: number, footerLength?: number, lastModified?: string, etag?: string },
 *   columns?: string[],
 *   stats?: string[],
 *   geometryColumn?: string|null,
 *   uncompressed?: boolean,
 *   generated?: string,
 *   generator?: string,
 * }} options
 * @returns {ParquetIndex}
 */
export function indexFromMetadata(metadata, options) {
  if (!options || typeof options !== 'object') throw invalid('indexFromMetadata requires options');
  const file = options.file;
  if (!file || typeof file.href !== 'string' || !file.href) throw invalid('options.file.href is required');
  if (typeof file.byteLength !== 'number') throw invalid('options.file.byteLength is required');

  const fileColumnsAll = topLevelSubtrees(metadata.schema);
  const fileColumnNames = fileColumnsAll.map((s) => s.name);

  let keepNames = options.columns ?? fileColumnNames;
  const missingRequested = keepNames.filter((name) => !fileColumnNames.includes(name));
  if (missingRequested.length) {
    throw invalid(`requested column(s) not in the footer's schema: ${missingRequested.join(', ')}`);
  }
  const keepSet = new Set(keepNames);
  const keptSubtrees = fileColumnsAll.filter((s) => keepSet.has(s.name)); // preserves FILE order, per §6.4

  const n = metadata.row_groups.length;
  const numRowsArr = metadata.row_groups.map((rg) => Number(rg.num_rows));
  const totalRows = metadata.num_rows !== undefined ? Number(metadata.num_rows) : numRowsArr.reduce((a, b) => a + b, 0);

  // Pruned schema: the root (num_children rewritten) + each kept column's
  // whole subtree, in file order (§6.4).
  const prunedSchema = [{ ...metadata.schema[0], num_children: keptSubtrees.length }];
  for (const subtree of keptSubtrees) {
    prunedSchema.push(...metadata.schema.slice(subtree.startIndex, subtree.startIndex + subtree.length));
  }

  const groupMetas = metaMapsOf(metadata.row_groups);
  const includeUncompressed = options.uncompressed !== false;

  // Which columns carry statistics: publisher-chosen (D2), default to every
  // scalar (non-struct) kept column whose own type is numeric, temporal or
  // boolean -- long strings and geometry are excluded by default (measured
  // cost in spec-draft/parquet-sidecar.md §5).
  const scalarSubtreeOf = new Map(keptSubtrees.filter((s) => s.leaves.length === 1 && s.leaves[0] === s.name).map((s) => [s.name, s]));
  const statsRequested = new Set(
    options.stats ?? keptSubtrees.filter((s) => scalarSubtreeOf.has(s.name) && isDefaultStatsEligible(metadata.schema[s.startIndex])).map((s) => s.name),
  );

  // Which column carries a per-row-group geometry bbox: explicit, else the
  // one kept column (if any) whose chunks carry native GeospatialStatistics.
  let geometryColumn = options.geometryColumn;
  if (geometryColumn === undefined) {
    geometryColumn = null;
    for (const subtree of keptSubtrees) {
      if (subtree.leaves.length !== 1 || subtree.leaves[0] !== subtree.name) continue;
      if (groupMetas.some((m) => m.get(subtree.name)?.geospatial_statistics?.bbox)) {
        geometryColumn = subtree.name;
        break;
      }
    }
  }

  /** @type {any[]} */
  const columns = [];
  const statsColumnsUsed = new Set();
  for (const subtree of keptSubtrees) {
    for (const path of subtree.leaves) {
      const first = groupMetas[0]?.get(path);
      if (!first) throw invalid(`leaf "${path}" has no column chunk in row group 0`);
      /** @type {any} */
      const entry = {
        path,
        type: first.type,
        codec: first.codec,
        encodings: first.encodings,
        offset: [],
        length: [],
        num_values: [],
      };
      if (includeUncompressed) entry.uncompressed = [];
      const dict = [];
      const wantStats = scalarSubtreeOf.get(subtree.name) === subtree && statsRequested.has(subtree.name);
      const min = wantStats ? [] : null;
      const max = wantStats ? [] : null;
      const nullCount = wantStats ? [] : null;

      for (let g = 0; g < n; g++) {
        const m = groupMetas[g].get(path);
        if (!m) throw invalid(`leaf "${path}" has no column chunk in row group ${g}`);
        if (m.file_path) throw invalid(`leaf "${path}" uses file_path (an external-file column chunk), which hyparquet refuses outright`);
        const start = Number(m.dictionary_page_offset ?? m.data_page_offset);
        entry.offset.push(start);
        entry.length.push(Number(m.total_compressed_size));
        entry.num_values.push(Number(m.num_values));
        if (includeUncompressed) entry.uncompressed.push(Number(m.total_uncompressed_size));
        dict.push(m.dictionary_page_offset !== undefined ? 1 : 0);
        if (wantStats) {
          const s = m.statistics;
          min.push(jsonableStat(s?.min_value ?? s?.min));
          max.push(jsonableStat(s?.max_value ?? s?.max));
          nullCount.push(s?.null_count === undefined ? null : Number(s.null_count));
        }
      }

      entry.num_values = scalarIfConstant(entry.num_values);
      if (dict.some((v) => v === 1)) entry.dict = dict; // "Omit when none does" (§6.6)
      if (min && !min.every((v) => v === null)) entry.min = min;
      if (max && !max.every((v) => v === null)) entry.max = max;
      if (nullCount && !nullCount.every((v) => v === null)) entry.null_count = scalarIfConstant(nullCount);
      if ((entry.min || entry.max) && wantStats) statsColumnsUsed.add(subtree.name);

      columns.push(entry);
    }
  }

  /** @type {ParquetIndex} */
  const index = {
    spec: INDEX_SPEC,
    ...(options.generated !== undefined ? { generated: options.generated } : {}),
    ...(options.generator !== undefined ? { generator: options.generator } : {}),
    file: {
      href: file.href,
      byte_length: file.byteLength,
      ...(file.footerLength !== undefined
        ? { footer_length: file.footerLength }
        : metadata.metadata_length !== undefined
          ? { footer_length: Number(metadata.metadata_length) + 8 } // thrift footer + the 8-byte trailer (length + "PAR1")
          : {}),
      ...(file.lastModified !== undefined ? { last_modified: file.lastModified } : {}),
      ...(file.etag !== undefined ? { etag: file.etag } : {}),
    },
    num_rows: totalRows,
    coverage: {
      columns: keepNames,
      complete: keepNames.length === fileColumnNames.length,
      file_columns: fileColumnNames, // D4: always emitted, not just when !complete
      statistics: [...statsColumnsUsed],
      ...(geometryColumn ? { geometry_statistics: [geometryColumn] } : {}),
    },
    schema: prunedSchema,
    row_groups: { num_rows: numRowsArr },
    columns,
  };

  if (geometryColumn) {
    const bbox = [];
    for (let g = 0; g < n; g++) {
      const geo = groupMetas[g].get(geometryColumn)?.geospatial_statistics?.bbox;
      bbox.push(geo ? [geo.xmin, geo.ymin, geo.xmax, geo.ymax] : null);
    }
    index.geometry = { column: geometryColumn, bbox };
  }

  return index;
}
