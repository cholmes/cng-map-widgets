// @cngeo/extract-core -- the type contracts, as JSDoc typedefs.
//
// Declares no runtime value. See `@cngeo/spec`'s `types.js` for why this
// file exists. Several of these are `@cngeo/spec`'s own vocabulary --
// `FilterSpec`, `Predicate`, `SpatialFilter`, `TimeFilter`,
// `ColumnProjection`, `BboxCovering` -- and are re-exported rather than
// duplicated, since this package already depends on `@cngeo/spec` at
// runtime and the shapes are identical.
//
// `BboxCovering` was briefly declared here instead, on the theory that
// spec's version was a narrower `Area`-era one that never needed the
// `'columns'` and `'native'` kinds. That was wrong in a way worth
// recording: spec's OWN `conditions.js` reads all four kinds, and
// `working-copy.js`'s `queryCopy` hands a covering this package derived
// (`dataset-resolve.js`'s `deriveCovering`, which is what emits
// `'columns'`) straight back into spec's `compileConditions`. Two
// same-named types across that call boundary cannot both be right. One
// definition, in the lower layer.
//
// The rest are read off the code that builds and consumes them:
// `dataset-resolve.js` for `DatasetDescriptor`/`DatasetTable`/the source
// kinds, `partitions.js` for `DatasetPart`/`PartitionKey`/
// `PartitionValueFilter`, `estimate.js` for `Estimate`/`EstimateWarning`,
// `ceiling.js` for `Ceiling`/`FilterRequirement`, `registry.js` for
// `FormatPlugin`/`Engine`, `download.js` for `DownloadHandle`/
// `DownloadResult`/`DownloadRequest`/`OutputRequest`, `sinks.js` for
// `Sink`, and `engine-hyparquet.js` for `FeatureBatch`.

/** @typedef {import('@cngeo/spec').FilterSpec} FilterSpec */
/** @typedef {import('@cngeo/spec').Predicate} Predicate */
/** @typedef {import('@cngeo/spec').SpatialFilter} SpatialFilter */
/** @typedef {import('@cngeo/spec').TimeFilter} TimeFilter */
/** @typedef {import('@cngeo/spec').ColumnProjection} ColumnProjection */
/** @typedef {import('@cngeo/spec').BboxCovering} BboxCovering */

/**
 * One partition key a hive-style or STAC-GeoParquet source is split on.
 *
 * `values`, when declared, is what a `'declared'` enumeration (no listing
 * request at all) needs to build every partition combination; an
 * enumeration that lists real values (`'values'`, `'collection-mirror'`,
 * `'stac-items'`) does not require it.
 * @typedef {{
 *   name: string,
 *   type?: string,
 *   description?: string,
 *   values?: (string|number)[],
 * }} PartitionKey
 */

/**
 * How the real partition values/URLs are learned, since a browser cannot
 * list an object-storage prefix over HTTP (design doc §2.1).
 *
 * `'declared'` needs nothing further (every key already has `values`);
 * `'values'` fetches a small JSON array of tuples; `'collection-mirror'`
 * reads one small parquet file whose rows already describe every part;
 * `'stac-items'` walks a STAC collection's item links (bounded: 8
 * concurrent, 200-item cap); `'bucket-listing'` reads an S3 `ListObjectsV2`
 * XML response directly.
 * @typedef {{
 *   kind: 'declared',
 * } | {
 *   kind: 'values',
 *   url: string,
 * } | {
 *   kind: 'collection-mirror',
 *   url: string,
 * } | {
 *   kind: 'stac-items',
 *   collectionUrl: string,
 * } | {
 *   kind: 'bucket-listing',
 *   endpoint: string,
 *   prefix: string,
 * }} PartitionEnumeration
 */

