// @cngeo/format-gpkg -- the GeoPackage "vector features" profile as data:
// the SQL that builds it, the row encoder that fills it, and the two
// closing UPDATEs that patch what is only knowable after the last batch.
//
// Extracted from gpkg-writer.js when the OPFS path (GitHub issue #3 step
// 2) arrived, so that BOTH writers -- the in-memory sql.js one and the
// OPFS-backed `@sqlite.org/sqlite-wasm` one in a worker -- build the same
// tables from the same statements and encode geometry the same way. The
// requirement is stronger than "both produce a valid GeoPackage": the two
// paths must be interchangeable for a given input, and the cheapest way to
// guarantee that is to have one copy of the SQL and one copy of the
// encoder rather than two that agree today.
//
// Nothing here touches a database handle or a wasm module: it is plain
// strings and plain arrays, which is also what lets the worker receive
// ready-made SQL over `postMessage` instead of re-deriving it from the
// schema (the worker can then stay generic and tiny -- see
// opfs-worker-source.js).

import { geojsonToWkb, peekWkbType, wkbTypeName, isDecodedGeometry, bboxOf, bboxOfWkb, gpkgGeometryBlob } from './wkb.js';

const SQLITE_TYPE_MAP = {
  string: 'TEXT',
  int8: 'TINYINT',
  int16: 'SMALLINT',
  int32: 'MEDIUMINT',
  int64: 'INTEGER', // GeoPackage's "INTEGER" affinity is 64-bit, per the spec's data type list
  uint8: 'SMALLINT', // widened by one step, same reasoning as extract-core's geoparquet.js TYPE_MAP: hold the full unsigned range in the next signed affinity up
  uint16: 'MEDIUMINT',
  uint32: 'INTEGER',
  uint64: 'INTEGER', // best-effort: a uint64 > 2^63-1 would still overflow; no real dataset here carries one
  float32: 'FLOAT',
  float64: 'DOUBLE',
  boolean: 'BOOLEAN',
  timestamp: 'DATETIME',
};

const RESERVED_COLUMN_NAMES = new Set(['fid', 'geom']);

/** GeoPackage's `application_id`: 'GPKG' as a big-endian uint32, per spec. */
export const GPKG_APPLICATION_ID = 1196444487;
/** GeoPackage 1.3, as `user_version`. */
export const GPKG_USER_VERSION = 10300;

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function sqliteValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'bigint') return Number(v); // precision above 2^53 is not exact; no real dataset here carries one
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

