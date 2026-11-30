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

/** `pageCount` pages of 4096 bytes, with SQLite's file header on page 1. */
export function fakeDatabaseBytes(pageCount = 3, fill = 0x5a) {
  const bytes = new Uint8Array(pageCount * 4096).fill(fill);
  bytes.set(new TextEncoder().encode('SQLite format 3'), 0);
  bytes[15] = 0;
  bytes[16] = 0x10; // page size 4096
  bytes[17] = 0x00;
  bytes[28] = (pageCount >>> 24) & 0xff;
  bytes[29] = (pageCount >>> 16) & 0xff;
  bytes[30] = (pageCount >>> 8) & 0xff;
  bytes[31] = pageCount & 0xff;
  return bytes;
}

/**
 * Installs a fake OPFS root on `navigator.storage` and a fake sqlite-wasm
 * module on `globalThis.__fakeSqlite3`, and returns the log the test
 * asserts on.
 *
 * @param {{ pageCount?: number, extraPoolFiles?: number, breakLayout?: boolean, failOnPause?: boolean }} [opts]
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
      for (let i = 0; i < (options.initialCapacity || 2) + (opts.extraPoolFiles || 0); i++) {
        const f = await opaque.getFileHandle('sahpool-slot-' + i, { create: true });
        f.bytes = new Uint8Array(SECTOR);
      }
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
              fakeDatabaseBytes(opts.pageCount ?? 3),
            );
          }
        },
        isPaused: () => paused,
        pauseVfs() {
          if (opts.failOnPause) throw new Error('cannot pause');
          paused = true;
          return pool;
        },
        async unpauseVfs() {
          paused = false;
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