/**
 * One concrete file of a partitioned or explicit-list dataset.
 *
 * `bbox`/`interval`/`rowCount` are what let the partition-level pruning
 * cascade (`partitionPruneCascade`) rule a whole file out with zero data
 * requests; a part with none of them simply passes that stage. `indexUrl`
 * is this part's own published `cng-pqidx/1.0` sidecar -- `undefined`
 * means "not known, fall back to `source.indexes`/`indexNaming`", an
 * explicit `null` means "there is none, do not look" (see
 * `indexUrlForPart`). `notes` carries informational planning facts (today,
 * only `data-asset-skipped`) that `estimate()` turns into warnings.
 * `rowCount`/`bytes` -- and the numbers inside `keys`/`bbox` -- can arrive
 * as `bigint`, because a derived part carries them verbatim off a decoded
 * parquet row and hyparquet decodes `INT64` that way. One `bigint`
 * anywhere makes `JSON.stringify` throw, and a `typeof v === 'number'`
 * test drops the value silently; coerce with `number|bigint` instead, as
 * `raw.js`'s `toNumber`/`coerceBigInts` do.
 * @typedef {{
 *   url: string|undefined,
 *   keys?: Record<string, string|number|bigint>,
 *   bbox?: import('@cngeo/spec').BBox,
 *   rowCount?: number|bigint,
 *   bytes?: number|bigint,
 *   interval?: [string|null, string|null],
 *   indexUrl?: string|null,
 *   notes?: { code: string, url?: string, assets?: string[] }[],
 * }} DatasetPart
 */

/**
 * An explicit per-partition-key narrowing (`filter.partitions`), the "just
 * year=2024 regardless of what the time filter implies" escape hatch
 * (design doc §2.2). Read against `DatasetPart.keys`; a part with no
 * `keys` at all always passes, since there is nothing to test.
 * @typedef {{ op: 'all' } | { op: 'in', values: (string|number)[] } | { op: 'between', low: string|number, high: string|number }} PartitionValueFilter
 */

/**
 * A single-file parquet source -- the common case (recipe 3a).
 * @typedef {{
 *   kind: 'parquet',
 *   url: string,
 *   indexUrl?: string|null,
 *   indexes?: Record<string, string>,
 *   indexNaming?: string,
 * }} ParquetSource
 */

/**
 * An explicit list of files, with optional per-file metadata supplied by
 * the caller instead of discovered by a footer read (recipe 3d). Each
 * entry's shape is `DatasetPart` minus the parts a caller building this by
 * hand would not normally have (`bytes`, `notes`).
 * @typedef {{
 *   kind: 'parquet-set',
 *   urls: string[],
 *   parts?: Pick<DatasetPart, 'url'|'bbox'|'rowCount'|'interval'|'indexUrl'>[],
 *   indexUrl?: string|null,
 *   indexes?: Record<string, string>,
 *   indexNaming?: string,
 * }} ParquetSetSource
 */

/**
 * A hive-style partitioned source (`year=2024/data.parquet`), derived by
 * `resolveDataset()` from a Portolan collection's `partition:*` fields --
 * never written by hand from a glob (AGENTS.md recipe 3b: a caller cannot
 * read an `s3://` glob from a browser).
 * @typedef {{
 *   kind: 'hive',
 *   scheme: 'hive',
 *   glob?: string,
 *   keys: PartitionKey[],
 *   strategy?: string,
 *   fileCount?: number,
 *   enumeration?: PartitionEnumeration,
 *   parts?: DatasetPart[],
 *   indexUrl?: string|null,
 *   indexes?: Record<string, string>,
 *   indexNaming?: string,
 * }} HivePartitionedSource
 */

/*
 * Two shapes above are looser than they read, and only a HAND-WRITTEN
 * descriptor meets either: an absent `enumeration` is treated as
 * `{ kind: 'declared' }`, and both that path and `'values'` fill their
 * URLs from `glob`, which is optional here -- so a descriptor with no
 * enumeration AND no glob enumerates nothing. `resolveDataset` always
 * sets both; AGENTS.md's standing advice is to derive rather than
 * hand-write one, and this is part of why.
 */

/**
 * A STAC-GeoParquet footprints source: the same hive-style derivation as
 * `HivePartitionedSource`, but each "partition" is a file of STAC Item
 * rows rather than a dataset's own rows (detected from `table:columns`
 * carrying `stac_version` + `assets`; recipe 3c).
 * @typedef {{
 *   kind: 'stac-geoparquet',
 *   glob?: string,
 *   keys: PartitionKey[],
 *   enumeration?: PartitionEnumeration,
 *   parts?: DatasetPart[],
 *   indexUrl?: string|null,
 *   indexes?: Record<string, string>,
 *   indexNaming?: string,
 * }} StacGeoparquetSource
 */

/**
 * A Portolan collection to resolve (`resolveDataset`) into one of the
 * concrete source kinds above. Never reaches an `Engine` -- `resolveDataset`
 * always replaces it first.
 * @typedef {{ kind: 'portolan-collection', url: string }} PortolanCollectionSource
 */

