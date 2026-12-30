#!/usr/bin/env node
// Prove that every JSDoc type reference in packages/*/src resolves.
//
// WHY ONLY THREE CODES: this repo is plain JavaScript. Pointing tsc at it
// with `checkJs` finds hundreds of errors that are artefacts of inferring
// strict types for untyped JS (TS2339 property-does-not-exist, TS2345
// argument-type, TS2322 assignment) -- real-ish, but not defects, and not
// something to gate a push on. What IS a defect, and silent, is an
// annotation naming a type that does not exist: the editor shows `any`,
// the typedef rots, and nobody finds out. Those are exactly three codes:
//
//   TS2307  Cannot find module '…'
//   TS2694  Namespace '…' has no exported member '…'
//   TS2305  Module '…' has no exported member '…'
//
// Exit 0 means every `import('…').Type` in the type layer points at a real
// type. It does NOT mean the repo typechecks, and it is not meant to.
//
// Usage:  npm run check:types          report resolvability errors only
//         npm run check:types -- --all print tsc's full output too
//
// See todos/098-*.md and tsconfig.types.json.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CODES = ['TS2307', 'TS2694', 'TS2305'];
const showAll = process.argv.includes('--all');

const tsc = join(root, 'node_modules', '.bin', 'tsc');
const run = spawnSync(tsc, ['-p', join(root, 'tsconfig.types.json')], {
  cwd: root,
  encoding: 'utf8',
});

if (run.error) {
  console.error(
    'check:types could not run tsc. Install dev dependencies first:\n' +
      '  npm ci\n' +
      `(${run.error.message})`,
  );
  process.exit(2);
}

const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
if (showAll) process.stdout.write(output);

const lines = output.split('\n');
const dangling = lines.filter((line) => CODES.some((code) => line.includes(`error ${code}:`)));
const total = lines.filter((line) => /error TS\d+:/.test(line)).length;

if (dangling.length === 0) {
  console.log(
    `check:types: 0 dangling type references ` +
      `(${total} other tsc errors, out of scope -- see tsconfig.types.json).`,
  );
  process.exit(0);
}

console.error(`check:types: ${dangling.length} dangling type reference(s).\n`);
for (const line of dangling) console.error(`  ${line.trim()}`);
console.error(
  '\nEach names a type an annotation references that does not resolve.\n' +
    'A JSDoc typedef is module-scoped: to use one across packages, the\n' +
    "owning package's index.js must re-export it:\n" +
    "  /** @typedef {import('./types.js').Thing} Thing */",
);
process.exit(1);
