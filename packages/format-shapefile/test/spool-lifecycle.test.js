// What becomes of a spool when things go wrong, and what becomes of the
// ones a browser was never given the chance to clean up.
//
// Two gaps this covers, both from comparing against PR #14's gpkg OPFS
// path, which had already answered them for its own writer:
//
//  1. OPFS running out of room came back as a bare DOMException, so a
//     consumer switching on `err.code` (AGENTS.md: "the code is the API")
//     matched neither FORMAT_QUOTA_EXCEEDED nor anything else. #14 added
//     that code to @cngeo/spec's taxonomy for exactly this; the spool now
//     raises it too, and Node's ENOSPC maps to the same one.
//  2. There was no sweep at all. A page closed or reloaded mid-download
//     leaves its spool files in OPFS, where nothing ever collects them --
//     an unbounded storage leak which eventually causes (1) for every
//     format on the origin. #14 interlocks its sweep with a claim file
//     held by a sync access handle; this writer has no worker and no sync
//     handles, so the interlock is the spool name's own timestamp plus the
//     write lock `createWritable()` already holds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCngError } from '@cngeo/spec';
import { opfsSpool, nodeSpool, probeOpfs, sweepOpfsSpools, SPOOL_DIR, SPOOL_SWEEP_MIN_AGE_MS } from '../src/spool.js';
import { installFakeOpfs, uninstallFakeOpfs } from './helpers/fake-opfs.js';

const KiB = 1024;

/** The names in the spool directory, or [] when there is none. */
async function spoolNames(root) {
  try {
    const dir = await root.getDirectoryHandle(SPOOL_DIR);
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    return names.sort();
  } catch {
    return [];
  }
}

/** A spool file named as `opfsSpool` names one, aged `ageMs`. */
async function plant(root, name, ageMs, { locked = false } = {}) {
  const dir = await root.getDirectoryHandle(SPOOL_DIR, { create: true });
  const stamp = (Date.now() - ageMs).toString(36);
  const unique = `${stamp}-abc123-${name}`;
  const handle = await dir.getFileHandle(unique, { create: true });
  handle.bytes = new Uint8Array(16);
  if (locked) await handle.createWritable(); // left open, as a live download's is
  return unique;
}

