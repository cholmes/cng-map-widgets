#!/usr/bin/env node
// Render every shipped icon from assets/logo.svg.
//
// There is one master -- the SVG -- and six generated files. Before this
// script the PNGs were the master and there was no SVG at all, which is why
// nobody could change the logo without redrawing it.
//
// Chromium does the rasterising, through the playwright that is already a
// devDependency here: no cairo, no ImageMagick, nothing new to install.
//
//   node tools/make-logo.mjs            write the files
//   node tools/make-logo.mjs --check    fail if any committed file differs
//
// The .ico is a single 48x48 PNG in an ICO container, which every browser
// since IE11 reads. The container is 22 bytes; a library for it would be
// more code than writing it.
//
// apple-touch-icon is the one target that is NOT transparent. iOS composites
// it on a tile of its own choosing, and a transparent mark lands on black,
// so it gets a white background and a margin -- the proportions Apple's own
// guidance asks for.

import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(join(root, 'assets', 'logo.svg'), 'utf8');
const check = process.argv.includes('--check');

/** @type {{ file: string, size: number, pad?: number, background?: string }[]} */
const TARGETS = [
  { file: 'assets/logo.png', size: 512 },
  { file: 'assets/logo-256.png', size: 256 },
  { file: 'assets/logo-64.png', size: 64 },
  { file: 'assets/favicon-32.png', size: 32 },
  // See the note above: opaque on purpose.
  { file: 'assets/apple-touch-icon.png', size: 180, pad: 20, background: '#ffffff' },
];
const ICO = { file: 'favicon.ico', size: 48 };

const page = async (browser, { size, pad = 0, background = 'transparent' }) => {
  const p = await browser.newPage({
    viewport: { width: size, height: size },
    deviceScaleFactor: 1,
  });
  const inner = size - pad * 2;
  await p.setContent(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
       html,body{margin:0;padding:0;width:${size}px;height:${size}px;background:${background};
         display:flex;align-items:center;justify-content:center}
       svg{width:${inner}px;height:${inner}px;display:block}
     </style></head><body>${svg}</body></html>`,
    { waitUntil: 'load' },
  );
  const png = await p.screenshot({ omitBackground: background === 'transparent' });
  await p.close();
  return png;
};

/** Wrap one PNG as a single-image ICO. */
const ico = (png, size) => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // one image
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 means 256)
  entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
  entry.writeUInt8(0, 2); // palette size
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // colour planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(header.length + entry.length, 12); // offset
  return Buffer.concat([header, entry, png]);
};

const browser = await chromium.launch();
const written = [];
const differing = [];

const emit = (file, bytes) => {
  const path = join(root, file);
  if (check) {
    const same = existsSync(path) && readFileSync(path).equals(bytes);
    if (!same) differing.push(file);
    return;
  }
  writeFileSync(path, bytes);
  written.push(`${relative(root, path)} (${bytes.length.toLocaleString()} bytes)`);
};

for (const t of TARGETS) emit(t.file, await page(browser, t));
emit(ICO.file, ico(await page(browser, { size: ICO.size }), ICO.size));

await browser.close();

if (check) {
  if (differing.length === 0) {
    console.log('make-logo: every committed icon matches a fresh render of assets/logo.svg.');
    process.exit(0);
  }
  console.error(
    'make-logo: these committed icons differ from a fresh render of assets/logo.svg:\n' +
      differing.map((f) => `  ${f}`).join('\n') +
      '\n\nRun `npm run build:logo` and commit the result.',
  );
  process.exit(1);
}

console.log(`make-logo: wrote ${written.length} files from assets/logo.svg`);
for (const w of written) console.log(`  ${w}`);
