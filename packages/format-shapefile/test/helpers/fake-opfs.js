// Test-only: just enough of OPFS to run the REAL `opfsSpool` (src/spool.js)
// in Node.
//
// @cngeo/format-gpkg's own fake models `createSyncAccessHandle` because
// SQLite's VFS reads synchronously. This spool only ever appends, through
// `createWritable()`, so this fake models that instead -- and models the
// two things about it the spool's behavior actually depends on:
//
//   1. THE WRITE LOCK. A real OPFS allows one writable per file and
//      rejects a second with NoModificationAllowedError, and refuses to
//      `removeEntry` a file with one open. That is the sweep's interlock,
//      so a fake without it would pass every sweep test vacuously.
//   2. A QUOTA. Running out raises a DOMException whose `name` is
//      'QuotaExceededError' -- which is what the spool has to recognize,
//      since the message wording is not dependable (see
//      format-gpkg/src/opfs-worker-source.js's own note on this).

class FakeFileHandle {
  constructor(name, fs) {
    this.kind = 'file';
    this.name = name;
    this.bytes = new Uint8Array(0);
    this.locked = false;
    this.fs = fs;
  }

  async getFile() {
    const bytes = this.bytes;
    return {
      size: bytes.length,
      slice(start, end) {
        const part = bytes.subarray(start, end);
        return { arrayBuffer: async () => part.slice().buffer };
      },
    };
  }

  async createWritable() {
    if (this.locked) {
      const err = new Error(`a writable is already open on ${this.name}`);
      err.name = 'NoModificationAllowedError';
      throw err;
    }
    this.locked = true;
    const self = this;
    // A real `createWritable()` starts from an empty file unless
    // `keepExistingData` says otherwise.
    const pending = [];
    return {
      async write(chunk) {
        const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        self.fs.used += incoming.length;
        if (self.fs.used > self.fs.quota) {
          const err = new Error('The quota has been exceeded.');
          err.name = 'QuotaExceededError';
          throw err;
        }
        pending.push(incoming.slice());
      },
      async close() {
        const total = pending.reduce((n, c) => n + c.length, 0);
        const out = new Uint8Array(total);
        let at = 0;
        for (const c of pending) {
          out.set(c, at);
          at += c.length;
        }
        self.bytes = out;
        self.locked = false;
      },
      async abort() {
        self.locked = false;
      },
    };
  }
}

export class FakeDirectoryHandle {
  constructor(name = '', fs) {
    this.kind = 'directory';
    this.name = name;
    this.entries = new Map();
    this.fs = fs ?? { used: 0, quota: Infinity };
  }

  async getDirectoryHandle(name, opts = {}) {
    let h = this.entries.get(name);
    if (!h) {
      if (!opts.create) {
        const err = new Error(`no such directory: ${name}`);
        err.name = 'NotFoundError';
        throw err;
      }
      h = new FakeDirectoryHandle(name, this.fs);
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
      h = new FakeFileHandle(name, this.fs);
      this.entries.set(name, h);
    }
    return h;
  }

  async removeEntry(name) {
    const h = this.entries.get(name);
    if (!h) {
      const err = new Error(`no such entry: ${name}`);
      err.name = 'NotFoundError';
      throw err;
    }
    if (h.kind === 'file' && h.locked) {
      const err = new Error(`${name} has an open writable`);
      err.name = 'NoModificationAllowedError';
      throw err;
    }
    this.fs.used -= h.kind === 'file' ? h.bytes.length : 0;
    this.entries.delete(name);
  }

  async *values() {
    yield* [...this.entries.values()];
  }

  async *keys() {
    yield* [...this.entries.keys()];
  }
}

/**
 * Installs a fake `navigator.storage.getDirectory()`.
 * @param {{ quota?: number }} [opts]
 */
export function installFakeOpfs(opts = {}) {
  const fs = { used: 0, quota: opts.quota ?? Infinity };
  const root = new FakeDirectoryHandle('', fs);
  const saved = Object.prototype.hasOwnProperty.call(globalThis, 'navigator') ? globalThis.navigator : undefined;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { getDirectory: async () => root, estimate: async () => ({ quota: fs.quota, usage: fs.used }) } },
  });
  return { root, fs, saved };
}

/** @param {{ saved: unknown }} installed */
export function uninstallFakeOpfs(installed) {
  if (installed?.saved === undefined) delete globalThis.navigator;
  else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: installed.saved });
}