// FIRST in this file on purpose: the sweep runs once per session, so the
// only way to observe the probe starting one is before anything else in
// this process has.
test('the probe kicks off exactly one sweep per session', async () => {
  const fake = installFakeOpfs();
  try {
    const stale = await plant(fake.root, 'body.shp', SPOOL_SWEEP_MIN_AGE_MS + 60_000);
    assert.ok((await spoolNames(fake.root)).includes(stale));
    const probed = await probeOpfs({ force: true });
    assert.equal(probed.ok, true);
    // The probe does not await the sweep (a download must not wait on
    // housekeeping), so this waits on the memo it shares.
    const swept = await sweepOpfsSpools();
    assert.equal(swept.removed, 1);
    assert.ok(!(await spoolNames(fake.root)).includes(stale), 'the stale spool survived the session sweep');
    // A second call is that same settled result, not a second pass.
    assert.equal(await sweepOpfsSpools(), swept);
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test('OPFS running out of room is FORMAT_QUOTA_EXCEEDED, not a bare DOMException', async () => {
  const fake = installFakeOpfs({ quota: 64 * KiB });
  try {
    const spool = await opfsSpool('body.shp');
    await assert.rejects(
      async () => {
        // Each append is under the 1 MiB flush threshold, so this writes
        // through to OPFS only when the buffer fills -- i.e. this is the
        // real write path, not a synthetic throw.
        for (let i = 0; i < 400; i++) await spool.append(new Uint8Array(4 * KiB));
        await spool.seal();
      },
      (err) => {
        assert.ok(isCngError(err), `expected a CngError, got ${err?.name}: ${err?.message}`);
        assert.equal(err.code, 'FORMAT_QUOTA_EXCEEDED');
        assert.equal(err.context.backend, 'opfs');
        return true;
      },
    );
    // And it cleans up after itself: the half-written spool is gone, so
    // the failure does not also leak the space it was complaining about.
    await spool.dispose();
    assert.deepEqual(await spoolNames(fake.root), []);
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test("a quota failure is retryable: false, because retrying will not make room", async () => {
  const fake = installFakeOpfs({ quota: 8 * KiB });
  try {
    const spool = await opfsSpool('body.shp');
    const err = await spool
      .append(new Uint8Array(2 * 1024 * 1024))
      .then(() => null, (e) => e);
    assert.ok(err && err.code === 'FORMAT_QUOTA_EXCEEDED');
    assert.equal(err.retryable, false);
    await spool.dispose();
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test('a Node temp file out of space maps to the same code', async () => {
  const spool = await nodeSpool('body.shp');
  // The real ENOSPC cannot be provoked portably, so the mapping itself is
  // what is checked -- through the same wrapper the write path uses.
  const { spoolWriteError } = await import('../src/spool.js');
  for (const [name, code] of [['ENOSPC', 'FORMAT_QUOTA_EXCEEDED'], ['EDQUOT', 'FORMAT_QUOTA_EXCEEDED']]) {
    const err = Object.assign(new Error('no space left on device'), { code: name });
    const mapped = spoolWriteError(err, 'node');
    assert.equal(mapped.code, code, name);
  }
  // Anything else is passed through untouched, not relabelled as a quota.
  const other = new Error('something else');
  assert.equal(spoolWriteError(other, 'node'), other);
  await spool.dispose();
});

test('the sweep collects a spool old enough to be nobody\'s', async () => {
  const fake = installFakeOpfs();
  try {
    const stale = await plant(fake.root, 'body.shp', SPOOL_SWEEP_MIN_AGE_MS + 60_000);
    const fresh = await plant(fake.root, 'body.dbf', 60_000);
    assert.deepEqual(await spoolNames(fake.root), [stale, fresh].sort());

    const swept = await sweepOpfsSpools({ force: true });
    assert.deepEqual(swept, { removed: 1, kept: 1, skipped: 0 });
    assert.deepEqual(await spoolNames(fake.root), [fresh]);
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test("the sweep collects Chromium's orphaned .crswap sibling too", async () => {
  // `createWritable()` in Chromium writes into `<file>.crswap` and renames
  // it over the target at `close()`. An interrupted page therefore leaves
  // BOTH the spool file and a `.crswap` holding every byte it had written
  // -- the larger of the two leaks, and one the first version of this
  // sweep skipped as a foreign name. Found by running the sweep against
  // real OPFS (test/browser/opfs-spool.verify.mjs), which this fake has no
  // way to produce on its own.
  const fake = installFakeOpfs();
  try {
    const spool = await plant(fake.root, 'body.shp', SPOOL_SWEEP_MIN_AGE_MS + 60_000);
    const swap = await plant(fake.root, 'body.shp.crswap', SPOOL_SWEEP_MIN_AGE_MS + 60_000);
    const swept = await sweepOpfsSpools({ force: true });
    assert.deepEqual(swept, { removed: 2, kept: 0, skipped: 0 }, `${spool} and ${swap} should both go`);
    assert.deepEqual(await spoolNames(fake.root), []);
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test('the sweep never touches a spool a download still holds open', async () => {
  const fake = installFakeOpfs();
  try {
    // Old enough that the age floor would allow it, and locked, which is
    // what a download running longer than the floor looks like.
    const live = await plant(fake.root, 'body.shp', SPOOL_SWEEP_MIN_AGE_MS + 3600_000, { locked: true });
    const swept = await sweepOpfsSpools({ force: true });
    assert.deepEqual(swept, { removed: 0, kept: 1, skipped: 0 });
    assert.deepEqual(await spoolNames(fake.root), [live]);
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test('the sweep leaves alone anything it did not name', async () => {
  const fake = installFakeOpfs();
  try {
    const dir = await fake.root.getDirectoryHandle(SPOOL_DIR, { create: true });
    // A name with no dashes at all, a name that parses as a base-36
    // timestamp but whose body is not a component this writer spools, and
    // an old-enough-looking one whose body name is foreign.
    const foreign = ['zzz', 'something-else-entirely.txt', `${(Date.now() - SPOOL_SWEEP_MIN_AGE_MS - 1).toString(36)}-abc123-notours.bin`];
    for (const name of foreign) await dir.getFileHandle(name, { create: true });
    const swept = await sweepOpfsSpools({ force: true });
    assert.deepEqual(swept, { removed: 0, kept: 0, skipped: 3 }, 'a name this module did not write is skipped, never deleted');
    assert.equal((await spoolNames(fake.root)).length, 3);
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test('the sweep is a no-op where there is no OPFS, and never throws', async () => {
  assert.deepEqual(await sweepOpfsSpools({ force: true }), { removed: 0, kept: 0, skipped: 0 });
});

test('a live spool is unaffected by a sweep running beside it', async () => {
  const fake = installFakeOpfs();
  try {
    const spool = await opfsSpool('body.shp');
    await spool.append(new Uint8Array([1, 2, 3, 4]));
    const swept = await sweepOpfsSpools({ force: true });
    // Fresh AND locked: two reasons to be left alone.
    assert.equal(swept.removed, 0);
    await spool.seal();
    let seen = 0;
    for await (const chunk of spool.read()) seen += chunk.length;
    assert.equal(seen, 4, 'the sweep did not disturb the spool it ran beside');
    await spool.dispose();
  } finally {
    uninstallFakeOpfs(fake);
  }
});

test('two concurrent spools never share a file', async () => {
  const fake = installFakeOpfs();
  try {
    const [a, b] = await Promise.all([opfsSpool('body.shp'), opfsSpool('body.shp')]);
    await a.append(new Uint8Array([1]));
    await b.append(new Uint8Array([2, 2]));
    await Promise.all([a.seal(), b.seal()]);
    const read = async (s) => {
      let n = 0;
      for await (const c of s.read()) n += c.length;
      return n;
    };
    assert.equal(await read(a), 1);
    assert.equal(await read(b), 2);
    assert.equal((await spoolNames(fake.root)).length, 2, 'two files, not one shared one');
    await Promise.all([a.dispose(), b.dispose()]);
    assert.deepEqual(await spoolNames(fake.root), []);
  } finally {
    uninstallFakeOpfs(fake);
  }
});
