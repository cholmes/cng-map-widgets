// Test-only: just enough of OPFS and of `@sqlite.org/sqlite-wasm`'s
// SAHPool utility to run the REAL worker body (src/opfs-worker-source.js)
// in Node -- see test/gpkg-opfs-worker.test.js for how it is loaded.
//
// The fake pool writes a real, sahpool-shaped pool file into the fake
// OPFS: 512 bytes of NUL-padded name, data at offset 4096, and a byte
// sequence there that begins with SQLite's own file header (magic, page
// size, page count). That is what makes the test meaningful -- the
// worker's chunked read has to find that file among the pool's other
// files, believe its header and slice it correctly, which is exactly the
// logic a browser-only test would be the sole cover for otherwise.

const SECTOR = 4096;

class FakeFileHandle {
  constructor(name) {
    this.kind = 'file';
    this.name = name;
    this.bytes = new Uint8Array(0);
    this.locked = false;
  }

  async getFile() {
    if (this.locked) {
      const err = new Error('file is locked by a sync access handle');
      err.name = 'NoModificationAllowedError';
      throw err;
    }
    return new File([this.bytes], this.name);
  }

  async createSyncAccessHandle() {
    // A real OPFS allows exactly ONE sync access handle per file and
    // rejects the second with NoModificationAllowedError. That is the
    // whole basis of the sweep's claim-file interlock -- "can I take this
    // directory's claim?" means "is nobody else holding it?" -- so the
    // fake has to refuse it too, or every such test passes vacuously.
    if (this.locked) {
      const err = new Error(`a sync access handle is already open on ${this.name}`);
      err.name = 'NoModificationAllowedError';
      throw err;
    }
    this.locked = true;
    const self = this;
    return {
      close() {
        self.locked = false;
      },
      getSize() {
        return self.bytes.length;
      },
    };
  }
}

function hasLockedFile(dir) {
  for (const entry of dir.entries.values()) {
    if (entry.kind === 'file' ? entry.locked : hasLockedFile(entry)) return true;
  }
  return false;
}

export class FakeDirectoryHandle {
  constructor(name = '') {
    this.kind = 'directory';
    this.name = name;
    this.entries = new Map();
  }

  async getDirectoryHandle(name, opts = {}) {
    let h = this.entries.get(name);
    if (!h) {
      if (!opts.create) {
        const err = new Error(`no such directory: ${name}`);
        err.name = 'NotFoundError';
        throw err;
      }
      h = new FakeDirectoryHandle(name);
      this.entries.set(name, h);
    }
    return h;
  }

  async getFileHandle(name, opts = {}) {
    let h = this.entries.get(name);
    if (!h) {
      if (!opts.create) {
        const err = new Error(`no such file: ${name}`);
        err.name = 'NotFoundError';
        throw err;
      }
      h = new FakeFileHandle(name);
      this.entries.set(name, h);
    }
    return h;
  }

  async removeEntry(name, opts = {}) {
    const h = this.entries.get(name);
    if (!h) {
      const err = new Error(`no such entry: ${name}`);
      err.name = 'NotFoundError';
      throw err;
    }
    if (h.kind === 'file' && h.locked) {
      const err = new Error('locked');
      err.name = 'NoModificationAllowedError';
      throw err;
    }
    if (h.kind === 'directory') {
      if (!opts.recursive && h.entries.size) throw new Error('not empty');
      // A real OPFS refuses to delete a tree containing a file held open
      // by a sync access handle -- which is the interlock the worker's
      // sweep of leftover VFS directories relies on, so the fake has to
      // have it too.
      if (hasLockedFile(h)) {
        const err = new Error('a descendant file is locked');
        err.name = 'NoModificationAllowedError';
        throw err;
      }
    }
    this.entries.delete(name);
  }

  async *values() {
    yield* this.entries.values();
  }

  async *keys() {
    yield* this.entries.keys();
  }
}

/** A pool file's bytes: sahpool's header, then a plausible database. */
export function poolFileBytes(dbPath, dbBytes) {
  const out = new Uint8Array(SECTOR + dbBytes.length);
  out.set(new TextEncoder().encode(dbPath), 0);
  out.set(dbBytes, SECTOR);
  return out;
}

/**
 * `pageCount` pages of 4096 bytes, with SQLite's file header on page 1.
 *
 * The change counter (offset 24) and version-valid-for number (offset 92)
 * are written EQUAL, as a cleanly-closed database has them -- that is the
 * condition under which the in-header page count may be believed. Pass
 * `staleHeader: true` to make them disagree while the page count under-
 * reports the file, which is the shape that used to produce a silently
 * truncated download.
 */
export function fakeDatabaseBytes(pageCount = 3, fill = 0x5a, opts = {}) {
  const declaredPages = opts.staleHeader ? 1 : pageCount;
  const bytes = new Uint8Array(pageCount * 4096).fill(fill);
  bytes.set(new TextEncoder().encode('SQLite format 3'), 0);
  bytes[15] = 0;
  bytes[16] = 0x10; // page size 4096
  bytes[17] = 0x00;
  const be32 = (at, v) => {
    bytes[at] = (v >>> 24) & 0xff;
    bytes[at + 1] = (v >>> 16) & 0xff;
    bytes[at + 2] = (v >>> 8) & 0xff;
    bytes[at + 3] = v & 0xff;
  };
  be32(24, 7); // change counter
  be32(28, declaredPages);
  be32(92, opts.staleHeader ? 2 : 7); // version-valid-for
  return bytes;
}

