# @cngeo/timeline

A histogram timeline over **time-chunked map data**: the arithmetic of days
and months, the rules for a set of chunks, an orchestrator that runs them, a
playback clock, and a canvas component. No map library.

Plain ESM + JSDoc. No build step. It imports only `@cngeo/spec`.

## Install / import

```html
<script type="importmap">
{
  "imports": {
    "@cngeo/spec":      "https://cdn.jsdelivr.net/npm/@cngeo/spec@0.6.0/src/index.js",
    "@cngeo/timeline":  "https://cdn.jsdelivr.net/npm/@cngeo/timeline@0.6.0/src/index.js"
  }
}
</script>
```

From npm: `npm i @cngeo/timeline`. On a MapLibre map you do not import it
yourself: [`@cngeo/maplibre`](../maplibre/README.md) loads it, by this bare
specifier, the first time a timeline layer is added — so the page's import
map needs the line above even though no code of yours names it.

Extracted and generalised from
[firms-catalog](https://github.com/portolan-mirrors/firms-catalog)'s FIRMS
explorer, whose chunks were calendar years. Here a chunk is any span: a year
of days, a month of days, a rolling week, a whole record by month.

For the MapLibre side — PMTiles chunks drawn with deck.gl, and a
`TimelineControl` — see [`@cngeo/maplibre`](../maplibre/README.md).

## The idea in five lines

1. Data over time is published as **chunks**: files that each cover a span.
2. A **chunk descriptor** says where one is and what it covers.
3. The **axis** is the union of the chunks. What is not loaded is a **gap**,
   shown as not loaded — never as zero.
4. What is **loaded follows the view**; what **draws follows the selection**.
5. Where chunks overlap, each bucket has one **owner**.

## Chunks

```js
import { chunksFromTemplate, validateChunks } from '@cngeo/timeline';

// A chunk a year, for a record that began in November 2000 and runs to today.
const years = chunksFromTemplate({
  template: 'https://example.org/fires/year={YYYY}/fire-{YYYY}.pmtiles',
  period: 'year',            // 'year' | 'month' | 'week' | 'day' | { days: n }
  start: '2000-11-01',
});

// Or written out. `start` and `end` are days, inclusive. `unit` is the size
// of the buckets INSIDE the chunk -- nothing to do with how long it is.
const chunks = validateChunks([
  ...years,
  { id: 'latest', start: '20261118', end: '20261125', url: 'https://example.org/fires/latest.pmtiles', priority: 1 },
  { id: 'alltime', start: '20001101', end: '20261125', unit: 'month', url: 'https://example.org/fires/alltime.pmtiles' },
]);
```

A descriptor is `{ id, start, end, unit: 'day'|'month', format, url, priority? }`.
`priority` decides who owns a bucket two chunks share: a rolling week rebuilt
hourly should outrank the year that holds a staler copy of the same days. A
tie goes to the narrower chunk.

`chunksFromStac()` in [`@cngeo/stac`](../stac/README.md) builds the same list
from a STAC collection's items.

## The rules, as functions

All pure; none opens a file.

| | |
|---|---|
| `axisFor(chunks, unit)` | The union of the chunks of one unit: `{ unit, min, max }`. |
| `gapsIn(loaded, axis)` | What no loaded chunk covers, as bucket-index ranges. |
| `ownerOf(chunks, key)` | Which chunk a bucket's numbers come from. |
| `ownedRanges(chunks, chunk, from, to)` | The buckets of a range a chunk owns, as runs. |
| `forView(chunks, { from, to }, { cap })` | Which chunks a view needs loaded, and at which unit. |
| `forSelection(chunks, { from, to }, unit)` | Every chunk that owns part of a selection. |

`forView` picks the finest unit whose chunks can show the window within `cap`
(default 3) — unless a coarser unit would show a whole bucket (32 days) more
of it. A six-year view is not a wider daily view; it is what a monthly
overview chunk is for. Less than a bucket more is only the unfinished part of
the overview's last month — it runs to the 30th where the daily data ends
today — and is no reason to give up days. With no coarser chunk, the `cap` chunks nearest the middle load
and the rest reads as not loaded.

A chunk wholly inside another's span (the rolling week) is an **overlay**, and
the cap counts overlays apart from the big ones they sit on: at most `cap` of
them load, the ones nearest the middle of the window. Apart, not exempt — one
wide chunk makes every narrower chunk of its unit an overlay, so a day-unit
overview over a year of daily files would otherwise load all 367 of them.
**`forView` therefore never returns more than `2 × cap` chunks.** A bucket
whose overlay did not load is drawn from the chunk that contains it:
`ownerOf`, `gapsIn` and the orchestrator all read what is *loaded*, and the
container has the data — so it is neither a gap nor a blank. (A chunk the
*selection* draws from is loaded regardless, up to the orchestrator's
`selectionCap`.)

A chunk's reach is measured in its own **buckets**, not in the days it
declares: a month-unit chunk that ends on the 17th still owns the whole of
that month, and a view of the 18th–30th loads it. `axisFor`, `covers`,
`ownerOf`, `forView` and `forSelection` all agree about that. The
coarser-unit rule above is the one place that counts declared days, on
purpose.

## The orchestrator

```js
import { createChunkSet } from '@cngeo/timeline';

const set = createChunkSet({ chunks, formats: { pmtiles: myFormat }, cap: 3 });
set.on('change', (state) => { /* axis, gaps, loaded, drawing, histogram, … */ });
set.setView({ from: '20260817', to: '20261125' });        // day keys
set.setSelection({ from: '20261120', to: '20261125' });
set.setViewport(mapBounds);                                // handed to each mount's histogram()
```

`state`: `{ unit, axis, gaps, loaded, drawing, outgoing, pending, failed,
histogram, partial, view, selection }`.

- **Loaded follows the view.** Chunks are added as the view reaches them —
  at most every 150 ms while a gesture is in flight (`setView(w, { dragging:
  true })`), never more than twice the cap held for the view (the chunks a
  selection draws from are counted apart, up to `selectionCap`) — and let go
  only after 450 ms of stillness. A chunk the selection draws from is never
  let go. A view left `dragging` with no further word for two seconds
  (`stillMs`) is taken to be at rest: a gesture whose end is never reported
  must not hold everything for ever.
- **Drawing follows the selection**: every loaded chunk that owns part of
  it, each told only its own buckets.
- **Handover.** A chunk that stops drawing while its successor has nothing on
  screen is frozen — it keeps showing what it showed — until the successor
  has settled, or eight seconds.
- **The unit** (days or months) changes only when things are still.
- **A chunk that fails** or never answers (60 s) is in `failed`, with a
  retryable `LAYER_LOAD_FAILED`; its span stays a gap; the rest keep working;
  `set.retry(id)` tries again.
- **The histogram** takes each bucket from its owner, 180 ms after new data.
  `partial` is true while anything is still loading.

### A chunk format

The orchestrator knows nothing about files or maps. A format does:

```js
const myFormat = {
  async open(chunk, { signal }) { /* read what the chunk says about itself */ return info; },
  mount({ chunk, info, changed, settled }) {
    // call changed() when data arrives, settled(true) when what is on screen has loaded
    return {
      setWindow(window) {},        // { unit, ranges: [[fromKey, toKey], …] } to draw, or null
      histogram(viewport) {},      // → { [bucketKey]: count }
      freeze() {},                 // keep showing what is shown, until the next setWindow()
      destroy() {},
    };
  },
};
```

`@cngeo/maplibre` ships one, for PMTiles. Another — GeoParquet, say — is the
same four methods; `test/helpers/fake-format.js` is the smallest example.

## Playback

```js
import { createPlayback } from '@cngeo/timeline';

const playback = createPlayback({
  step: (direction) => (direction === 'restart' ? (timeline.toStart(), true) : timeline.shift(direction)),
  ready: () => !set.state.partial,     // hold while the next chunk loads
  speed: 4,                            // steps a second
  reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
});
playback.play();
```

`step` returns `false` at the end; playback then stops, or with `loop` asks
for `'restart'`. With `reducedMotion` it never runs faster than once a second.

## The canvas

**Give the canvas an explicit CSS size** — `width: 100%; height: 64px`, or
whatever the layout wants. `resize()` sets `canvas.width/height` from the
element's measured box times `devicePixelRatio`, and the `ResizeObserver`
watches the canvas itself: with no CSS size the element sizes itself from the
attributes that were just written, so on a high-density display each pass
makes it bigger than the last.

```js
import { TimelineCanvas } from '@cngeo/timeline';

const timeline = new TimelineCanvas(canvas, {
  onChange: ({ view, selection, dragging }) => {   // day keys, whatever the unit
    set.setView(view, { dragging });
    set.setSelection(selection);
  },
});
timeline.setAxis(set.state.axis);            // { unit, min, max }
timeline.setValues(set.state.histogram);
timeline.setGaps(set.state.gaps);
```

Drag the selection or its handles; drag elsewhere to pan; wheel or pinch to
zoom; shift-drag to draw a new selection; arrow keys move it (shift widens
it); `f` fits the view to it. `setAxis(axis, { keep: true })` changes the unit
under the same dates. `shift(n)`, `toStart()`, `setViewDays()`,
`setSelectionDays()`, `setSpan()`, `zoomBy()`, `fitToSelection()`,
`setTheme()` (`TIMELINE_THEME_DARK`, `TIMELINE_THEME_LIGHT`).

Panning and zooming never move the selection, and nor does dragging it: it is
held inside the **axis**, not inside the view, so a selection wider than what
is on screen keeps its width. `overflowDays` is carried by the one event that
follows the zoom that was refused, and is `0` on every other. After
`destroy()` the component is silent: its methods still run rather than throw,
but nothing is painted and `onChange` is never called again.

## The step axis

A timeline's buckets need not be calendar days or months. A **step axis** is
the alphabet an axis counts in: how a key becomes an ordinal, how an ordinal
becomes a key, how a key is read, and how a run of them is labelled. The
calendar is one implementation of it (`'day'`, `'month'`, registered for you);
`listAxis` is another, for an axis whose steps are simply published — a
forecast's lead times, an ensemble's members, a list of model runs.

```js
import { registerStepAxis, listAxis, makeAxis, validateChunks } from '@cngeo/timeline';

// Keys are the store's own (seconds); labels are what a person reads.
const lead = registerStepAxis(listAxis({
  unit: 'lead',
  steps: [
    { key: '0000000', label: '+0h' },
    { key: '0010800', label: '+3h' },
    { key: '0604800', label: '+168h' },
  ],
}));

const chunks = validateChunks([{
  id: 'run', unit: 'lead', format: 'zarr-raster',
  start: '0000000', end: '0604800',
  url: 'https://example.org/run',
}]);

makeAxis({ unit: 'lead', min: '0000000', max: '0604800' }).count;  // 3
lead.format('0604800');                                            // '+168h'
```

Everything downstream — `createChunkSet`, `forView`, `forSelection`,
`createPlayback`, `TimelineCanvas` — is the same arithmetic on either kind of
axis. Four things are worth knowing:

- **Ordering is the publisher's, not the key text's.** `'+168h' < '+3h'` as
  text, so every comparison in this package is by ordinal. Your own code
  should compare with `axis.index(key)`, never with `<`.
- **A key the axis does not list is refused**, not clamped. Reading an unknown
  step as step 0 would draw the wrong slice and report the right one.
- **`start`/`end` on a non-calendar chunk are step keys, not dates**, and are
  checked against the axis rather than handed to a date parser.
- **Base space.** Every public boundary here speaks one interchange currency —
  `ChunkDescriptor.start`/`.end`, `setView`, `setSelection`,
  `TimelineCanvas.viewDays()`. On the calendar pair that currency is the day
  key, which is why a monthly bucket says which days it covers
  (`axis.toBase`). An axis whose buckets are its own finest step has no such
  projection to make: `base === unit`, and `toBase`/`fromBase` are the
  identity. So a custom axis's `viewDays()` returns **its own keys**.

`registerStepAxis()` is a one-way door, and a built-in unit cannot be
replaced: a chunk set elsewhere on the page would silently change meaning.
Register before any chunk names the unit — `validateChunks` refuses one whose
unit is not yet known, and says so.

On a map, `@cngeo/maplibre`'s panel follows: `inputsFor()` reports
`type: 'step'` and the axis's own steps instead of a pair of
`<input type="date">` fields, and the calendar presets ("30 days", "1 year")
fall away, leaving "All".

## Keys

These are the **calendar** axis's keys, and the default. A bucket key is a
calendar day or month as digits — `20261125`, `202611`.
`Date` is avoided for the arithmetic: a key names a day, not an instant, and
a local-time `Date` shifts a whole axis by a bucket west of Greenwich.
`dayKeyOfDate()` reads a date as its **UTC** day, from a day key, a `Date`, or
an ISO 8601 string (one with no zone is read as UTC). Any other string is
**refused** with `TIMELINE_INVALID` rather than handed to `Date.parse`, whose
fallback would read `'2024/01/01'` as 20231231 in Auckland and 20240101 in
London — from the same descriptor. `null` and a well-formed string that names
no real day (`'2024-13-45'`) are still `null`.

## Errors

`TIMELINE_INVALID` (not retryable): a chunk list, a descriptor or a bucket
key that cannot be used. A chunk that is fine and will not load is
`LAYER_LOAD_FAILED` (retryable), in `state.failed`.

## License

MIT