/**
 * Rows a host has already decoded (`engine-memory.js`'s
 * `createMemoryDataset`), read by the memory engine rather than over HTTP.
 *
 * The one source kind that is NOT plain JSON: `rows`/`geometries` are the
 * host's own live arrays, by reference, so a descriptor carrying one cannot
 * travel in a `DownloadRequest`. `rowCount` is what the serializable
 * stand-in carries in their place (what `Estimate.requestDigest` is hashed
 * over).
 * @typedef {{
 *   kind: 'memory',
 *   rows?: readonly Record<string, unknown>[],
 *   geometries?: readonly (object|null)[]|null,
 *   rowCount?: number,
 * }} MemorySource
 */

/**
 * The columns a dataset's table declares, as read off `table:columns` --
 * loose on purpose: `type` is whatever string the publisher wrote
 * (`'string'`, `'geometry'`, `'float32'`, `'struct'`, …), not a closed
 * enum this package validates.
 * @typedef {{ name: string, type?: string, [key: string]: unknown }} DatasetColumn
 */

/**
 * A dataset's table metadata: what `resolveDataset()`/`descriptorFromCollection()`
 * derive from a Portolan collection's GeoParquet/STAC fields, or what a
 * caller declares by hand for a bare `parquet`/`parquet-set` source.
 *
 * `bbox` is the single most valuable field here -- it is what lets row
 * groups be pruned without decoding geometry; omitting `table` entirely (or
 * `bbox` within it) means `{ kind: 'none' }`, a full scan, unless the file
 * carries native GeoParquet 2.0 statistics instead. `timeInterval` is set
 * only when the source declares BOTH a start and end column (STAC items
 * that cover a span, often with a null `datetime`), letting a time filter
 * match by span rather than by instant.
 * @typedef {{
 *   geometryColumn: string,
 *   geometryEncoding: 'WKB',
 *   crs: string,
 *   bbox: BboxCovering,
 *   timeColumn?: string,
 *   timeInterval?: { start: string, end: string },
 *   rowCount?: number,
 *   columns?: DatasetColumn[],
 * }} DatasetTable
 */

/**
 * `cng-dataset/1.0`: a dataset to read, plain JSON, shareable in a
 * `DownloadRequest`. `source.kind === 'portolan-collection'` is the one
 * kind every entry point here resolves away first (`resolveDataset`) --
 * nothing downstream of it ever sees that source left in place.
 * @typedef {{
 *   spec?: 'cng-dataset/1.0',
 *   id: string,
 *   title?: string,
 *   source: ParquetSource | ParquetSetSource | HivePartitionedSource | StacGeoparquetSource | PortolanCollectionSource | MemorySource,
 *   table?: DatasetTable,
 *   attribution?: import('@cngeo/spec').AreaAttribution[],
 *   extra?: unknown,
 * }} DatasetDescriptor
 */

/**
 * `cng-output/1.0`: the format to write and its format-specific options
 * (e.g. `geojson`'s `precision`/`newlineDelimited`/`featureIdColumn`,
 * `geoparquet`'s `compression`/`rowGroupSize`/`rowGroupBytes`/
 * `writeCovering`) -- loose here because each registered format defines
 * its own; see the format's own README for what it reads.
 * @typedef {{
 *   spec?: 'cng-output/1.0',
 *   format: string,
 *   filename?: string,
 *   options?: Record<string, unknown>,
 * }} OutputRequest
 */

/**
 * `cng-request/1.0`: a `DownloadHandle`'s input, serialized -- what
 * `downloadRequest()` takes in place of the four positional arguments
 * `download()` wants. `filter.area` is either an inline `AreaDocument` or
 * `{ ref: 'area' }`, deferring to the `area` argument `downloadRequest()`
 * is also given.
 * @typedef {{
 *   spec?: 'cng-request/1.0',
 *   dataset: DatasetDescriptor,
 *   filter: FilterSpec,
 *   output: OutputRequest,
 *   generator?: string,
 * }} DownloadRequest
 */

/**
 * A destination `download()` writes bytes into. Every sink this package
 * ships (`memorySink`, `blobSink`, `streamSink`, `fileSystemSink`) shares
 * this shape; `maxBytes` is `blobSink`-only (the real cap `effectiveCeiling`
 * reads instead of guessing `blobBytes`), `chunks` is `memorySink`-only,
 * `blob`/`handle` likewise name the one field their own kind adds.
 * @typedef {{
 *   kind: 'memory'|'blob'|'stream'|'filesystem',
 *   open: (meta: { filename?: string, mediaType?: string, estimatedBytes?: number }) => Promise<WritableStreamDefaultWriter<Uint8Array>>,
 *   close: () => Promise<void>,
 *   abort: (reason?: unknown) => Promise<void>,
 *   maxBytes?: number,
 *   chunks?: Uint8Array[],
 *   blob?: Blob,
 *   handle?: unknown,
 * }} Sink
 */

