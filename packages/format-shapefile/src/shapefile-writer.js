// @cngeo/format-shapefile -- the `shapefile` FormatPlugin (extract-core's
// registry contract, design doc §3.4/§2.3). Zero dependencies: pure
// JS (no wasm) writing of .shp/.shx/.dbf/.prj/.cpg, bundled into one
// `.shp.zip` (extract-core's Sink is one file per download; see
// zip.js's module doc). README.md has the measured ~0KB weight -- this is
// the "near-free" end of the format spectrum the heavy GeoPackage/GDAL
// paths sit at the other end of.
//
// STREAMING, where the environment gives it somewhere to spool to (see
// spool.js). Each row's .shp record, .shx entry and .dbf record are
// encoded and appended the moment the row arrives; the three headers that
// only the end of the run knows -- a file length, an overall bounding
// box, a record count -- are built at `close()` and streamed into the ZIP
// ahead of each spooled body. Peak memory is a 1 MiB spool buffer and one
// row, not the download.
//
// This file used to say it could not stream, "for the same reason as
// @cngeo/format-gpkg: Shapefile's shape type is fixed for the whole file,
// and a null-geometry row can't be written correctly until the file's
// shape type is known". The second half of that was wrong, and it is what
// cost a user a refused 72 MB download. The shape type appears in exactly
// two places: the 100-byte header (built at `close()`, by which time it
// is known) and each non-null record (where it follows from that row's
// OWN geometry, because mixing families is a hard refusal below). A
// null-geometry record is a 4-byte shape-type-0 record that is byte-for-
// byte identical whatever the file's shape type turns out to be -- so
// nothing about a null row has to wait.
//
// Where there is nowhere to spool (a browser with no usable OPFS), the
// memory backend keeps the encoded bodies in the heap and the format
// declares itself buffering with `memoryFactor: 1.2` -- still a third of
// the 3 it used to imply, because what it holds now is one copy of the
// output's own bytes rather than decoded geometry objects, per-row record
// buffers, an assembled .shp and an assembled .zip all at once.
//
// Shapefile's real limits are surfaced as warnings (not silent mangling),
// per the design doc's error taxonomy, collected during the write and
// attached to this plugin's `close()` result (`{ rows, bytes, warnings
// }`) -- extract-core's `download()` re-emits each one through the
// existing `'warning'` event (see extract-core/src/download.js).
// Mismatched incompatible geometry families (e.g. Point rows mixed with
// Polygon rows -- Shapefile allows exactly one shape type per file) is a
// hard refusal (`FORMAT_CAPABILITY`), not a warning: there's no way to
// write it that isn't actively wrong.

import { createWarningCollector, dbfFields, dbfHeader, dbfRecord, DBF_EOF } from './dbf.js';
import { SHAPE_TYPE, shapeFamilyOf, buildShapeRecordContent, shpHeader, shpRecordHeader, shxRecord } from './shp.js';
import { zipStoredStream } from './zip.js';
import { crc32, crc32Combine } from './crc32.js';
import { probeSpoolBackend, spoolFactory } from './spool.js';
import { wkbToGeoJson, isDecodedGeometry } from './wkb-decode.js';

const WGS84_ESRI_WKT =
  'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

// Conventionally-cited Shapefile practical size ceiling (the .shx file's
// big-endian int32 word-offset field; many real-world readers, including
// older ArcGIS versions, misbehave well before the theoretical ~4GB
// signed-word-offset limit). This is now also the format's DECLARED
// `capabilities.maxOutputBytes`, so extract-core refuses past it up
// front, with `suggestedFormats`, instead of the memory budget doing it.
// Past the gate (an `acceptCeiling()` override) it stays a warning, the
// way GDAL itself warns rather than refusing.
export const SHAPEFILE_SIZE_WARN_BYTES = 2 * 1024 ** 3;

