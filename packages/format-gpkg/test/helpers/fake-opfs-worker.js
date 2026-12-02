// Test-only: a `Worker` stand-in that speaks the protocol documented in
// src/opfs-worker-source.js, without OPFS, without sqlite-wasm and
// without a browser. It is what lets `node --test` cover the half of the
// OPFS path that is pure plumbing -- request/reply sequencing, one batch
// in flight, chunk backpressure, the error and cleanup paths -- while
// leaving only the genuinely browser-bound half (the real VFS, the real
// chunked read of a real pool file) to
// test/browser/opfs-writer.verify.mjs.
//
// It emulates `postMessage`'s *transfer* semantics faithfully, with
// `structuredClone(msg, { transfer })`: a buffer this worker is handed is
// really detached, so a host that transfers bytes it still needs fails
// here rather than in a browser.

const noop = () => {};

export class FakeOpfsWorker {
  /**
   * @param {{
   *   probeOk?: boolean, probeReason?: string|null,
   *   failOn?: 'load'|'open'|'rows'|'finish'|null, failMessage?: string, failCode?: string|null,
   *   via?: 'slice'|'export',
   *   chunkCount?: number, chunkFill?: number, chunkDelayMs?: number,
   *   swept?: string[],
   *   dropFinishReply?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.opts = opts;
    this.onmessage = noop;
    this.onerror = noop;
    this.onmessageerror = noop;
    this.terminated = false;
    /** Every message the host sent, in order. */
    this.received = [];
    /** Flat row values, as the worker would bind them. */
    this.rows = [];
    /** Resolves after each chunk's ack, so a test can assert ordering. */
    this.chunkAcks = [];
    /** Chunks the host told it to stop on (its sink failed). */
    this.chunkAborts = [];
    /** True once a `chunk-abort` cut the stream short. */
    this.aborted = false;
    this.openMessage = null;
    this.cleanupCount = 0;
    this.listeners = new Map();
  }

  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  removeEventListener(type, fn) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }

  terminate() {
    this.terminated = true;
  }

  #emit(msg, transfer = []) {
    if (this.terminated) return;
    const copy = structuredClone(msg, { transfer });
    queueMicrotask(() => {
      if (this.terminated) return;
      this.onmessage?.({ data: copy });
      for (const fn of this.listeners.get('message') ?? []) fn({ data: copy });
    });
  }

  postMessage(msg, transfer = []) {
    const copy = structuredClone(msg, { transfer });
    this.received.push(copy);
    queueMicrotask(() => this.#handle(copy));
  }

  #fail(forWhat, message) {
    this.cleanupCount++;
    this.#emit({ t: 'error', for: forWhat, seq: null, message, code: this.opts.failCode ?? null });
  }

  async #handle(m) {
    const o = this.opts;
    if (m.t === 'probe') {
      this.#emit({ t: 'probe', ok: o.probeOk !== false, reason: o.probeReason ?? null });
      return;
    }
    if (m.t === 'load') {
      // `gpkgFormatDescriptor.load()`'s pre-flight: can a worker here
      // actually import sqlite-wasm? `failOn: 'load'` is the page that
      // passes the capability probe and then cannot fetch the module.
      this.loadMessage = m;
      if (o.failOn === 'load') return this.#fail('load', o.failMessage ?? 'failed to fetch the module');
      this.#emit({ t: 'load', ok: true, sqliteVersion: '3.54.1' });
      return;
    }
    if (m.t === 'open') {
      this.openMessage = m;
      if (o.failOn === 'open') return this.#fail('open', o.failMessage ?? 'open failed');
      this.#emit({ t: 'open', ok: true, swept: o.swept ?? [], sqliteVersion: '3.54.1' });
      return;
    }
    if (m.t === 'rows') {
      if (o.failOn === 'rows') return this.#fail('rows', o.failMessage ?? 'insert failed');
      for (const v of m.values) this.rows.push(v);
      this.#emit({ t: 'rows', seq: m.seq });
      return;
    }
    if (m.t === 'finish') {
      if (o.failOn === 'finish') return this.#fail('finish', o.failMessage ?? 'finish failed');
      this.finishMessage = m;
      const count = o.chunkCount ?? 2;
      let total = 0;
      for (let i = 0; i < count; i++) {
        // A real worker does I/O between chunks, so a slow-but-alive
        // stream is a shape the host has to tolerate: its finish deadline
        // must reset on each chunk rather than bound the whole stream.
        if (o.chunkDelayMs) await new Promise((r) => setTimeout(r, o.chunkDelayMs));
        const bytes = new Uint8Array(16).fill((o.chunkFill ?? 1) + i);
        total += bytes.byteLength;
        // The real worker sends ONE chunk and waits for its ack before
        // reading the next; this does the same, so a host that forgets to
        // ack hangs here exactly as it would in a browser.
        const keepGoing = await new Promise((resolve) => {
          this.pendingChunkAck = { seq: i + 1, resolve };
          this.#emit({ t: 'chunk', seq: i + 1, bytes }, [bytes.buffer]);
        });
        // `chunk-abort` instead of `chunk-ack`: the host's sink failed, so
        // the real worker stops reading rather than transferring the rest
        // of a file nothing is writing. It still answers `finish`.
        if (keepGoing === false) {
          this.aborted = true;
          if (o.dropFinishReply) return;
          this.#emit({ t: 'finish', bytes: total, via: o.via ?? 'slice', aborted: true });
          return;
        }
      }
      if (o.dropFinishReply) return;
      this.#emit({ t: 'finish', bytes: total, via: o.via ?? 'slice' });
      return;
    }
    if (m.t === 'chunk-ack' || m.t === 'chunk-abort') {
      if (m.t === 'chunk-ack') this.chunkAcks.push(m.seq);
      else this.chunkAborts.push(m.seq);
      const pending = this.pendingChunkAck;
      this.pendingChunkAck = null;
      pending?.resolve(m.t === 'chunk-ack');
      return;
    }
    if (m.t === 'abort') {
      this.cleanupCount++;
      this.#emit({ t: 'abort', ok: true });
      return;
    }
  }
}

/** A `spawnWorker` factory that hands the same instance back, so a test
 *  can inspect it after the writer is done with it.
 *
 *  Only for a test that spawns ONCE. A terminated FakeOpfsWorker stays
 *  terminated and silently drops every later message, exactly as a real
 *  one would -- so a flow that spawns twice (`probeGpkgPath()` and then
 *  `load()`'s sqlite-wasm pre-flight, each with its own short-lived
 *  worker) needs `fakeWorkerPool`. */
export function fakeWorkerFactory(opts) {
  const worker = new FakeOpfsWorker(opts);
  return { worker, spawnWorker: () => worker };
}

/** A `spawnWorker` factory that makes a FRESH worker per call, the way the
 *  real one does, and keeps them all for inspection. `last()` is the most
 *  recently spawned. */
export function fakeWorkerPool(opts) {
  /** @type {FakeOpfsWorker[]} */
  const workers = [];
  return {
    workers,
    last: () => workers[workers.length - 1],
    spawnWorker: () => {
      const w = new FakeOpfsWorker(opts);
      workers.push(w);
      return w;
    },
  };
}
