// @cngeo/extract-core -- adaptive range-read coalescing
// (spec-draft/parquet-sidecar.md §16 step 9, §10 "Requests per group").
//
// A projected row-group read is several column chunks, and they are not
// adjacent: on Sentinel-2's item table a 9-column search reads 12 leaf
// chunks per row group, which hyparquet's own planner (`columnGapLimit`,
// 8 KiB) turns into about 4 range requests. Against an object-storage host
// that charges 0.25-2 s per request almost regardless of size, the request
// COUNT is the cost -- so reading a few unwanted bytes to make two requests
// one is a good trade, up to a point.
//
// "Up to a point" is the whole of this module. A merge happens only when
// every one of four bounds holds, so the default can never turn a wide-gap
// file (or a low-latency host, where the trade is bad) into a bigger read:
//
//   gapBytes      an absolute ceiling on ONE unwanted span. The 6.9 MB gap
//                 between `eo:cloud_cover` and `geometry` is never bridged.
//   maxWasteBytes an absolute ceiling on the unwanted bytes of one merged
//                 run, however many gaps it spans.
//   wasteRatio    the ADAPTIVE bound: unwanted bytes may not exceed this
//                 fraction of the bytes the run actually wants. A dense
//                 projection merges freely; a sparse one barely at all,
//                 with no per-file tuning.
//   maxSpanBytes  a ceiling on one merged span, so peak memory stays near
//                 "one row group per concurrent read" (engine-hyparquet.js's
//                 `maxConcurrentRequests` note).
//
// Nothing here knows about parquet. `coalescingBuffer` wraps an AsyncBuffer:
// hyparquet plans and issues exactly the ranges it always did, and this
// merges the ones that arrive in the same tick. That is deliberately the
// least invasive seam available -- hyparquet's own `prefetchAsyncBuffer`
// issues a plan's whole fetch list synchronously, so one tick is one row
// group's plan, and every response still passes through the same
// `sizeCheckedFetch`, the same `cache: 'no-store'` and the same abort
// signal as before, because those live BELOW this wrapper.

/** hyparquet's own `columnGapLimit`: gaps it already merges before we see them. */
export const HYPARQUET_COLUMN_GAP = 1 << 13; // 8 KiB

/** hyparquet's own `runLimit`: the largest span IT will merge into. */
export const HYPARQUET_RUN_LIMIT = 1 << 21; // 2 MiB

/**
 * The policy a caller gets by asking for one (`coalesce: true`, or an object
 * naming only what it wants to change). **It is not applied unless asked
 * for** -- see `resolveCoalescePolicy` for the measurement behind that.
 *
 * `gapBytes` is 64 KiB because that is where the measured request count on
 * the Sentinel-2 item table halves (84 -> 44) for about +2.1 MB, and where it
 * stops improving: 256 KiB and 4 MiB buy nothing more
 * (spec-draft/parquet-sidecar.md §10). The waste bounds are what keep that
 * "+2.1 MB" from becoming "+2 GB" on a file laid out differently.
 */
export const COALESCE_DEFAULTS = Object.freeze({
  gapBytes: 64 * 1024,
  maxWasteBytes: 1024 * 1024,
  wasteRatio: 0.5,
  maxSpanBytes: 8 * 1024 * 1024,
});

/**
 * @typedef {{ gapBytes: number, maxWasteBytes: number, wasteRatio: number, maxSpanBytes: number }} CoalescePolicy
 */

/**
 * Normalize an option into a policy, or `null` for "do not coalesce".
 *
 * `undefined` (nothing asked for), `false`, `null` and `{ gapBytes: 0 }` all
 * mean off. `true`, or an object, means the defaults with that object's
 * overrides.
 *
 * **Off is the default, on measurement, not timidity.** Live against
 * data.source.coop (2026-11-30, Nairobi/June-2025 Sentinel-2 search, paired
 * runs interleaved so the hour cannot bias one side) the default policy does
 * exactly what it was designed to do -- 87 range requests become 47 on the
 * footer path, 84 become 44 on the index path -- and that buys **no
 * wall-clock time at the engine's default 12 concurrent reads**: the index
 * path was 5.7-6.6 s without and 6.2-7.4 s with it, slower in 5 paired runs
 * out of 5, because +26% bytes (8.30 -> 10.43 MB) costs more at that
 * parallelism than the 40 requests save. At 4 concurrent reads the same
 * query is marginally faster with it (7.7-8.5 s against 7.7-9.8 s). So the
 * knob belongs to whoever knows their own connection and concurrency -- a
 * browser capped at 6 connections per host, a mobile link, a host charged
 * per request -- and the package does not presume. The full table is in
 * spec-draft/parquet-sidecar.md §18.
 *
 * @param {CoalescePolicy|Partial<CoalescePolicy>|boolean|null|undefined} option
 * @returns {CoalescePolicy|null}
 */