/**
 * Installs a fake OPFS root on `navigator.storage` and a fake sqlite-wasm
 * module on `globalThis.__fakeSqlite3`, and returns the log the test
 * asserts on.
 *
 * @param {{ pageCount?: number, extraPoolFiles?: number, breakLayout?: boolean, failOnPause?: boolean, staleHeader?: boolean }} [opts]
 */
export function installFakeOpfs(opts = {}) {
  const root = new FakeDirectoryHandle('');
  const log = {
    root,
    sql: /** @type {string[]} */ ([]),
    binds: /** @type {unknown[][]} */ ([]),
    exported: 0,
    pools: /** @type {any[]} */ ([]),
    dbClosed: 0,
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { getDirectory: async () => root } },
  });
  globalThis.FileSystemFileHandle = FakeFileHandle;

  globalThis.__fakeSqlite3 = {
    version: { libVersion: '3.54.1-fake' },
    async installOpfsSAHPoolVfs(options) {
      const vfsDir = options.directory || '.' + options.name;
      const dir = await root.getDirectoryHandle(vfsDir, { create: true });
      const opaque = await dir.getDirectoryHandle('.opaque', { create: true });
      // Pre-create the pool's slots, like the real thing: unused ones are
      // all-zero headers the worker's search must skip over.
      //
      // And LOCK each one with a sync access handle, which is what the
      // real `acquireAccessHandles()` does and what makes `getFile()`
      // throw until the VFS is paused. Without this the fake let the
      // worker read pool files it could not have read in a browser, and
      // the sweep's interlock could only be tested against a lock placed
      // by hand.
      /** @type {any[]} */
      const slotHandles = [];
      for (let i = 0; i < (options.initialCapacity || 2) + (opts.extraPoolFiles || 0); i++) {
        const f = await opaque.getFileHandle('sahpool-slot-' + i, { create: true });
        f.bytes = new Uint8Array(SECTOR);
        slotHandles.push({ file: f, sah: await f.createSyncAccessHandle() });
      }
      const releaseSlots = async () => {
        for (const s of slotHandles) s.sah.close();
      };
      const reacquireSlots = async () => {
        for (const s of slotHandles) s.sah = await s.file.createSyncAccessHandle();
      };
      let paused = false;
      const pool = {
        vfsName: options.name,
        vfsDir,
        dbPath: null,
        OpfsSAHPoolDb: class {
          constructor(path) {
            pool.dbPath = path;
          }

          exec(arg) {
            if (typeof arg === 'string') log.sql.push(arg);
            else {
              log.sql.push(arg.sql);
              log.binds.push(arg.bind);
            }
          }

          /** sqlite-wasm's oo1 single-value query. The worker uses it for
           *  `PRAGMA page_count`/`page_size`, to know the database's size
           *  while the handle is still open -- which is what lets the
           *  whole-file `exportFile()` fallback be refused on size rather
           *  than attempted. */
          selectValue(sql) {
            log.sql.push(sql);
            if (/page_count/i.test(sql)) return opts.pageCount ?? 3;
            if (/page_size/i.test(sql)) return 4096;
            return null;
          }

          prepare(sql) {
            log.sql.push(sql);
            return {
              bind(values) {
                log.binds.push([...values]);
                return this;
              },
              stepReset() {},
              finalize() {},
            };
          }

          close() {
            log.dbClosed++;
            // "Flush" a plausible database into the pool file the real
            // VFS would have been writing all along.
            const slot = opaque.entries.get('sahpool-slot-0');
            slot.bytes = poolFileBytes(
              opts.breakLayout ? '/not-the-database.gpkg' : pool.dbPath,
              fakeDatabaseBytes(opts.pageCount ?? 3, 0x5a, { staleHeader: opts.staleHeader }),
            );
          }
        },
        isPaused: () => paused,
        pauseVfs() {
          if (opts.failOnPause) throw new Error('cannot pause');
          paused = true;
          // Synchronous in the real thing too (`releaseAccessHandles()`),
          // which is why `findPoolFile()` can read the pool file straight
          // after.
          releaseSlots();
          return pool;
        },
        async unpauseVfs() {
          paused = false;
          await reacquireSlots();
          return pool;
        },
        unlink(name) {
          pool.unlinked = name;
          return true;
        },
        exportFile() {
          log.exported++;
          return fakeDatabaseBytes(opts.pageCount ?? 3);
        },
        async removeVfs() {
          // The real one releases its handles first, then deletes -- and
          // the delete still fails if anything else in the tree is locked
          // (our own claim file, if cleanup forgot to release it).
          if (!paused) releaseSlots();
          await root.removeEntry(vfsDir, { recursive: true });
          return true;
        },
      };
      log.pools.push(pool);
      return pool;
    },
  };

  return log;
}

export function uninstallFakeOpfs() {
  delete globalThis.__fakeSqlite3;
  delete globalThis.FileSystemFileHandle;
  delete globalThis.self;
}

/** A `data:` URL module standing in for `@sqlite.org/sqlite-wasm`: its
 *  default export is the init function the worker calls, which hands back
 *  whatever `installFakeOpfs` put on the global. Unique per call, because
 *  Node caches modules by URL. */
export function fakeSqliteUrl() {
  const src = `export default async () => globalThis.__fakeSqlite3; // ${Math.random()}`;
  return 'data:text/javascript;base64,' + Buffer.from(src).toString('base64');
}