// Where a Shapefile stops being representable rather than merely
// awkward: .shx offsets are signed int32 counts of 16-bit words, so the
// last addressable byte of a .shp is at 2^31 * 2. Refused.
const SHAPEFILE_HARD_MAX_BYTES = 4 * 1024 ** 3;

/** What the plugin declares when it has somewhere to spool to. */
export const SPOOL_CAPABILITIES = Object.freeze({
  nestedColumns: false,
  mixedGeometryTypes: false,
  crs: ['OGC:CRS84', 'EPSG:4326'],
  memoryFactor: 0,
  maxOutputBytes: SHAPEFILE_SIZE_WARN_BYTES,
});

/** What it declares when it does not: the bodies live in the heap. 1.2,
 *  measured -- see test/memory-factor.verify.mjs. */
export const MEMORY_CAPABILITIES = Object.freeze({
  nestedColumns: false,
  mixedGeometryTypes: false,
  crs: ['OGC:CRS84', 'EPSG:4326'],
  memoryFactor: 1.2,
  maxOutputBytes: SHAPEFILE_SIZE_WARN_BYTES,
});

function unionBbox(a, b) {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function geometryBbox(geometry) {
  let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
  (function walk(c) {
    if (typeof c[0] === 'number') {
      if (c[0] < xmin) xmin = c[0];
      if (c[0] > xmax) xmax = c[0];
      if (c[1] < ymin) ymin = c[1];
      if (c[1] > ymax) ymax = c[1];
      return;
    }
    for (const sub of c) walk(sub);
  })(geometry.coordinates);
  return [xmin, ymin, xmax, ymax];
}

/**
 * `FormatPlugin.estimateBytes` for `shapefile` (design doc §3.4's optional
 * third `ctx` argument, added for the item-7 geometry term; pure JS, so
 * the lazy descriptor shares it).
 *
 * A shapefile shape record stores the same float64 coordinate pairs WKB
 * does, so the geometry term is `ctx.avgGeometryBytes` at 1.0, plus 60
 * bytes/row of fixed structure: the 8-byte .shp record header, the
 * polygon record's own header (type + bbox + part counts), and the 8-byte
 * .shx index entry. The .zip this plugin writes is *stored*, not
 * deflated, so none of that is compressed away. Measured against the
 * written archive: 942 B/row for 795 FTW Liechtenstein field boundaries
 * whose WKB is 745 B/row, 11,165 against 10,895 for 400 geoBoundaries
 * CGAZ ADM1, 37,228 against 37,052 for 218 CGAZ ADM0 -- 1.00-1.02x
 * all-in once the dBase record is accounted for. Before item 7 this
 * modelled geometry as a flat 90 bytes/row and reported 166,950 against
 * 748,985 written (FTW), 54,500 against 8,115,740 (ADM0).
 *
 * @param {readonly { name: string, type?: string }[]} schema
 * @param {{ min: number, max: number, estimate: number, exact: boolean }} rows
 * @param {{ avgGeometryBytes?: number|null }} [ctx]
 */
export function estimateShapefileBytes(schema, rows, ctx) {
  // dBase fixed-width records are plain-text digits/chars, no
  // compression: typically *heavier* per row than GeoParquet or even
  // GeoJSON for numeric-heavy schemas. ~40 bytes/column (the generous
  // field widths this plugin declares) + 90 bytes/row of .dbf/.shx/zip
  // structure.
  const perRowProps = schema.length * 40 + 90;
  const perRowGeometry = typeof ctx?.avgGeometryBytes === 'number' ? ctx.avgGeometryBytes * 1.0 + 60 : 0;
  const perRow = perRowProps + perRowGeometry;
  return { min: rows.min * perRow, max: rows.max * perRow, estimate: rows.estimate * perRow, exact: false };
}

const UTF8 = new TextEncoder();

/**
 * @param {{ spool?: (name: string) => Promise<import('./spool.js').Spool>, backend?: 'opfs'|'node'|'memory', capabilities?: object, streaming?: boolean }} [options]
 * @returns {import('@cngeo/extract-core').FormatPlugin}
 */
export function createShapefileFormat(options = {}) {
  const spoolFor = options.spool ?? (options.backend ? spoolFactory(options.backend) : null);
  // Declared conservatively unless the caller told us where the bodies
  // will go. An auto plugin still USES the best backend it can find at
  // `open()`; it just never promises more than the fallback up front --
  // the same rule @cngeo/format-gpkg's unprobed descriptor follows, for
  // the same reason (extract-core reads capabilities before `open()`).
  const capabilities = options.capabilities ?? (spoolFor ? SPOOL_CAPABILITIES : MEMORY_CAPABILITIES);

  return {
    id: 'shapefile',
    extension: 'shp.zip',
    mediaType: 'application/zip',
    streaming: options.streaming ?? capabilities.memoryFactor === 0,
    capabilities,
    estimateBytes: estimateShapefileBytes,
    async open(ctx) {
      // The lon/lat family is one CRS under several names, and `@cngeo/spec`
      // is the one place that knows them all. Testing two literals here
      // refused `WGS84`, `CRS84` and the URN spellings that `download()`'s
      // own gate admits -- and refused them from inside `open()`, after the
      // sink and so after the reader's save dialog, which is precisely what
      // that gate exists to prevent.
      const { CngError, isLonLatCrs } = await import('@cngeo/spec');
      if (!isLonLatCrs(ctx.crs)) {
        throw new CngError(
          `@cngeo/format-shapefile only writes EPSG:4326/OGC:CRS84 (the .prj this plugin writes is fixed WGS84 WKT); got crs "${ctx.crs}".`,
          'FORMAT_CAPABILITY',
          { context: { crs: ctx.crs } },
        );
      }

      const attrColumns = ctx.schema.filter((c) => c.name !== ctx.geometryColumn).map((c) => ({ name: c.name, schemaType: c.type }));
      const { fields, warnings: fieldWarnings } = dbfFields(attrColumns);

      const makeSpool = spoolFor ?? spoolFactory((await probeSpoolBackend()).backend);
      const shpBody = await makeSpool('body.shp');
      const shxBody = await makeSpool('body.shx');
      const dbfBody = await makeSpool('body.dbf');
      const spools = [shpBody, shxBody, dbfBody];

      // Folded by code + field, so a column that needs a warning on every
      // row costs one warning and a count, not one per row (see
      // `createWarningCollector`). Peak memory here has to be bounded by
      // the schema for the rest of this file's streaming to mean anything.
      const warnings = createWarningCollector();
      for (const w of fieldWarnings) warnings.push(w);
      let rows = 0;
      let shapeFamily = null; // set from the first non-null geometry
      let overallBbox = null;
      let shpOffset = 100; // the next record's byte offset within .shp
      let closed = false;

      async function disposeSpools() {
        await Promise.all(spools.map((s) => s.dispose().catch(() => {})));
      }

      async function fail(message, code, context) {
        const { CngError } = await import('@cngeo/spec');
        await disposeSpools();
        throw new CngError(message, code, { context });
      }

      return {
        async writeBatch(batch) {
          for (let i = 0; i < batch.rows; i++) {
            const raw = batch.geometry[i];
            let geom = null;
            if (raw != null) {
              geom = isDecodedGeometry(raw) ? raw : wkbToGeoJson(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
              const family = shapeFamilyOf(geom.type);
              if (shapeFamily === null) shapeFamily = family;
              else if (family !== shapeFamily) {
                await fail(
                  `@cngeo/format-shapefile: a Shapefile has exactly one shape type per file; this result mixes ${shapeFamily} with ${family} geometry, which cannot be written as a single .shp.`,
                  'FORMAT_CAPABILITY',
                  { first: shapeFamily, conflicting: family },
                );
              }
              overallBbox = unionBbox(overallBbox, geometryBbox(geom));
            }

            // A null geometry's record content is a 4-byte shape-type-0
            // record whatever this file's shape type turns out to be, so
            // the fallback here never affects the bytes written.
            const content = buildShapeRecordContent(shapeFamily ? SHAPE_TYPE[shapeFamily] : SHAPE_TYPE.Point, geom);
            rows += 1;
            await shpBody.append(shpRecordHeader(rows, content.length));
            await shpBody.append(content);
            await shxBody.append(shxRecord(shpOffset, content.length));
            shpOffset += 8 + content.length;

            if (shpOffset > SHAPEFILE_HARD_MAX_BYTES) {
              await fail(
                `@cngeo/format-shapefile: this .shp has passed ${SHAPEFILE_HARD_MAX_BYTES} bytes, where a Shapefile stops being addressable at all (.shx stores byte offsets as signed int32 counts of 16-bit words). Use GeoParquet or GeoPackage for a result this large.`,
                'FORMAT_CAPABILITY',
                { bytes: shpOffset, limit: SHAPEFILE_HARD_MAX_BYTES },
              );
            }

            const values = attrColumns.map((c) => batch.columns[c.name]?.[i]);
            await dbfBody.append(dbfRecord(fields, values, warnings));
          }
        },
        async close() {
          closed = true;
          // An all-null-geometry result still needs *a* shape type; Point
          // is the spec's own minimal default.
          const shapeType = shapeFamily ? SHAPE_TYPE[shapeFamily] : SHAPE_TYPE.Point;

          await dbfBody.append(new Uint8Array([DBF_EOF]));
          for (const s of spools) await s.seal();

          const headers = {
            shp: shpHeader(shapeType, 100 + shpBody.size, overallBbox),
            shx: shpHeader(shapeType, 100 + shxBody.size, overallBbox),
            dbf: dbfHeader(fields, rows),
          };

          const totalBytes = 100 + shpBody.size + 100 + shxBody.size + headers.dbf.length + dbfBody.size;
          if (totalBytes > SHAPEFILE_SIZE_WARN_BYTES) {
            warnings.push(/** @type {any} */ ({
              code: 'shapefile-size-ceiling',
              message: `This Shapefile is ${(totalBytes / 1024 ** 3).toFixed(2)} GiB, past the ~2GiB size many Shapefile readers (including older ArcGIS versions) handle reliably. Consider GeoParquet or GeoPackage for this download instead.`,
              context: { bytes: totalBytes },
            }));
          }

          const layerName = ctx.options?.layerName || 'features';
          /** One ZIP entry per component: the header in memory, the body
           *  straight off its spool, and a CRC combined from the two
           *  rather than computed by reading the body a second time. */
          const spooled = (name, header, spool) => ({
            name,
            size: header.length + spool.size,
            crc: crc32Combine(crc32(header), spool.crc, spool.size),
            read: async function* () {
              yield header;
              yield* spool.read();
            },
          });
          const inline = (name, data) => ({ name, size: data.length, crc: crc32(data), read: () => [data] });

          let bytes = 0;
          try {
            for await (const chunk of zipStoredStream([
              spooled(`${layerName}.shp`, headers.shp, shpBody),
              spooled(`${layerName}.shx`, headers.shx, shxBody),
              spooled(`${layerName}.dbf`, headers.dbf, dbfBody),
              inline(`${layerName}.prj`, UTF8.encode(WGS84_ESRI_WKT)),
              inline(`${layerName}.cpg`, UTF8.encode('UTF-8')),
            ])) {
              bytes += chunk.byteLength;
              await ctx.writer.write(chunk);
            }
          } finally {
            await disposeSpools();
          }

          return { rows, bytes, warnings: warnings.list() };
        },
        async abort() {
          if (!closed) await disposeSpools();
        },
        /** Which backend the bodies went to, for tests and for a UI that
         *  wants to say so. Not part of extract-core's contract. */
        get spoolBackend() {
          return shpBody.backend;
        },
      };
    },
  };
}