/**
 * Options shared by `estimate()`, `download()` and `queryRows()` -- the
 * read-planning knobs, as opposed to what each of those adds for its own
 * purpose (`download()`'s `sink`/`acceptCeiling`, `estimate()`'s
 * `output`/`outputBytesOverride`/`formatOverride`). `cache`
 * (`createPlanCache()`) is what lets a part listing and a file's footer be
 * paid for once and reused across repeated calls; `coalesce` trades bytes
 * for fewer range requests (AGENTS.md pitfall 9) and is off by default.
 * @typedef {{
 *   fetch?: typeof fetch,
 *   signal?: AbortSignal,
 *   cache?: import('./plan-cache.js').PlanCache,
 *   collectionDocument?: object,
 *   columns?: string[],
 *   coalesce?: boolean|Partial<import('./coalesce.js').CoalescePolicy>,
 *   ceiling?: Partial<Ceiling & { memoryBudget: number }>,
 *   engine?: Engine,
 *   maxConcurrentRequests?: number,
 *   readRetries?: number,
 *   requestTimeoutMs?: number,
 *   noIndex?: boolean,
 *   throughputBytesPerSecond?: number,
 *   largeDownloadBytes?: number,
 *   estimateOverride?: Estimate,
 *   onProgress?: (progress: Record<string, unknown>) => void,
 *   onRows?: (rows: unknown[]) => void,
 *   onPlan?: (plan: unknown) => void,
 *   deliveryOrder?: 'file'|'completion',
 *   waitToContinue?: () => Promise<unknown>,
 *   startCursor?: unknown,
 *   schema?: readonly unknown[],
 *   geometry?: Record<string, unknown>,
 * }} DownloadCoreOptions
 */

/*
 * `deliveryOrder` is the one of those worth a sentence (AGENTS.md pitfall
 * 9). The default, `'file'`, delivers each batch in row-group order, which
 * a file's row order has to be stable for; `'completion'` fires the moment
 * each row group's OWN read finishes, so one slow early group stops
 * holding up scenes already read. `filter.limit` under `'completion'` is
 * honoured by completion order, not file order -- right for a search's
 * scan limit, wrong for a download's page of rows, which is why
 * `download()` and every format writer keep the default.
 */

/**
 * The flat limits `effectiveCeiling()` derives (`ceiling.js`) and
 * `estimate()`/`download()` judge a plan against. `outputBytes` is the one
 * field that is NOT flat across every call -- it is derived per format and
 * sink (module doc of `ceiling.js`); the others are the same for every
 * request unless an override says otherwise.
 * @typedef {{
 *   rows: number,
 *   outputBytes: number,
 *   readBytes: number,
 *   files: number,
 *   blobBytes: number,
 * }} Ceiling
 */

/**
 * A capability a filter needs that this build's default engine/pipeline
 * cannot provide -- `requirementsOf(filter, area)` reads the filter and
 * area for these, not a capability a particular `Engine` lacks. All three
 * are refused today (pitfall 12): `'sql'` (`filter.whereSql`), `'exact-clip'`
 * (`filter.spatial.mode === 'clip'`), `'dissolve'` (an `Area` with
 * `provenance.combine === 'dissolve'`).
 * @typedef {'sql'|'exact-clip'|'dissolve'} FilterRequirement
 */

/**
 * One stage of the pruning cascade, narrated for `Estimate.prune` (design
 * doc §2.6/§2.7: "pruning cascade, in order, each stage reported in the
 * estimate"). `before`/`after` count whatever this stage prunes over
 * (files, row groups, or rows depending on the stage), and `basis` is the
 * short human text explaining why.
 * @typedef {{ stage: string, before: number, after: number, basis: string }} PruneStage
 */

