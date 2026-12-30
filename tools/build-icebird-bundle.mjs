#!/usr/bin/env node
// Build packages/stac/vendor/icebird.js -- the parts of icebird this repo
// uses, as ONE ES module.
//
//   node tools/build-icebird-bundle.mjs           build and write the bundle
//   node tools/build-icebird-bundle.mjs --check   exit 1 if any committed
//                                                 output differs from a
//                                                 fresh build
//
// Outputs (all committed):
//   icebird.js              the bundle
//   icebird.js.LEGAL.txt    licence comments esbuild lifted out of it
//   icebird.js.NOTICES.txt  every bundled package, its licence and text
//
// WHY A BUNDLE, where this repo otherwise loads third-party code from
// pinned CDN URLs (extract-core/src/cdn.js): the Iceberg reader needs five
// icebird modules -- the package entry points it documents plus the deeper
// per-file read path (see packages/stac/src/icebird-loader.js). From
// esm.sh that was 40 requests and 309 KB, with a third-party CDN on the
// load path of every page that opens a table. This bundle is one request,
// served from wherever the page serves @cngeo/stac itself.
//
// ONE HYPARQUET: hyparquet and hyparquet-compressors are NOT bundled in.
// They are externalized to the exact jsdelivr URLs `@cngeo/extract-core`
// pins (its src/cdn.js), so a page that opens an Iceberg table and reads
// GeoParquet through extract-core shares one hyparquet module instance --
// the browser's module cache sees the same absolute URL from both. The
// build FAILS if icebird's installed hyparquet version differs from
// extract-core's CDN pin, which is what keeps the two in step.
//
// hyparquet-writer is bundled IN (not externalized): the read path uses
// only its ByteWriter (icebird's fetch.js and Avro block scanning), which
// tree-shakes to a few hundred bytes and touches no hyparquet state, so
// sharing it buys nothing. squirreling (icebird's fetch planner) is
// bundled in the same way.
//
// The entry imports icebird's five modules directly rather than its
// package root: the root also re-exports the write path, the REST/S3
// catalog clients and the SQL engine, none of which this repo uses.

import { build } from 'esbuild';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stacDir = path.join(root, 'packages/stac');
const vendorDir = path.join(stacDir, 'vendor');
const outfile = path.join(vendorDir, 'icebird.js');
const legalFile = `${outfile}.LEGAL.txt`;
const noticesFile = `${outfile}.NOTICES.txt`;

/** The package.json (and its directory) that owns a file, walking up. */
async function owningPackage(file) {
  let dir = path.dirname(file);
  for (;;) {
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.name && pkg.version) return { dir, pkg };
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`build-icebird-bundle: no package.json above ${file}`);
    dir = parent;
  }
}

// icebird (a devDependency of @cngeo/stac) and its dependencies are
// ESM-only -- `exports` maps with no `require` condition -- so
// `require.resolve` cannot see them. Node's module directories are still
// where they are: nearest node_modules wins, as resolution would.
async function findPackage(name, fromDirs) {
  for (const from of fromDirs) {
    const dir = path.join(from, 'node_modules', name);
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
      return { dir, pkg };
    } catch {
      /* next */
    }
  }
  throw new Error(`build-icebird-bundle: cannot find ${name} under ${fromDirs.join(' or ')} -- npm install first.`);
}

const { dir: icebirdDir, pkg: icebirdPkg } = await findPackage('icebird', [stacDir, root]);
const { pkg: hyparquetPkg } = await findPackage('hyparquet', [icebirdDir, stacDir, root]);
const { pkg: compressorsPkg } = await findPackage('hyparquet-compressors', [icebirdDir, stacDir, root]);

// The ONE-HYPARQUET check: the external URLs below must be the versions
// extract-core pins, and those must be what icebird resolves locally.
const cdnSource = await readFile(path.join(root, 'packages/extract-core/src/cdn.js'), 'utf8');
const pinnedHyparquet = cdnSource.match(/hyparquet@([\d.]+)\/src\/index\.js/)?.[1];
const pinnedCompressors = cdnSource.match(/hyparquet-compressors@([\d.]+)\/\+esm/)?.[1];
if (hyparquetPkg.version !== pinnedHyparquet) {
  throw new Error(
    `build-icebird-bundle: icebird resolves hyparquet@${hyparquetPkg.version}, but ` +
      `extract-core/src/cdn.js pins ${pinnedHyparquet}. Unify the two (one hyparquet ` +
      'per release train) before rebuilding, or the page runs two copies again.',
  );
}
if (compressorsPkg.version !== pinnedCompressors) {
  throw new Error(
    `build-icebird-bundle: icebird resolves hyparquet-compressors@${compressorsPkg.version}, ` +
      `but extract-core/src/cdn.js pins ${pinnedCompressors}. Unify the two before rebuilding.`,
  );
}

const HYPARQUET_BASE = `https://cdn.jsdelivr.net/npm/hyparquet@${pinnedHyparquet}`;
const COMPRESSORS_URL = `https://cdn.jsdelivr.net/npm/hyparquet-compressors@${pinnedCompressors}/+esm`;

