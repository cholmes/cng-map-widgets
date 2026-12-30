// @cngeo/format-gpkg -- the IN-MEMORY `gpkg` FormatPlugin (extract-core's
// registry contract, design doc §3.4/§2.3). Hand-writes the GeoPackage
// "vector features" profile's required tables with sql.js (a
// SQLite-to-wasm build), rather than driving a full GDAL build -- the O5
// decision this package resolves. See README.md for the measured weight
// and what a consumer gives up versus the gdal3.js path.
//
// This is now the FALLBACK path: where OPFS is available (a dedicated
// worker + `FileSystemSyncAccessHandle`), `gpkgFormatDescriptor.load()`
// resolves `opfs-writer.js` instead, which streams and is bounded by the
// sink rather than by memory (GitHub issue #3 step 2). The SQL and the row
// encoding this path uses now come from gpkg-schema.js, shared with that
// writer so the two paths cannot drift apart -- but via `encodeRows`, the
// LAZY half of that module, not `encodeBatch`. The distinction is the
// whole point: `encodeBatch` collects a batch's GeoPackage blobs into one
// flat array because the OPFS path has to cross `postMessage` in a single
// message, and this path must not, since a batch is one row group and a
// row group of complex boundaries is hundreds of MB of geometry that
// `memoryFactor: 2.9` does not model. (An earlier draft of the extraction
// had this path call `encodeBatch` and claimed "everything below is
// unchanged in behavior"; it was not -- it reintroduced batch-sized
// buffering, which is the copy GitHub issue #3 step 1 had just removed.)
//
// NOT streaming (`streaming: false`, same reason as extract-core's own
// `geoparquet` plugin): rows ARE inserted into the open sql.js database
// as each `writeBatch` arrives (step 1 of GitHub issue #3 -- see below),
// but `Database.export()` still serializes the *entire* in-memory
// database into one `Uint8Array` in `close()`, and sql.js has no "append
// to an existing file on disk" mode to avoid that. `gpkg_contents`' bbox
// and `gpkg_geometry_columns`' `geometry_type_name` are likewise only
// known once every row has been seen (exactly geoparquet.js's `overall`/
// `geometryTypes` pattern), so `open()` writes placeholders for both and
// `close()` corrects them with two single-row `UPDATE`s -- cheap, because
// they touch tiny metadata tables, not the feature table.
// Memory ceiling, stated honestly (design doc §3.4 FormatPlugin.streaming
// doc comment: "the estimate also checks ceiling.blobBytes for this
// reason"): peak memory is roughly sql.js's in-memory SQLite database
// (comparable to the final .gpkg file size, held in the wasm heap) PLUS
// the exported `Uint8Array` copy `close()` hands to the sink -- two
// copies alive at once, not three. (Before this restructure there was
// also a buffered-JS-row-arrays copy, held from `writeBatch` until
// `close()`; see `packages/format-gpkg/test/memory-factor.verify.mjs`
// for the measured before/after.) A flat SQLite file with no
// incremental-write mode still means a non-streaming plugin -- GitHub
// issue #3 (replacing sql.js with an OPFS-backed SQLite) is what gets
// this to genuinely flat memory; this is the independently-shippable
// first step.
//
// R-tree spatial index: NOT implemented. Measured, not assumed: sql.js
// 1.13.0's published wasm build throws "no such module: rtree" on
// `CREATE VIRTUAL TABLE ... USING rtree(...)` -- it is not compiled with
// `SQLITE_ENABLE_RTREE`. The GeoPackage spec's R-tree spatial index
// extension is RECOMMENDED, not REQUIRED, for the base feature profile;
// every table this plugin writes is still a fully spec-valid GeoPackage
// without it (validated: `ogrinfo -al -so` and DuckDB's `ST_Read` both
// read it cleanly -- see experiments/e10-heavy-formats/RESULTS.md). The
// practical cost is QGIS/GDAL falling back to a full table scan for a
// spatial `WHERE` on this file, which does not matter for the "download a
// bbox-pruned slice" sizes this system targets.


import { gpkgPlan, encodeRows, newGpkgState, gpkgFinishSql, estimateGpkgBytes } from './gpkg-schema.js';

export { estimateGpkgBytes };