/**
 * One row of columnar output handed to a `FormatPlugin`'s `writeBatch`.
 * `columns` excludes the geometry column (which lives in `geometry`,
 * raw WKB bytes or `null` per row); `queryRows`'s `rowFormat: 'objects'`
 * mode (no format writer ever sets it) takes the alternate `objects` shape
 * instead -- every read column, geometry still undecoded WKB, as the rows
 * came off the engine.
 * @typedef {{
 *   rows: number,
 *   columns: Record<string, unknown[]>,
 *   geometry: (Uint8Array|null)[],
 * } | {
 *   rows: number,
 *   objects: Record<string, unknown>[],
 * }} FeatureBatch
 */

/**
 * What `FormatPlugin.open()` is handed: everything a writer needs to turn
 * batches into bytes. `sourceSchema` is additive (the source files' own
 * flat Parquet schema, so a format that can write nested types keeps a
 * struct a struct); `covering` is the dataset's declared `BboxCovering`,
 * so a format can tell the real covering struct from any struct merely
 * shaped like one.
 * @typedef {{
 *   writer: WritableStreamDefaultWriter<Uint8Array>,
 *   schema: readonly { name: string, type?: string }[],
 *   geometryColumn: string,
 *   crs: string,
 *   options: Record<string, unknown>,
 *   attribution: import('@cngeo/spec').AreaAttribution[],
 *   signal?: AbortSignal,
 *   sourceSchema?: readonly unknown[],
 *   covering?: BboxCovering,
 * }} FormatOpenContext
 */

/**
 * What `FormatPlugin.open()` returns: the per-run writer. `close()`'s
 * `warnings`, when a format has any, become `DownloadResult.formatWarnings`
 * and are emitted as `'warning'` events the same as `Estimate.warnings`.
 * @typedef {{
 *   writeBatch: (batch: FeatureBatch) => Promise<void>,
 *   close: () => Promise<{ rows: number, bytes: number, warnings?: Record<string, unknown>[] }>,
 *   abort: (reason?: unknown) => Promise<void>,
 * }} FormatWriter
 */

/**
 * One registered output format (design doc §3.4). `capabilities.memoryFactor`
 * (read by `ceiling.js`'s `memoryFactorOf`) is bytes of peak memory this
 * format holds per output byte it writes -- 0 for a streaming format that
 * never buffers more than one batch, otherwise a measured constant (the
 * generic default is 3). `capabilities.maxOutputBytes`, when declared, is a
 * limit the FORMAT itself imposes (today only `shapefile`'s 2 GiB), not a
 * memory-derived one.
 * @typedef {{
 *   id: string,
 *   extension: string,
 *   mediaType: string,
 *   streaming: boolean,
 *   capabilities: {
 *     nestedColumns: boolean,
 *     mixedGeometryTypes: boolean,
 *     maxFeatures?: number,
 *     crs: readonly string[],
 *     memoryFactor?: number,
 *     maxOutputBytes?: number,
 *   },
 *   estimateBytes: (schema: readonly { name: string, type?: string }[], rows: import('./bounded.js').Bounded, ctx?: { avgGeometryBytes: number|null, geometryColumn: string }) => import('./bounded.js').Bounded,
 *   open: (ctx: FormatOpenContext) => Promise<FormatWriter>,
 * }} FormatPlugin
 */

/**
 * One registered read engine (design doc §3.4). `capabilities` names which
 * `filter.spatial.mode` values it can evaluate (`['bbox', 'intersects']`
 * for the built-in hyparquet engine; `'clip'` is never in this list yet).
 * `plan()`'s own `plan` field is engine-private -- only that same engine's
 * `run()` reads it.
 * @typedef {{
 *   id: string,
 *   capabilities: readonly string[],
 *   plan: (dataset: DatasetDescriptor, area: import('@cngeo/spec').Area|null, filter: FilterSpec, ctx: Record<string, unknown>) => Promise<{ dataset: DatasetDescriptor, area: import('@cngeo/spec').Area|null, filter: FilterSpec, plan: unknown }>,
 *   run: (enginePlan: { dataset: DatasetDescriptor, area: import('@cngeo/spec').Area|null, filter: FilterSpec, plan: unknown }, onBatch: (batch: FeatureBatch) => Promise<void>, ctx: Record<string, unknown>) => Promise<{ rows: number, readBytes: number, requests: number }>,
 * }} Engine
 */

