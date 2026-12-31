# @cngeo/spec

The shared contracts every other `@cngeo` package speaks, plus the pure geo
helpers they all need. **No I/O, no DOM, no dependencies** — `fetch` is never
called from this package, and nothing here knows what a map is.

Three things live here:

1. **The `Area`** — the object a geocoder selection, a GeoJSON upload or a map
   draw tool all produce, and the only thing `@cngeo/extract-core` consumes.
   This is the seam that makes the widgets composable.
2. **The error taxonomy** — one `CngError` class with a stable string `code`.
3. **Pure functions** — bbox math with real antimeridian handling, Visvalingam
   simplification (sync and chunked-async), WKB → GeoJSON, and the name
   normalization the gazetteer index builders use.

`@cngeo/spec` is a separate package for one reason: a page that loads
`geocoder-core` and `extract-core` from a CDN must get **one** `Area`
implementation, not two. See [Why one copy matters](#why-one-copy-matters).

- **Status:** experimental; on npm. See the [root README](../../README.md).
- **Normative design:** [`docs/design/widgets-architecture.md`](../../docs/design/widgets-architecture.md) §1 (`Area`), §2 (descriptor/filter), §3.5 (errors).
- **License:** MIT (code). This package carries no data and imposes no data license.

---

## Install / import

In a page with no build step, point an import map at the source:

```html
<script type="importmap">
{ "imports": { "@cngeo/spec": "/packages/spec/src/index.js" } }
</script>
<script type="module">
  import { buildArea, normalizeName } from '@cngeo/spec';
</script>
```

In Node or a bundler, with this repo as a workspace:

```js
import { buildArea, normalizeName } from '@cngeo/spec';
```

From npm: `npm i @cngeo/spec`, or the CDN form —
`import { buildArea } from 'https://cdn.jsdelivr.net/npm/@cngeo/spec@0.5.0/src/index.js'`.
The module code never changes between those; only the specifier does.

## Size

No build step exists yet, so what crosses the wire is the commented source.

| | files | raw | gzip | gzip, comments stripped | design-doc budget (§4.5) |
|---|---|---|---|---|---|
| `@cngeo/spec` src | 12 | 114.6 KiB | 35.6 KiB | **15.0 KiB** | ≤ 10 KB min+gz |

Measured 2026-12-14 with `cat src/*.js | gzip -9`; the stripped column is the
same with block and line comments removed, which is the closest honest
stand-in for the minified build that §4.5 budgets against. The gap between
columns 4 and 5 is doc comments, which a build would drop.

This package is **over** its budget, by 5.0 KiB. The condition model is why:
`conditions.js` is about 4 KiB stripped and `cql2.js` — the CQL2-Text parser
that reads a publisher's filter into the same vocabulary — about 2.6 KiB, and
both are here rather than in `@cngeo/extract-core` because `@cngeo/maplibre`
has to reach them and does not depend on that package. The design doc's §4.5 amendment carries the
row; the alternative — a copy of the predicate vocabulary per package — is
the thing `@cngeo/spec` exists to prevent.

---

## The `Area`

```js
{
  type: 'Area',
  version: 1,
  id: 'area_m3z8k1a9f2b',        // session-stable, not a global id
  name: 'Contra Costa',
  crs: 'EPSG:4326',              // the only legal value
  bbox: [-122.42, 37.71, -121.55, 38.11],   // SIGNED; west > east means it wraps
  bboxes: [[-122.42, 37.71, -121.55, 38.11]], // COMPUTATIONAL: 1 or 2 normalized boxes
  crossesAntimeridian: false,
  geometry: { type: 'Polygon', coordinates: [ /* what you draw */ ] },
  filterGeometry: { type: 'Polygon', coordinates: [ /* what you filter with */ ] },
  vertexCount: { display: 41, filter: 41 },
  provenance: {
    source: 'geocoder',          // 'geocoder' | 'upload' | 'draw'
    createdAt: '2026-11-12T19:04:11.000Z',
    features: [ /* one AreaFeatureRef per contributing feature */ ],
    combine: 'single',           // 'single' | 'collect' | 'dissolve'
    geometryVariant: 'display-simplified',
    simplification: undefined,   // present iff filterGeometry !== geometry
    attribution: [ /* what the hosting UI MUST show */ ],
    geocoder: { /* or `upload`, or `draw` -- exactly one, matching `source` */ },
  },
}
```

Four things about this object are worth internalizing, because the rest of the
system depends on them:

**Two geometries, on purpose.** `geometry` is what you draw; `filterGeometry`
is what you test rows against. A 90 MB ADM2 coastline is not something to push
through a map style on every selection, and a 200,000-vertex ring makes every
point-in-polygon test expensive. Collapsing them into one field forces a choice
between a slow map and a dishonest download. `filterGeometry: null` means "no
usable polygon" — filtering falls back to `bboxes` alone, and
`@cngeo/extract-core` emits a `degraded-to-bbox` warning on every estimate.

**`bbox` is for people, `bboxes` is for arithmetic.** `bbox` is signed and may
wrap (`west > east`) so it round-trips and reads correctly in a UI.
**Everything that computes — row-group pruning, partition pruning, viewport
ranking — uses `bboxes`,** which is always 1 or 2 boxes each with
`west <= east`.

**Coordinates stay as published,** in `[-180, 180]`, per RFC 7946. No `+360`
unwrapping, so an `Area` drops into geojson.io, GDAL or QGIS unchanged.

**The wire form is a GeoJSON `Feature`.** `toAreaDocument(area)` puts the extras
under namespaced `area:*` properties in `snake_case`; `fromAreaDocument(doc)`
reads them back as `camelCase`. A saved `Area` opens in `ogr2ogr` with zero
translation.

### Building one

```js
import { buildArea, validateArea } from '@cngeo/spec';

const area = buildArea({
  name: 'A square over Liechtenstein',
  geometry: {
    type: 'Polygon',
    coordinates: [[[9.47, 47.05], [9.47, 47.28], [9.64, 47.28], [9.64, 47.05], [9.47, 47.05]]],
  },
  source: 'upload',
  features: [{ featureId: null, name: 'box' }],
});

area.type;                      // 'Area'
area.crs;                       // 'EPSG:4326'
area.bbox;                      // [9.47, 47.05, 9.64, 47.28]
area.bboxes.length;             // 1
area.crossesAntimeridian;       // false
area.vertexCount;               // { display: 5, filter: 5 }
area.filterGeometry === area.geometry;   // true -- under the ceiling, same object
area.provenance.combine;        // 'single'
area.provenance.simplification; // undefined -- nothing was simplified

validateArea(area);             // throws CngError on a malformed Area
```

Points and lines are refused structurally, not quietly dropped:

```js
buildArea({ name: 'p', geometry: { type: 'Point', coordinates: [0, 0] }, source: 'upload', features: [] });
// CngError { code: 'AREA_UNSUPPORTED_GEOMETRY' }
```

### Serializing one

```js
import { toAreaDocument, fromAreaDocument } from '@cngeo/spec';

const doc = toAreaDocument(area);
doc.type;                                          // 'Feature'
doc.properties['area:name'];                       // 'Contra Costa'
doc.properties['area:crs'];                        // 'EPSG:4326'
doc.properties['area:provenance'].geometry_variant;        // 'display-simplified'
doc.properties['area:provenance'].features[0].feature_id;  // 'USA-ADM2-3160769234B82345678'

const back = fromAreaDocument(doc);   // validates on the way in
back.provenance.geometryVariant;      // 'display-simplified'
```

---

## API reference

Every signature below was read off `src/` and exercised by
[`docs/verify-snippets.mjs`](../../docs/verify-snippets.mjs) (`node docs/verify-snippets.mjs spec`).

### `Area`

| export | signature | notes |
|---|---|---|
| `AREA_VERSION` | `1` | The `Area.version` this build writes. |
| `generateAreaId()` | `() => string` | `area_<base36>`; session-stable, **not** a global identifier. |
| `buildArea(input)` | `(input) => Area` | See the options table below. Applies the display ceiling, then the filter ceiling, then fills provenance. |
| `validateArea(area)` | `(unknown) => Area` | Structural check: `type`, `crs`, polygon-only geometry, non-empty `bboxes`. Throws on the first violation. Not a JSON Schema validator. |
| `toAreaDocument(area)` | `(Area) => GeoJSON.Feature` | `camelCase` → `snake_case` under `area:`. |
| `fromAreaDocument(doc)` | `(GeoJSON.Feature) => Area` | Inverse; runs `validateArea`. |

`buildArea(input)` options:

| field | type | default | notes |
|---|---|---|---|
| `name` | `string` | — | Human label. Never used for filtering. |
| `geometry` | `Polygon \| MultiPolygon` | — | Anything else throws `AREA_UNSUPPORTED_GEOMETRY`. |
| `source` | `'geocoder' \| 'upload' \| 'draw'` | — | Lands on `provenance.source`. |
| `features` | `object[]` | — | One `AreaFeatureRef` per contributing feature, in input order. |
| `combine` | `'single' \| 'collect' \| 'dissolve'` | `'single'` | Recorded, not performed — the caller combines. |
| `geometryVariant` | `'full' \| 'display-simplified' \| 'unknown'` | `'unknown'` | Which variant `geometry` holds. |
| `attribution` | `object[]` | `[]` | Copied to `provenance.attribution` verbatim. |
| `provenanceExtra` | `object` | `{}` | Spread into `provenance` — where the `geocoder`/`upload`/`draw` block goes. |
| `filterVertexCeiling` | `number` | `10_000` | Above this, `filterGeometry` is simplified. |
| `displayVertexCeiling` | `number` | `200_000` | Above this, `geometry` is simplified. |
| `areaDeltaMaxRatio` | `number` | `0.05` | Above 5% area change, refuse: `filterGeometry: null`, `degradedToBbox: true`. |
| `areaDeltaWarnRatio` | `number` | `0.01` | **Reserved** — accepted and currently unused; read `provenance.simplification.areaDeltaRatio` yourself. |
| `maxSyncInputVertices` | `number` | `undefined` | Guard: above this, skip the O(m²) search and degrade to bbox immediately. See [the simplification gotcha](#gotchas). |

### bbox + antimeridian

| export | signature | notes |
|---|---|---|
| `bboxOfGeometry(geometry)` | `(Polygon\|MultiPolygon) => BBox` | The naive min/max. For a wrapping geometry this is misleadingly wide — that is the point of the next two. |
| `crossesAntimeridian(geometry)` | `(Polygon\|MultiPolygon) => boolean` | True when the naive bbox spans > 180° **and** no vertex sits within ±20° of longitude 0. Ambiguous cases return `false`: a too-wide bbox over-fetches (a performance bug), a wrongly-split one under-fetches (a correctness bug). |
| `computeBBoxes(geometry)` | `(…) => { bbox, bboxes, crossesAntimeridian }` | The signed bbox, the 1–2 normalized boxes, and the flag. |
| `bboxesIntersect(a, b)` | `(BBox, BBox) => boolean` | Closed intersection. Both boxes must be normalized. |
| `bboxContainsPoint(box, [lon, lat])` | `(BBox, [number, number]) => boolean` | |
| `bboxCenter(box)` | `(BBox) => [number, number]` | |
| `scaleBBox(box, factor)` | `(BBox, number) => BBox` | Scales about the center. Powers the ranking `near` test. |
| `unionBBoxes(boxes)` | `(BBox[]) => BBox` | |

`BBox` is `[west, south, east, north]` in EPSG:4326 degrees.

```js
import { computeBBoxes, crossesAntimeridian, bboxOfGeometry } from '@cngeo/spec';

const fiji = {
  type: 'MultiPolygon',
  coordinates: [
    [[[177.3, -17.8], [177.9, -17.8], [177.9, -17.2], [177.3, -17.2], [177.3, -17.8]]],
    [[[-179.9, -19.2], [-178.2, -19.2], [-178.2, -16.1], [-179.9, -16.1], [-179.9, -19.2]]],
  ],
};

crossesAntimeridian(fiji);                        // true
bboxOfGeometry(fiji);                             // spans 357 degrees -- useless for pruning
const { bbox, bboxes } = computeBBoxes(fiji);
bbox;        // [177.3, -19.2, -178.2, -16.1]  -- signed, west > east
bboxes;      // two normalized boxes, each west <= east
```

### Name normalization

| export | signature | notes |
|---|---|---|
| `normalizeName(input)` | `(string) => string` | NFD → strip `\p{M}` → lowercase → drop everything outside `[\p{L}\p{N} '-]` → collapse whitespace → trim. |

This **must** agree with the index builder's `name_norm` column, or the
geocoder's binary search over a sorted index silently misses rows. Overriding
`GeocoderOptions.normalize` without rebuilding the index breaks the sort
guarantee.

```js
normalizeName('Zürich');              // 'zurich'
normalizeName('  Côte d’Ivoire ');    // 'cote divoire'
normalizeName('Saint-Denis  (Réunion)'); // 'saint-denis reunion'
normalizeName('東京都');               // '東京都' -- non-Latin scripts survive untouched
```

### Simplification

| export | signature | notes |
|---|---|---|
| `simplifyToVertexCeiling(geometry, opts)` | `(…) => SimplifyResult` | Binary-searches an area tolerance over `[1e-7, 1]`, ≤ 20 passes, taking the largest tolerance that lands under `vertexCeiling`. **O(m²) per pass.** |
| `simplifyToVertexCeilingAsync(geometry, opts)` | `(…) => Promise<SimplifyResult>` | Same contract, O(m log m) via a min-heap, yields to the event loop between chunks. Safe on raw full-resolution geometry. `maxIterations` defaults to 12 (vs 20). |
| `visvalingamRing(ring, areaTolerance)` | `(number[][], number) => number[][]` | One closed ring, fixed tolerance. |
| `visvalingamRingAsync(ring, areaTolerance, opts?)` | `(…) => Promise<number[][]>` | `opts`: `{ chunkOps = 4000, yieldBudgetMs = 8, signal }`. |
| `ringArea(ring)` | `(number[][]) => number` | Unsigned shoelace area, deg². |
| `vertexCount(geometry)` | `(Polygon\|MultiPolygon) => number` | Counts every ring's points, closing duplicate included. |
| `totalArea(geometry)` | `(Polygon\|MultiPolygon) => number` | Sum of ring areas, deg². |
| `MAX_SYNC_SIMPLIFY_VERTICES` | `1500` | The largest input the sync search stays under ~100 ms on. |

`SimplifyResult` is `{ geometry, method: 'visvalingam'|'none'|'bbox', toleranceDeg,
inputVertices, outputVertices, areaDeltaRatio, degradedToBbox }`.
`toleranceDeg` is a *triangle-area* tolerance in deg², not a distance —
Visvalingam is area-based; the field name follows the design doc.

```js
import { simplifyToVertexCeiling, simplifyToVertexCeilingAsync, vertexCount } from '@cngeo/spec';

const ring = [];
for (let i = 0; i <= 1200; i++) {
  const t = (i / 1200) * 2 * Math.PI;
  ring.push([10 + Math.cos(t), 45 + Math.sin(t)]);
}
const circle = { type: 'Polygon', coordinates: [ring] };
vertexCount(circle);                                   // 1201

const r = simplifyToVertexCeiling(circle, { vertexCeiling: 200 });
r.method;            // 'visvalingam'
r.outputVertices;    // 14   -- it stops at the largest tolerance under the ceiling
r.areaDeltaRatio;    // 0.0458 -- a circle is Visvalingam's worst case
r.degradedToBbox;    // false  -- still inside the 5% areaDeltaMaxRatio

// The guard refuses to run the O(m^2) search on a big input at all:
simplifyToVertexCeiling(circle, { vertexCeiling: 200, maxSyncInputVertices: 1000 });
// { method: 'bbox', degradedToBbox: true, ... }

// The async version is safe on any size.
(await simplifyToVertexCeilingAsync(circle, { vertexCeiling: 200 })).method;  // 'visvalingam'
```

### WKB

| export | signature | notes |
|---|---|---|
| `wkbToGeoJson(buf)` | `(Uint8Array\|ArrayBuffer) => Polygon\|MultiPolygon` | **Polygon (3) and MultiPolygon (6) only.** Any other type throws. No Z/M, no EWKB/SRID. |
| `wkbToGeoJsonAsync(buf, opts?)` | `(…) => Promise<Polygon\|MultiPolygon>` | Same, yielding every `chunkPoints` (50,000) / `chunkPolygons` (20). `opts.signal` is checked between chunks. |

```js
wkbToGeoJson(polygonBytes);   // { type: 'Polygon', coordinates: [...] }
wkbToGeoJson(pointBytes);     // throws: 'unsupported geometry type 1'
```

If you need Point/MultiPoint, `@cngeo/extract-core` exports
`decodeWkbGeometry` — a decorator over this one. Folding that back in here is a
known follow-up.

### Cooperative yielding

| export | signature | notes |
|---|---|---|
| `yieldToMain()` | `() => Promise<void>` | `scheduler.yield()` where available (Chrome 115+), else `setTimeout(0)`. |
| `forEachChunked(items, fn, opts?)` | `(…) => Promise<void>` | Yields every `opts.chunkSize` (500) items; `opts.signal` aborts. |

### Layers

A `LayerSpec` (`cng-layer/1.0`) is plain JSON describing one thing a map can
show. `@cngeo/stac` produces them; `@cngeo/maplibre`'s `LayerManager` draws them.

| export | notes |
|---|---|
| `LAYER_SPEC` | `'cng-layer/1.0'`. |
| `LAYER_KINDS` | `['pmtiles-vector','cog','scenes','geojson','iceberg','timeline','table','unsupported']`, frozen. |
| `RENDERABLE_KINDS` | The kinds a renderer *may* be registered for: all but `table` and `unsupported`. `@cngeo/maplibre` ships renderers for `pmtiles-vector`, `geojson`, `cog`, `iceberg` and `timeline`, and none for `scenes`, so `add()` refuses a `scenes` spec there too, with `LAYER_UNSUPPORTED`. |
| `validateLayerSpec(spec)` | Returns a normalised copy (`title` defaults to `id`, `attribution` to `[]`) or throws `LAYER_INVALID` with `context.field`. |
| `layerSlug(id)` | The id reduced to `[A-Za-z0-9_-]`, for use inside MapLibre layer ids. |

```js
import { validateLayerSpec } from '@cngeo/spec';

const layer = validateLayerSpec({
  spec: 'cng-layer/1.0',
  id: 'damage-sites',
  kind: 'pmtiles-vector',
  source: {
    url: 'https://example.org/damage-sites.pmtiles',
    layers: ['damage-sites'],                              // vector layer names in the archive
    style: { url: 'https://example.org/styles/default.json' },   // optional MapLibre style
  },
  bbox: [-175.19, -21.39, -174.93, -21.12],
});
layer.title;        // 'damage-sites' -- defaulted from id
layer.attribution;  // []
```

`source` by kind:

| kind | `source` |
|---|---|
| `pmtiles-vector` | `{ url, layers: string[], style?: { url } }` |
| `cog` | `{ url }` |
| `geojson` | `{ data }` (a GeoJSON object) or `{ url }` |
| `scenes` | `{ collectionUrl, items: { kind: 'parquet', url } \| { kind: 'partitioned' }, displayAsset? }` |
| `iceberg` | `{ url, snapshotId?, geometryColumn?, fields?, maxFeatures?, followView?, rowCount?, tableId? }`, or `{ local: true, ref, … }` for a dropped table |
| `table` | `{ url }` — parquet with no geometry; described, not drawn |
| `unsupported` | `{ reason, assetTypes }` — recognised but not drawable; says why |
| `timeline` | defined by `@cngeo/timeline` |

Every URL must be absolute `http(s)`: the `source` URLs above, `thumbnail`,
and each `attribution[].url` (they end up in an `<img src>` and an `href`).
`bbox` is `[w, s, e, n]` with `w <= e`.

An `iceberg` spec's `url` is the table's `metadata.json`: that one file names
every snapshot, schema and manifest, so one URL is the whole table. The rest
of its `source` is what to read of it, and all of it is optional — a bare
`{ url }` draws the current snapshot's first `maxFeatures` features.

`snapshotId` is a **string** of digits, not a number. Iceberg ids are 64-bit,
and `2423705212070091269` does not survive a JSON round trip as a double; a
number is accepted only when it is an exact integer, and a non-digit string
(`'latest'`) is refused rather than quietly ignored, because being shown the
wrong commit is worse than being told the id is wrong.

A table a user **dropped** on the page is read from `File` objects the page
holds, so there is no URL and no spec to share: `{ local: true, ref }` names
the table instead, and `@cngeo/maplibre`'s `provideIcebergTable(ref, table)`
is what the renderer looks the ref up in. Saving such a stack and reloading it
gives a layer whose ref is gone, which the renderer reports as an error rather
than drawing nothing — the honest answer for a layer that only ever existed in
one tab.

### The condition model

A reader's query as editable rows — `{ column, op, value, kind }` — and its
compilation into the `FilterSpec` vocabulary `@cngeo/extract-core` executes.
This is portolan-browser's GeoParquet/Iceberg query builder, moved here so
that a query panel, a scene search and a layer's saved default-selection rule
mean the same thing by a filter. No DOM, no I/O.

```js
import {
  columnsFromParquetSchema, filterableColumns,
  addCondition, retargetCondition, patchCondition,
  validateConditions, compileConditions, filterFromConditions,
} from '@cngeo/spec';

// Type a file's columns from its footer. GeoParquet 1.x geometry is plain
// WKB in a BYTE_ARRAY, so the geometry column is named, not guessed.
const columns = filterableColumns(columnsFromParquetSchema(metadata, { geometryColumn: 'geometry' }));
// [{ name: 'confidence', type: 'float32', kind: 'number' }, ...]

let conditions = addCondition([], columns);                      // one row, first column
conditions = patchCondition(conditions, 0, { op: 'gte', value: '98' });

validateConditions(conditions);        // null, or { index, reason: 'invalidNumber' | ... }
compileConditions(conditions).where;   // [{ col: 'confidence', op: '>=', value: 98 }]

// Everything a query needs, in one object:
const { filter, area, warnings, unsupported } = filterFromConditions(conditions, {
  bbox: covering,        // the dataset's bbox covering; `is within box` needs it
  geometryColumn: 'geometry',
  limit: 200,
  base: savedSelectionRule,   // its own `where` is kept, and these AND onto it
});
```

| export | notes |
|---|---|
| `OPERATORS` / `OPERATORS_BY_KIND` | The operator vocabulary, keyed by itself so a localized view can use the key as a locale key. Kinds: `text`, `number`, `date`, `boolean`, `geometry`. |
| `columnKind(type)` | A type label → a kind, or `other` for what no box filter can compare (a geometry in another CRS, a geography, a struct, a list, binary). Reads Iceberg names (`long`, `decimal(9,2)`, `timestamptz`) and the Arrow spellings a STAC `table:columns` carries (`int64`, `timestamp[us, tz=UTC]`). |
| `columnsFromParquetSchema(metadata, { geometryColumn? })` / `columnsFromTableColumns(list)` | `{ name, type, kind }[]` from a parquet footer or a STAC `table:columns` (repeats collapsed). |
| `isLonLatCrs(value)` / `LON_LAT_CRS` | The one lon/lat vocabulary this project shares: `'OGC:CRS84'`, `'CRS84'`, `'EPSG:4326'`, `'WGS84'`, the OGC/EPSG URNs, and an ABSENT value (GeoParquet asserts lon/lat for a geometry column with no `crs` key). An explicit `null`, `'SRID:0'` and any projected code are **not** lon/lat. `columnKind` reads it out of a type label; `@cngeo/extract-core` reads it out of a dataset's declared `table.crs` to decide what a format writer may be handed. |
| `filterableColumns(fields)` / `sridGeometryColumns(fields)` | The columns to offer; and the geometry columns nothing can place, by name, for a warning. |
| `newCondition`, `addCondition`, `removeCondition`, `patchCondition`, `retargetCondition`, `columnsForCondition` | Pure list editing. `retargetCondition` keeps the operator and value when the new column takes them; `columnsForCondition` keeps offering a column this snapshot no longer has, so a row still says what it reads. |
| `isCompleteCondition` / `completeConditions` / `needsValue` | A row in progress is left out of a run. A null check needs no value. |
| `validateConditions(conditions)` | `{ index, reason }` or null. Reasons: `CONDITION_ERROR_NUMBER` (`'invalidNumber'`), `CONDITION_ERROR_DATE`, `CONDITION_ERROR_BBOX`. `index` counts complete rows. |
| `compileConditions(conditions, options?)` | `{ where, area, spatial, warnings, unsupported }`. See the table below. |
| `filterFromConditions(conditions, options?)` | `{ filter, area, warnings, unsupported }` — a complete `FilterSpec` for `queryRows` / `estimate` / `download`. |
| `conditionToPredicate`, `whereFromConditions`, `conditionColumns`, `conditionsKey`, `parseBbox` | The pieces. `conditionsKey` identifies a query (row ids excluded), for a cache or a saved rule. |
| `describeCondition` / `describeConditions` | One query in English, for a status line or a layer subtitle. A localized host builds its own from `op`. |

**What each operator becomes.** Eleven of thirteen are exact: `eq`/`ne`/`gt`/
`gte`/`lt`/`lte` are `=`/`!=`/`<`/`<=`/`>`/`>=` (SQL's null rule included — no
comparison matches a null, not even `is not`); `isNull`/`notNull` are
`is_null`/`is_not_null` on a column of any kind; `starts` is `ilike`
`value%`; `within` is four comparisons on the bbox covering, which is exact
because a geometry lies inside an axis-aligned box exactly when its bounding
box does; `intersects` becomes the `area` + `spatial.mode: 'intersects'` the
engine already answers with a bbox prune and an exact edge test.

Two differ from the SQL the browser used to generate, and are reported in
`warnings` so a view can say so:

- `contains` and `starts` are `ilike` `%value%` and `value%`, so a `%` or `_`
  in the value is a **wildcard** (code `like-wildcards`, raised by both).
  `Predicate`'s LIKE has no escape, and adding one would mean a new operator
  in a vocabulary `prune.js`, a Python reader and every serialized
  `FilterSpec` have to agree on.
- a number past the exactly-representable integer range is rounded (code
  `number-precision`), because `ScalarValue` is `string|number|boolean|null`:
  a `FilterSpec` is embedded in a shareable `DownloadRequest` and must
  survive `JSON.stringify`. The test asks the parsed value, not its spelling,
  so `9007199254740993.0` and `+9007199254740993` warn exactly as the bare
  digits do. A caller that needs exactness can put a `BigInt` into the
  compiled `where` — both the evaluator and the row-group pruner compare
  BigInts exactly.

And one has no predicate: `geoContains` ("the geometry contains this box") is
a containment test on decoded geometry, which neither `Predicate` nor
`SpatialFilter` offers. It is listed in `unsupported` (`reason:
'no-predicate'`) rather than approximated — a bbox-level answer would be
wrong, not merely loose, for any concave shape. The other reasons are
`no-bbox-covering`, `not-the-geometry-column` and `one-area-per-filter`.

### CQL2-Text

The same predicate vocabulary, read from the filter language STAC writes in.
A publisher's default selection for a mosaic
([stac-mosaic](https://github.com/cholmes/stac-mosaic)'s `mosaic:default.filter`)
is CQL2-Text; so is a `filter` in an Item Search request. This parses the
subset the extension requires into the `Predicate` rows `compileConditions`
produces, so a published rule and a reader's own conditions are one model and
compose:

```js
import { parseCql2Text, filterFromConditions } from '@cngeo/spec';

const rule = parseCql2Text("eo:cloud_cover < 20 AND datetime >= TIMESTAMP('2024-01-01T00:00:00Z')");
rule.ok;           // true
rule.where;        // [{ col: 'eo:cloud_cover', op: '<', value: 20 },
                   //  { col: 'datetime', op: '>=', value: Date(2024-01-01) }]
rule.conditions;   // the same rule as editable rows, or null when it is not a flat AND
rule.columns;      // ['eo:cloud_cover', 'datetime'] -- what the file must hold

// The publisher's rule as the base, the reader's conditions ANDed onto it.
filterFromConditions(readerConditions, { columns, base: { where: rule.where } });
```

- The subset is the one the extension requires: `AND`, `OR`, `NOT`,
  parentheses, `=`, `<>`/`!=`, `<`, `<=`, `>`, `>=`, `IS [NOT] NULL`, `IN`,
  `BETWEEN`, `LIKE`, and `DATE(...)`/`TIMESTAMP(...)` literals, over a
  property on the left and a literal on the right. Property names may be
  quoted (`"eo:cloud_cover"`) and may contain colons unquoted. A date
  literal becomes a real `Date`, which is what hyparquet decodes a timestamp
  column to and what `compareScalar` compares.
- Anything outside it is **refused, with a reason and an offset**, never
  approximated: `CQL2_REFUSALS.SPATIAL` (`S_INTERSECTS` and the rest),
  `.TEMPORAL` (`T_AFTER`), `.ARITHMETIC`, `.ARRAY`, `.FUNCTION`,
  `.PROPERTY_TO_PROPERTY`, `.NOT_A_LITERAL`, `.SYNTAX`, `.EMPTY`,
  `.TRAILING`, and `.UNSUPPORTED_LANG` for a rule whose `filter-lang` names a
  language this parser does not read — a different thing for a host to say,
  and a different thing for a publisher to fix, from "it uses a function the
  subset excludes". A refusal is a published rule this client cannot honour, and
  a caller that draws the data anyway is drawing something other than what
  the publisher selected — so `ok: false` is worth showing, not swallowing.
- `NOT` parses, and warns `not-null-logic`: SQL's three-valued logic and this
  evaluator's two-valued one differ on `NOT (a = 1)` where `a` is null. The
  divergence is the extension's own known issue; the warning says where it
  can bite.
- `describeWhere(where)` renders a compiled rule as one line of English, for
  a panel that has to say what a reader is looking at.

### Errors

| export | notes |
|---|---|
| `CngError` | `new CngError(message, code, { retryable?, context?, cause? })`. Fields: `.code`, `.retryable`, `.context`. Extends `Error`. |
| `CancelledError` | `code: 'CANCELLED'`. |
| `CeilingExceededError` | `code: 'CEILING_EXCEEDED'`. |
| `isCngError(e)` | `(unknown) => boolean`. |

**The `code` is the API. Messages are for humans and may be reworded; codes may
not.** `retryable` defaults to `true` for `INDEX_FETCH_FAILED`,
`DATASET_UNRESOLVED`, `SINK_PERMISSION_DENIED`, `NETWORK`,
`FORMAT_LOAD_FAILED`, `DECK_LOAD_FAILED`, `LAYER_LOAD_FAILED`,
`FORMAT_WORKER_TIMEOUT`, `ICEBERG_READ_FAILED` and `ICEBERG_FETCH_FAILED`,
and `false` otherwise.

Two codes belong to a format plugin's own scratch storage and its own
worker, and today only `@cngeo/format-gpkg`'s OPFS writer raises either:
`FORMAT_QUOTA_EXCEEDED` -- the browser's storage quota ran out mid-write,
which no `Ceiling` can predict, since a streaming format's "unbounded" is
about the package's memory and not the browser's disk (the half-written
file is deleted first; offer `geojson` or `parquet-raw`); and
`FORMAT_WORKER_TIMEOUT` -- the plugin's worker stopped answering, with
`context.step` naming the protocol stage. The usual cause of the second is
the browser killing a worker under memory pressure, which fires no
`error` event at all in Chromium, so a deadline is the only way to notice
it; it is retryable because a retry spawns a fresh worker.

Three codes belong to layers: `LAYER_INVALID` — a `LayerSpec` failed
validation (`context.field`), or its id is already in the stack
(`context.reason: 'duplicate'`); `LAYER_UNSUPPORTED` — nothing can draw this
kind of layer here; `LAYER_LOAD_FAILED` — a layer's style, tiles or
collection document could not be fetched; retry.

One belongs to `@cngeo/stac`'s imagery search: `SCENE_ASSETS_UNAVAILABLE` —
a found scene's files could not be worked out (its row carries no assets,
and its own STAC item could not be read, or names no such asset).
`context.scene` is the scene's id. Not retryable.

One belongs to its catalog search: `CATALOG_INDEX_INVALID` — the URL is not
a collections index: a catalog with no parquet link of `rel: "data"`, or a
parquet file with no `id` or `href` column (`context.missing`). Not retryable.

Nine belong to `@cngeo/stac`'s Iceberg reader, and are documented with it
([`@cngeo/stac`](../stac/README.md#error-codes)): `ICEBERG_INVALID_URL`,
`ICEBERG_NOT_A_TABLE`, `ICEBERG_METADATA_NOT_FOUND`, `ICEBERG_FETCH_FAILED`
(retryable), `ICEBERG_READ_FAILED` (retryable), `ICEBERG_NO_GEOMETRY`,
`ICEBERG_CRS_UNSUPPORTED`, `ICEBERG_LOCAL_PATHS` and
`ICEBERG_READER_UNAVAILABLE`.

One belongs to `@cngeo/timeline`: `TIMELINE_INVALID` — a chunk list, a chunk
descriptor, a bucket key or a data file's own timeline declaration that
cannot be used (`context` names it). Not retryable. A chunk that is fine and
will not *load* is `LAYER_LOAD_FAILED`.

Two codes belong to `@cngeo/maplibre`'s deck.gl loader
(`packages/maplibre/src/deck-loader.js`): `DECK_LOAD_FAILED` — the deck.gl
bundle could not be fetched; retry — and `DECK_MODULES_INVALID` — the deck.gl
modules are missing a required export (`context.missing`), or
`setDeckModules()` was called after loading began
(`context.reason: 'already-loading'`); not retryable.

```js
import { CngError, isCngError } from '@cngeo/spec';

const err = new CngError('Only EPSG:4326 (lon/lat) data is supported.', 'AREA_INVALID_CRS', {
  context: { crs: 'EPSG:3857' },
});
err.code;        // 'AREA_INVALID_CRS'
err.retryable;   // false
err.context.crs; // 'EPSG:3857'
isCngError(err);           // true
err instanceof Error;       // true
new CngError('x', 'INDEX_FETCH_FAILED').retryable;  // true
```

The full code table, with what a UI should say for each, is in
[`@cngeo/extract-core`'s README](../extract-core/README.md#error-codes) —
it is the package that can throw most of them.

### Misc

| export | notes |
|---|---|
| `VERSION` | `'0.5.0'`. |

---

## Why one copy matters

`@cngeo/spec` registers itself on `globalThis[Symbol.for('cng.spec')]` at import
time. A second, *different* version logs one loud warning and defers to the
first:

```
@cngeo/spec: multiple versions loaded on this page (0.1.0 and 0.2.0).
instanceof checks and Area validation may diverge; the first-loaded version wins.
```

This exists because `instanceof CngError` and `validateArea` only behave if
there is one `spec` module on the page. In a zero-build page, the way to
guarantee that is to have every `@cngeo` package import the **same URL** — which
is why the packaging design externalizes dependencies to pinned absolute URLs
rather than inlining them. If you see that warning, two packages disagree about
which `spec` to load; fix it with one import-map line.

## Gotchas

**Simplification is O(m²) in the synchronous path.** `simplifyToVertexCeiling`
runs up to 20 Visvalingam passes, and at least one of them (the highest
tolerance tried) strips the ring to its minimum regardless of your ceiling — so
cost is driven by *input* size, not by how close the input already is to the
ceiling. Measured against this implementation: 1,000 vertices ≈ 38 ms, 5,000
≈ 921 ms, 10,000 ≈ 3,852 ms. There is no "a little over the ceiling is cheap"
regime. Canada's ADM0 mainland ring alone is ~195,000 points, which is where
this came from: it hung the browser for ~24 s before the guard existed. Either
pass `maxSyncInputVertices: MAX_SYNC_SIMPLIFY_VERTICES` and accept a bbox
degradation, or use `simplifyToVertexCeilingAsync`.

**`filterGeometry: null` is a real state, not an error.** It means the filter
geometry could not be produced within `areaDeltaMaxRatio`. Consumers must handle
it: `@cngeo/extract-core` falls back to `bboxes` and warns. If you write your
own consumer and dereference `area.filterGeometry.coordinates`, you will crash
on exactly the big countries your users search for first.

**`bbox` can have `west > east`.** Anything that does `east - west` on
`Area.bbox` is wrong for Fiji and Russia. Use `bboxes`.

**`wkbToGeoJson` only knows polygons.** By design — the gazetteer boundary
files publish nothing else. A point dataset needs
`@cngeo/extract-core`'s `decodeWkbGeometry`.

**`validateArea` is a shape check, not a schema.** It will accept an `Area`
with a nonsensical `provenance`. The JSON Schemas the design doc promises
(§2.9, for the Python QGIS consumer) are not written yet.

**Attribution keys are not normalized here.** `buildArea` copies
`attribution` through verbatim, so an entry that came from an index manifest
keeps its `snake_case` (`share_alike`) while one built by
`@cngeo/extract-core`'s collection resolver uses `camelCase` (`shareAlike`).
Read both until that is unified. See the
[root README's known issues](../../README.md#known-issues).

## Tests

```
node --test packages/spec/test/*.test.js
```

6 files covering `Area` construction/validation/round-trip, bbox and
antimeridian detection, normalization, sync and async simplification, and WKB
decoding.