/** `capabilities` for the in-memory path.
 *
 *  `memoryFactor: 3.0` is measured (test/memory-factor.verify.mjs), and
 *  the number a declaration like this has to be is an UPPER bound: it
 *  divides the memory budget, so declaring too little raises the ceiling
 *  above what the writer actually costs. Ten runs on one machine
 *  (2026-12-02) of the ~611 MB case put peak RSS per output byte between
 *  1.92x and 2.99x -- so the 2.9 declared before this was inside the
 *  spread rather than above it, and a run could exceed it. 3.0 is that
 *  max rounded up. It is also what an undeclared `streaming: false`
 *  format would default to; the declaration stays because it is measured
 *  rather than assumed, and because the figure it replaced (3.5, before
 *  the per-batch-insert restructure of GitHub issue #3 step 1) is part of
 *  the record. The OPFS path declares 0 instead, and
 *  `gpkgFormatDescriptor` reports whichever one the probe picked. */
export const SQLJS_CAPABILITIES = { nestedColumns: false, mixedGeometryTypes: true, crs: ['OGC:CRS84', 'EPSG:4326'], memoryFactor: 3.0 };

/**
 * @param {{ Database: new () => any }} SQL - sql.js's `initSqlJs()` result.
 * @returns {import('@cngeo/extract-core').FormatPlugin}
 */
export function createGpkgFormat(SQL) {
  return {
    id: 'gpkg',
    extension: 'gpkg',
    mediaType: 'application/geopackage+sqlite3',
    streaming: false,
    capabilities: SQLJS_CAPABILITIES,
    estimateBytes: estimateGpkgBytes,
    async open(ctx) {
      const plan = await gpkgPlan(ctx);
      const state = newGpkgState();

      const db = new SQL.Database();
      for (const sql of plan.setupSql) db.run(sql);
      // `geometry_type_name` and the bbox aren't knowable until every row
      // has been seen -- inserted here as placeholders, corrected by two
      // single-row UPDATEs in close(). Everything else about these rows
      // (identity, srs_id, column shape) is already final.
      for (const [sql, params] of plan.setupInserts) db.run(sql, params);

      const insertStmt = db.prepare(plan.insertSql);

      // Guards `close()`/`abort()` against running their free/close pair
      // more than once. Before this restructure (bigger-downloads task 9,
      // open()/close()/abort() all newly creating/freeing the database
      // across their own lifetime) there was no `db` to double-release;
      // now `db` exists from `open()` onward, so `abort()` after a
      // successful `close()` (or a second `abort()`) would otherwise call
      // sql.js's `free()`/`close()` on an already-freed statement/database.
      let closed = false;

      return {
        // Test-only probe (not part of the FormatPlugin contract): lets
        // this package's tests inspect the live database between
        // writeBatch calls, before close() runs.
        _db: db,
        async writeBatch(batch) {
          db.run('BEGIN TRANSACTION');
          try {
            // One row at a time, from the encoder both writers share
            // (`encodeRows`), and bound immediately. Not `encodeBatch`:
            // that collects the whole batch into one flat array, which is
            // what the OPFS path needs to cross `postMessage` in a single
            // message and what this path must NOT do -- a batch is one row
            // group, and a row group of complex boundaries is hundreds of
            // MB of GeoPackage blobs that `memoryFactor: 2.9` does not
            // model. `encodeRows` reuses the array it yields, so there is
            // no per-row allocation here either; `run()` binds
            // synchronously, which is what makes that safe.
            for (const row of encodeRows(batch, plan, state)) insertStmt.run(row);
            db.run('COMMIT');
          } catch (err) {
            db.run('ROLLBACK');
            throw err;
          }
        },
        async close() {
          const finish = gpkgFinishSql(plan, state);
          for (const [sql, params] of finish.updates) db.run(sql, params);
          try {
            for (const sql of finish.pragmas) db.run(sql);
          } catch {
            // A sql.js build that refuses these pragmas still produces a
            // readable SQLite/GeoPackage file (GDAL checks the
            // gpkg_* tables, not just the header magic) -- not worth
            // failing the whole write over.
          }

          insertStmt.free();
          const bytes = db.export();
          db.close();
          closed = true;
          await ctx.writer.write(bytes);
          return { rows: state.rows, bytes: bytes.byteLength };
        },
        async abort() {
          if (closed) return; // already released by close() (or a prior abort()) -- a no-op, not a double-free
          closed = true;
          insertStmt.free();
          db.close();
        },
      };
    },
  };
}