/**
 * One of the fifteen flat warning codes `Estimate.warnings` carries (the
 * twelve decoded-path codes plus three raw-passthrough-only ones --
 * AGENTS.md pitfalls 9-11). Every code is informational except
 * `degraded-to-bbox` and `share-alike`, which change what a caller should
 * tell the end user; none of them means a wrong answer. Extra per-code
 * fields (`files`, `bytes`, `indexUrl`, `attribution`, …) sit flat beside
 * `code`, never nested under a `context`, so a consumer can switch on
 * `w.code` without special-casing any of them.
 * @typedef {{
 *   code: 'no-covering'|'single-row-group'|'no-statistics'|'degraded-to-bbox'|'antimeridian-split'
 *       |'estimate-wide'|'share-alike'|'large-download'|'slow-download'|'index-unusable'
 *       |'index-partial'|'data-asset-skipped'|'raw-passthrough-unfiltered'|'raw-size-unknown'|'raw-no-pruning',
 *   message?: string,
 *   [key: string]: unknown,
 * }} EstimateWarning
 */

/**
 * What `estimate()`/`finalizeEstimate()` return: a plan, never a read. All
 * byte/row fields are `Bounded` (`{ min, max, estimate, exact }`) except
 * where a count is exact by construction. `metadataSource` says whether the
 * plan was built from footers, a published `cng-pqidx/1.0` index, or both
 * across different parts.
 *
 * Two fields go soft on the raw-passthrough path (`output.format:
 * 'parquet-raw'`), which plans from part metadata and opens no footer at
 * all: `rows` is `null` whenever any selected file declares no row count --
 * an honest "don't know" on the one path whose point is exactness, so do
 * not call `.max`/`.estimate` on it unconditionally -- and `coalesce` and
 * `metadataSource` are both simply absent rather than `null`, so test them
 * with `?.`/`== null`, not `=== null`.
 * @typedef {{
 *   requestDigest: string,
 *   rows: import('./bounded.js').Bounded|null,
 *   readBytes: import('./bounded.js').Bounded,
 *   outputBytes: import('./bounded.js').Bounded,
 *   files: { total: number, selected: number },
 *   rowGroups: { total: number, selected: number },
 *   requests: number,
 *   coalesce?: { wasteBytes: number, requestsWithout: number, [key: string]: unknown }|null,
 *   metadataSource?: 'footer'|'index'|'mixed'|'memory',
 *   prune: PruneStage[],
 *   columns: string[],
 *   warnings: EstimateWarning[],
 *   ceiling: { exceeded: boolean, limits: Ceiling, breaches: string[] },
 *   elapsedMs: number,
 * }} Estimate
 */

/**
 * What `download()`'s handle resolves to on `'done'`. `sink` names which
 * kind of sink actually ran and what it produced -- `chunks`/`blob`/`handle`
 * line up with `Sink.chunks`/`.blob`/`.handle` on whichever kind was used.
 * `truncated` is `true` only when `filter.limit` is what stopped the read,
 * and stays `false` on the raw path however much came back. `rows` is
 * `null` there whenever the estimate's own `rows` was (see `Estimate`).
 * @typedef {{
 *   rows: number|null,
 *   bytes: number,
 *   format: string,
 *   filename: string,
 *   elapsedMs: number,
 *   requests: number,
 *   readBytes: number,
 *   sink: { kind: 'filesystem', handle: unknown } | { kind: 'blob', blob: Blob } | { kind: 'memory', chunks: Uint8Array[] } | { kind: 'stream' },
 *   estimate: Estimate,
 *   truncated: boolean,
 *   attribution: import('@cngeo/spec').AreaAttribution[],
 *   formatWarnings: Record<string, unknown>[],
 * }} DownloadResult
 */

/**
 * The live object `download()` returns, synchronously, before planning has
 * even started (design doc §3.4/§3.5: a handle only created after an
 * `await` could not be cancelled during planning). `result` is a GETTER,
 * not a fixed promise: a ceiling breach rejects it with
 * `CeilingExceededError`, and `acceptCeiling()` installs a fresh promise
 * for the continued run that this same getter returns from then on (a
 * promise captured before the breach stays rejected, as promises must).
 * @typedef {{
 *   id: string,
 *   state: 'planning'|'blocked'|'running'|'paused'|'done'|'cancelled'|'failed',
 *   estimate: Promise<Estimate>,
 *   result: Promise<DownloadResult>,
 *   progress: unknown,
 *   on: (event: string, handler: (payload: unknown) => void) => (() => void),
 *   acceptCeiling: () => Promise<DownloadResult>,
 *   pause: () => void,
 *   resume: () => void,
 *   cancel: (reason?: string|{ reason?: string, keepPartial?: boolean }) => Promise<void>,
 * }} DownloadHandle
 */

export {};