export function unionBbox(a, b) {
  if (!a) return b;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/**
 * Resolves `FormatPlugin.open`'s ctx into everything either writer needs:
 * the layer name, the SRS id, the attribute columns (after GeoPackage's
 * reserved-name handling) and the statements that build the file.
 *
 * Throws the same `FORMAT_CAPABILITY` CngError both writers threw before
 * for a non-4326 CRS -- this plugin writes a single `gpkg_spatial_ref_sys`
 * row and will not pretend otherwise.
 *
 * @param {{ schema: readonly { name: string, type?: string }[], geometryColumn: string, crs?: string, options?: { layerName?: string } }} ctx
 */
export async function gpkgPlan(ctx) {
  const layerName = ctx.options?.layerName || 'features';
  const srsId = (ctx.crs === 'EPSG:4326' || ctx.crs === 'OGC:CRS84' || !ctx.crs) ? 4326 : null;
  if (srsId === null) {
    const { CngError } = await import('@cngeo/spec');
    throw new CngError(
      `@cngeo/format-gpkg only writes EPSG:4326/OGC:CRS84 geometry (GeoPackage's gpkg_spatial_ref_sys is written with that single row); got crs "${ctx.crs}".`,
      'FORMAT_CAPABILITY',
      { context: { crs: ctx.crs } },
    );
  }

  /** @type {{ name: string, sourceName: string, sqliteType: string }[]} */
  const attrColumns = [];
  const usedNames = new Set(['fid', 'geom']);
  for (const col of ctx.schema) {
    if (col.name === ctx.geometryColumn) continue;
    let name = col.name;
    if (RESERVED_COLUMN_NAMES.has(name) || usedNames.has(name)) name = `${name}_1`; // GeoPackage reserves fid/geom; a rare source-schema collision just gets suffixed
    usedNames.add(name);
    attrColumns.push({ name, sourceName: col.name, sqliteType: SQLITE_TYPE_MAP[col.type] ?? 'TEXT' });
  }

  const featureColsSql = attrColumns.map((c) => `${quoteIdent(c.name)} ${c.sqliteType}`).join(', ');
  const placeholders = ['?', ...attrColumns.map(() => '?')].join(', ');

  return {
    layerName,
    srsId,
    attrColumns,
    /** Width of one encoded row: the geometry blob plus every attribute. */
    rowWidth: 1 + attrColumns.length,
    /** Run in order. The last two INSERTs carry placeholders only for
     *  values already final here; `geometry_type_name` and the bbox are
     *  placeholders in the data sense, patched by `gpkgFinishSql`. */
    setupSql: [
      METADATA_TABLES_SQL,
      `CREATE TABLE ${quoteIdent(layerName)} (fid INTEGER PRIMARY KEY AUTOINCREMENT, geom BLOB${featureColsSql ? ', ' + featureColsSql : ''})`,
    ],
    /** `[sql, params]` pairs: the two metadata rows for this layer. */
    setupInserts: [
      [
        'INSERT INTO gpkg_contents (table_name, data_type, identifier, min_x, min_y, max_x, max_y, srs_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [layerName, 'features', layerName, null, null, null, null, srsId],
      ],
      ['INSERT INTO gpkg_geometry_columns VALUES (?, ?, ?, ?, 0, 0)', [layerName, 'geom', 'GEOMETRY', srsId]],
    ],
    insertSql: `INSERT INTO ${quoteIdent(layerName)} (geom${attrColumns.length ? ', ' + attrColumns.map((c) => quoteIdent(c.name)).join(', ') : ''}) VALUES (${placeholders})`,
  };
}

const METADATA_TABLES_SQL = `
        CREATE TABLE gpkg_spatial_ref_sys (
          srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY,
          organization TEXT NOT NULL, organization_coordsys_id INTEGER NOT NULL,
          definition TEXT NOT NULL, description TEXT
        );
        INSERT INTO gpkg_spatial_ref_sys VALUES
          ('Undefined cartesian SRS', -1, 'NONE', -1, 'undefined', 'undefined cartesian coordinate reference system'),
          ('Undefined geographic SRS', 0, 'NONE', 0, 'undefined', 'undefined geographic coordinate reference system'),
          ('WGS 84 geodetic', 4326, 'EPSG', 4326, 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]', 'longitude/latitude WGS84');

        CREATE TABLE gpkg_contents (
          table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL,
          identifier TEXT UNIQUE, description TEXT DEFAULT '',
          last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
          srs_id INTEGER, CONSTRAINT fk_gc_r_srs_id FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
        );

        CREATE TABLE gpkg_geometry_columns (
          table_name TEXT NOT NULL, column_name TEXT NOT NULL,
          geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL,
          z TINYINT NOT NULL, m TINYINT NOT NULL,
          CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
          CONSTRAINT uk_gc_table_name UNIQUE (table_name),
          CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
          CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
        );
      `;

/** The mutable per-download accumulation both writers keep: which WKB
 *  geometry types were seen, and the union of every row's bbox. */
export function newGpkgState() {
  return { geometryTypeCodes: new Set(), bbox: /** @type {number[]|null} */ (null), rows: 0 };
}

/**
 * Encodes one engine batch into a FLAT array of SQLite-bindable values --
 * `plan.rowWidth` values per row, geometry blob first -- and accumulates
 * the geometry types and bbox into `state`.
 *
 * Flat rather than an array of arrays because this is what crosses
 * `postMessage` to the OPFS worker: one array, and `transfers` lists each
 * geometry blob's `ArrayBuffer` so the bytes move rather than being
 * cloned. `gpkgGeometryBlob` allocates an exactly-sized buffer per row, so
 * transferring one never detaches anything the caller still holds.
 *
 * @param {{ rows: number, columns: Record<string, readonly unknown[]>, geometry: readonly unknown[] }} batch
 * @param {{ attrColumns: readonly { sourceName: string }[], rowWidth: number, srsId: number }} plan
 * @param {{ geometryTypeCodes: Set<number>, bbox: number[]|null, rows: number }} state
 * @returns {{ values: unknown[], transfers: ArrayBuffer[] }}
 */
export function encodeBatch(batch, plan, state) {
  const values = new Array(batch.rows * plan.rowWidth);
  /** @type {ArrayBuffer[]} */
  const transfers = [];
  let at = 0;
  for (let i = 0; i < batch.rows; i++) {
    const geomValue = batch.geometry[i];
    let blob = null;
    if (geomValue != null) {
      let wkbBytes;
      if (isDecodedGeometry(geomValue)) {
        wkbBytes = geojsonToWkb(geomValue);
        state.bbox = unionBbox(state.bbox, bboxOf(geomValue));
      } else {
        // Already WKB (the common case: a GeoParquet-1.x/CGAZ/FTW source's
        // bytes pass straight through, no decode+re-encode).
        wkbBytes = geomValue instanceof Uint8Array ? geomValue : new Uint8Array(/** @type {ArrayBuffer} */ (geomValue));
        // Still need a bbox for gpkg_contents; `bboxOfWkb` walks the raw
        // bytes directly (no decode to GeoJSON objects).
        state.bbox = unionBbox(state.bbox, bboxOfWkb(wkbBytes));
      }
      state.geometryTypeCodes.add(peekWkbType(wkbBytes));
      blob = gpkgGeometryBlob(wkbBytes, plan.srsId);
      transfers.push(blob.buffer);
    }
    values[at++] = blob;
    for (const c of plan.attrColumns) values[at++] = sqliteValue(batch.columns[c.sourceName]?.[i]);
  }
  state.rows += batch.rows;
  return { values, transfers };
}

/**
 * The statements `close()` runs: the two metadata patches, then the two
 * header pragmas. `[sql, params]` pairs, in order.
 *
 * A sql.js/SQLite build that refuses the pragmas still produces a readable
 * GeoPackage (GDAL checks the `gpkg_*` tables, not just the header magic),
 * so a caller is expected to tolerate a pragma failure -- which is why
 * they come last.
 *
 * @param {{ layerName: string }} plan
 * @param {{ geometryTypeCodes: Set<number>, bbox: number[]|null }} state
 */
export function gpkgFinishSql(plan, state) {
  const geomTypeName = state.geometryTypeCodes.size === 1 ? wkbTypeName([...state.geometryTypeCodes][0]) : 'GEOMETRY';
  const [minX, minY, maxX, maxY] = state.bbox ?? [null, null, null, null];
  return {
    updates: /** @type {[string, unknown[]][]} */ ([
      ['UPDATE gpkg_geometry_columns SET geometry_type_name = ? WHERE table_name = ?', [geomTypeName, plan.layerName]],
      ['UPDATE gpkg_contents SET min_x = ?, min_y = ?, max_x = ?, max_y = ? WHERE table_name = ?', [minX, minY, maxX, maxY, plan.layerName]],
    ]),
    pragmas: [`PRAGMA application_id = ${GPKG_APPLICATION_ID}`, `PRAGMA user_version = ${GPKG_USER_VERSION}`],
  };
}

/**
 * `FormatPlugin.estimateBytes` for `gpkg` (design doc §3.4's optional
 * third `ctx` argument, added for the item-7 geometry term; a plugin that
 * ignores it keeps working, and this stays pure JS so the lazy
 * descriptor can share it without loading any wasm at all).
 *
 * A GeoPackage geometry BLOB is the same WKB the source held plus an
 * 8-byte GP header (this writer emits no envelope), so the geometry term
 * is `ctx.avgGeometryBytes` nearly 1:1 -- 1.05 covers SQLite's own
 * record/overflow-page overhead around a big BLOB. Measured against the
 * written file: 11,725 B/row for 400 geoBoundaries CGAZ ADM1 boundaries
 * whose WKB is 10,895 B/row (1.08x all-in), 37,897 against 37,052 for 218
 * CGAZ ADM0 (1.02x), and 1,020 against 745 for 795 FTW Liechtenstein
 * field boundaries -- that last one is where SQLite's per-row fixed cost
 * shows, hence the 120 bytes/row constant. Before item 7 this modelled
 * geometry as a flat 70 bytes/row: 84,270 against 811,008 written (FTW)
 * and 25,724 against 8,261,632 (ADM0).
 *
 * @param {readonly { name: string, type?: string }[]} schema
 * @param {{ min: number, max: number, estimate: number, exact: boolean }} rows
 * @param {{ avgGeometryBytes?: number|null }} [ctx]
 */
export function estimateGpkgBytes(schema, rows, ctx) {
  // ~12 bytes/column of SQLite record overhead + value width, plus a
  // per-row fixed cost (record header, page padding, the rtree index row).
  const perRowProps = schema.length * 12 + 120;
  const perRowGeometry = typeof ctx?.avgGeometryBytes === 'number' ? ctx.avgGeometryBytes * 1.05 + 8 : 70;
  const perRow = perRowProps + perRowGeometry;
  return { min: rows.min * perRow, max: rows.max * perRow, estimate: rows.estimate * perRow, exact: false };
}