export function resolveCoalescePolicy(option) {
  if (option === false || option === null || option === undefined) return null;
  if (option === true) return { ...COALESCE_DEFAULTS };
  const merged = { ...COALESCE_DEFAULTS, ...(option ?? {}) };
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback);
  const policy = {
    gapBytes: num(merged.gapBytes, COALESCE_DEFAULTS.gapBytes),
    maxWasteBytes: num(merged.maxWasteBytes, COALESCE_DEFAULTS.maxWasteBytes),
    wasteRatio: num(merged.wasteRatio, COALESCE_DEFAULTS.wasteRatio),
    maxSpanBytes: num(merged.maxSpanBytes, COALESCE_DEFAULTS.maxSpanBytes),
  };
  if (policy.gapBytes === 0) return null;
  return policy;
}

/**
 * Merge byte ranges that sit close together, within every bound of `policy`.
 *
 * Overlapping or touching ranges are merged whatever the waste bounds say
 * (there is no waste), but still never past `maxSpanBytes`: a duplicate read
 * is correct, an unbounded one is not.
 *
 * @param {{ startByte: number, endByte: number }[]} ranges
 * @param {CoalescePolicy|null} policy
 * @returns {{ startByte: number, endByte: number }[]}
 */
export function coalesceRanges(ranges, policy) {
  const sorted = ranges.map((range) => ({ ...range })).sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  if (!policy) return sorted;
  /** @type {{ startByte: number, endByte: number }[]} */
  const merged = [];
  let useful = 0; // bytes the current run actually wants
  let waste = 0; // bytes it would read and throw away
  for (const range of sorted) {
    const run = merged[merged.length - 1];
    const size = range.endByte - range.startByte;
    if (run) {
      const gap = Math.max(0, range.startByte - run.endByte);
      const span = Math.max(run.endByte, range.endByte) - run.startByte;
      const nextWaste = waste + gap;
      const nextUseful = useful + size;
      const ok =
        gap <= policy.gapBytes &&
        span <= policy.maxSpanBytes &&
        (gap === 0 || (nextWaste <= policy.maxWasteBytes && nextWaste <= policy.wasteRatio * nextUseful));
      if (ok) {
        run.endByte = Math.max(run.endByte, range.endByte);
        useful = nextUseful;
        waste = nextWaste;
        continue;
      }
    }
    merged.push(range);
    useful = size;
    waste = 0;
  }
  return merged;
}

/**
 * Wrap an AsyncBuffer so that the slices issued in one tick are served by
 * as few underlying reads as `policy` allows.
 *
 * Each caller still gets exactly the bytes it asked for, and a merged read
 * that fails rejects every slice waiting on it -- including an abort, which
 * is why cancellation is unchanged: the signal is bound into the buffer this
 * wraps, not into this.
 *
 * @param {{ byteLength: number, slice: (start: number, end?: number) => any }} file
 * @param {CoalescePolicy|null} policy
 */
export function coalescingBuffer(file, policy) {
  if (!policy) return file;
  /** @type {{ start: number, end: number, settle: (p: any) => void }[]|null} */
  let batch = null;

  /** `file.slice` may throw SYNCHRONOUSLY (an AsyncBuffer is allowed to, and
   * a dead in-flight request does). Inside a microtask that would be an
   * unhandled exception and every waiter would hang forever, so it becomes a
   * rejection here. */
  const read = (start, end) => {
    try {
      return Promise.resolve(file.slice(start, end));
    } catch (cause) {
      return Promise.reject(cause);
    }
  };

  const flush = () => {
    const pending = /** @type {{ start: number, end: number, settle: (p: any) => void }[]} */ (batch);
    batch = null;
    const merged = coalesceRanges(
      pending.map((p) => ({ startByte: p.start, endByte: p.end })),
      policy,
    );
    const reads = merged.map((range) => read(range.startByte, range.endByte));
    for (const p of pending) {
      const i = merged.findIndex((range) => range.startByte <= p.start && p.end <= range.endByte);
      // Every pending slice is inside exactly one merged range by
      // construction; the fallback is defensive, not reachable.
      if (i < 0) {
        p.settle(read(p.start, p.end));
        continue;
      }
      const range = merged[i];
      p.settle(
        range.startByte === p.start && range.endByte === p.end
          ? reads[i]
          : reads[i].then((buffer) => buffer.slice(p.start - range.startByte, p.end - range.startByte)),
      );
    }
  };

  return {
    byteLength: file.byteLength,
    /** @param {number} start @param {number} [end] */
    slice(start, end = file.byteLength) {
      if (!batch) {
        batch = [];
        queueMicrotask(flush);
      }
      return new Promise((resolve, reject) => {
        /** @type {{ start: number, end: number, settle: (p: any) => void }[]} */ (batch).push({
          start,
          end,
          settle: (p) => Promise.resolve(p).then(resolve, reject),
        });
      });
    },
  };
}