// What packages/stac/src/icebird-loader.js needs, spelled as icebird's own
// subpath exports. Keep in step with ICEBIRD_MODULES there; the loader
// validates the bundle's exports at load time, so drift fails loudly.
const entrySource = `// Generated by tools/build-icebird-bundle.mjs -- the bundle's entry. Not committed.
export { icebergMetadata } from 'icebird/src/metadata.js';
export { icebergManifests, splitManifestEntries } from 'icebird/src/manifest.js';
export { urlResolver, fetchDeleteMaps, readParquetMetadata } from 'icebird/src/fetch.js';
export { readDataFile } from 'icebird/src/read.js';
export { parseIcebergJson } from 'icebird/src/json.js';
`;

const externalsPlugin = {
  name: 'cng-shared-hyparquet',
  setup(b) {
    // 'hyparquet' and its deep imports ('hyparquet/src/utils.js', ...) all
    // map onto the same pinned jsdelivr tree extract-core loads from.
    b.onResolve({ filter: /^hyparquet(\/|$)/ }, (args) => {
      const subpath = args.path === 'hyparquet' ? 'src/index.js' : args.path.slice('hyparquet/'.length);
      return { path: `${HYPARQUET_BASE}/${subpath}`, external: true };
    });
    b.onResolve({ filter: /^hyparquet-compressors$/ }, () => ({ path: COMPRESSORS_URL, external: true }));
  },
};

async function buildAll() {
  const result = await build({
    stdin: { contents: entrySource, resolveDir: path.join(stacDir, 'src'), sourcefile: 'icebird-entry.js', loader: 'js' },
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
    minify: true,
    write: false,
    metafile: true,
    logLevel: 'warning',
    legalComments: 'external',
    outfile, // never written (write: false); gives legalComments: 'external' the path it needs
    plugins: [externalsPlugin],
  });

  const out = result.outputFiles.find((f) => f.path.endsWith('.js'));
  const legal = result.outputFiles.find((f) => f.path.endsWith('.LEGAL.txt'));
  let bundleText = out.text;

  // Sanity: the bundle must import the shared hyparquet, and must not
  // contain a second copy of it or any of icebird's write/catalog surface.
  if (!bundleText.includes(`${HYPARQUET_BASE}/src/index.js`)) {
    throw new Error('build-icebird-bundle: the bundle does not import the shared hyparquet URL.');
  }
  for (const banned of ['parquetWriteBuffer', 'restCatalogConnect', 's3SignedResolver', '@aws-sdk']) {
    if (bundleText.includes(banned)) {
      throw new Error(`build-icebird-bundle: the bundle unexpectedly contains ${banned} -- the entry pulled in more of icebird than intended.`);
    }
  }

  // Provenance header, so the committed file says where it came from.
  const bundledPkgs = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    if (!input.includes('node_modules')) continue;
    const { pkg, dir } = await owningPackage(path.resolve(root, input));
    bundledPkgs.set(pkg.name, { pkg, dir });
  }
  const header =
    `// icebird ${icebirdPkg.version} (plus ${[...bundledPkgs.keys()].filter((n) => n !== 'icebird').sort().join(', ')}), ` +
    'bundled by tools/build-icebird-bundle.mjs. Do not edit; rebuild with `npm run build:icebird`.\n' +
    `// hyparquet ${pinnedHyparquet} and hyparquet-compressors ${pinnedCompressors} are imported from jsdelivr, shared with @cngeo/extract-core.\n` +
    '// Licences: icebird.js.NOTICES.txt beside this file.\n';
  bundleText = header + bundleText;

  // NOTICES: every bundled package, its licence field and licence text.
  let notices = 'Third-party packages bundled into icebird.js\n============================================\n';
  for (const [name, { pkg, dir: base }] of [...bundledPkgs.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    notices += `\n${name}@${pkg.version} -- ${pkg.license ?? 'see package'}\n${pkg.homepage ?? ''}\n`;
    for (const candidate of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
      try {
        notices += '\n' + (await readFile(path.join(base, candidate), 'utf8')) + '\n';
        break;
      } catch {
        /* next candidate */
      }
    }
  }

  return { bundleText, legalText: legal?.text ?? '', notices };
}

const { bundleText, legalText, notices } = await buildAll();

const check = process.argv.includes('--check');
if (check) {
  let ok = true;
  for (const [file, fresh] of [
    [outfile, bundleText],
    [legalFile, legalText],
    [noticesFile, notices],
  ]) {
    const committed = await readFile(file, 'utf8').catch(() => null);
    if (committed !== fresh) {
      console.error(`check:icebird: ${path.relative(root, file)} differs from a fresh build.`);
      ok = false;
    }
  }
  if (!ok) process.exit(1);
  console.log('check:icebird: committed bundle matches a fresh build.');
} else {
  await mkdir(vendorDir, { recursive: true });
  await writeFile(outfile, bundleText);
  await writeFile(legalFile, legalText);
  await writeFile(noticesFile, notices);
  console.log(`wrote ${path.relative(root, outfile)} (${(bundleText.length / 1024).toFixed(1)} KB), LEGAL and NOTICES.`);
}