/**
 * The byte ranges one row-group read will really ask the host for: what
 * hyparquet's planner produces for this projection, with `policy` applied on
 * top -- the same two steps, in the same order, that a real read goes
 * through.
 *
 * hyparquet's own planner is reproduced rather than called because it is not
 * exported (`plan.js` is not re-exported from hyparquet's entry point), and
 * because an estimate must be able to say what a read will cost without
 * making one. `test/coalesce.test.js` asserts the prediction against the
 * requests a real read issues, for both policies and both layouts, which is
 * what keeps this honest if hyparquet's planner ever changes.
 *
 * @param {import('./parquet-io.js').RowGroupInfo} rg
 * @param {string[]|null|undefined} readColumns top-level names, or nullish for "every column"
 * @param {import('./coalesce.js').CoalescePolicy|null} policy
 */
export function plannedRanges(rg, readColumns, policy) {
  /** @type {{ startByte: number, endByte: number }[]} */
  const chunks = [];
  for (const [path, col] of rg.columns) {
    if (readColumns && !readColumns.includes(path.split('.')[0])) continue;
    if (!(col.endByte > col.startByte)) continue; // an index/footer without offsets: nothing to plan
    chunks.push({ startByte: col.startByte, endByte: col.endByte });
  }
  /** @type {{ startByte: number, endByte: number }[]} */
  let planned;
  if (readColumns) {
    // hyparquet `parquetPlanGroup`: selected chunks are combined in file
    // order across gaps of up to 8 KiB, into runs of at most 2 MiB.
    planned = [];
    for (const chunk of chunks.slice().sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte)) {
      const run = planned[planned.length - 1];
      if (run && chunk.startByte <= run.endByte + HYPARQUET_COLUMN_GAP && Math.max(run.endByte, chunk.endByte) - run.startByte <= HYPARQUET_RUN_LIMIT) {
        run.endByte = Math.max(run.endByte, chunk.endByte);
      } else {
        planned.push({ ...chunk });
      }
    }
  } else {
    // The unprojected branch: consecutive chunks in schema order, runs of at
    // most 2 MiB, gap irrelevant (a full read has none).
    planned = [];
    for (const chunk of chunks) {
      const run = planned[planned.length - 1];
      if (run && chunk.endByte - run.startByte <= HYPARQUET_RUN_LIMIT) run.endByte = Math.max(run.endByte, chunk.endByte);
      else planned.push({ ...chunk });
    }
  }
  return coalesceRanges(planned, policy);
}

/**
 * How many range requests one row-group read will issue. At least one, so a
 * row group whose offsets are not known (nothing to plan from) still counts
 * as the one read it will be.
 *
 * @param {import('./parquet-io.js').RowGroupInfo} rg
 * @param {string[]|null|undefined} readColumns
 * @param {import('./coalesce.js').CoalescePolicy|null} policy
 */
export function plannedRequestCount(rg, readColumns, policy) {
  return Math.max(1, plannedRanges(rg, readColumns, policy).length);
}

/**
 * The unwanted bytes `policy` will read for this row group to save those
 * requests: the merged spans, less the spans the same read would have asked
 * for with no coalescing. Zero when nothing merges.
 *
 * @param {import('./parquet-io.js').RowGroupInfo} rg
 * @param {string[]|null|undefined} readColumns
 * @param {import('./coalesce.js').CoalescePolicy|null} policy
 */
export function plannedWasteBytes(rg, readColumns, policy) {
  if (!policy) return 0;
  const span = (ranges) => ranges.reduce((n, range) => n + (range.endByte - range.startByte), 0);
  return Math.max(0, span(plannedRanges(rg, readColumns, policy)) - span(plannedRanges(rg, readColumns, null)));
}
