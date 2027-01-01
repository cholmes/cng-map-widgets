// A static server for this experiment's `out/` directory, WITH real HTTP
// Range support.
//
//   node experiments/e15-gazetteer-sidecars/serve.mjs [port]   # default 8315
//
// Why not `python3 -m http.server`? It ignores the Range header and returns
// 200 plus the whole file, which turns every range read into a full
// download with no error -- see AGENTS.md, "Setup". The repo root's
// `serve.py` has the semantics we want; this is the same thing in Node, so
// the experiment needs no Python, and rooted at `out/` rather than the repo
// so an amended collection document can sit at `/collection.json`.
//
// What it is for: the amended STAC Collections and the sidecars this
// experiment generates are served from `http://localhost:<port>/...`, while
// the parquet `href`s inside them stay absolute `https://data.source.coop/...`
// URLs. So a measurement reads small local documents and the real live index.
//
// A path `out/` does not hold falls back to the experiment directory, so
// `/README.md` and `/corpora/overture.json` are reachable from the same
// origin. `out/` always wins; nothing outside the experiment directory is
// served.

import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The trailing separator a directory URL carries has to go, or the
// containment check below compares against `dir//` and never matches.
const HERE = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]+$/, '');
const ROOT = join(HERE, 'out');
const FALLBACK = HERE;
const PORT = Number(process.argv[2]) || 8315;

const TYPES = {
  '.json': 'application/json',
  '.geojson': 'application/geo+json',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.md': 'text/markdown; charset=utf-8',
  '.parquet': 'application/vnd.apache.parquet',
  '.txt': 'text/plain; charset=utf-8',
};

/** Resolve a request path under `base`, refusing anything that escapes it. */
function under(base, rel) {
  const full = join(base, rel);
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

/**
 * The candidate paths for a request, `out/` first.
 * @returns {string[]}
 */
function candidates(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const rel = normalize(decoded).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
  return [under(ROOT, rel), under(FALLBACK, rel)].filter((p) => p !== null);
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': '*',
  'Cache-Control': 'no-cache',
};

const server = createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...CORS, 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' });
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, CORS).end('Method Not Allowed');
    return;
  }

  const tried = candidates(req.url ?? '/');
  if (tried.length === 0) {
    res.writeHead(403, CORS).end('Forbidden');
    return;
  }

  let path = null;
  let stat = null;
  for (const candidate of tried) {
    try {
      const s = statSync(candidate);
      if (s.isFile()) {
        path = candidate;
        stat = s;
        break;
      }
    } catch {
      // Try the next candidate.
    }
  }
  if (!path || !stat) {
    res.writeHead(404, CORS).end('Not Found');
    return;
  }

  const size = stat.size;
  const headers = {
    ...CORS,
    'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
  };

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': String(size) });
    if (req.method === 'HEAD') return res.end();
    return void createReadStream(path).pipe(res);
  }

  // One range only, which is all hyparquet ever asks for.
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (m[1] === '' && m[2] === '')) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
    return;
  }
  let start;
  let end;
  if (m[1] === '') {
    // Suffix range: the last N bytes -- how a parquet footer is read.
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
    return;
  }

  // `Content-Range` first, so a `curl -D- … | head -3` shows it.
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${size}`,
    'Content-Length': String(end - start + 1),
    ...headers,
  });
  if (req.method === 'HEAD') return res.end();
  createReadStream(path, { start, end }).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Serving ${ROOT} at http://localhost:${PORT}/  (Range requests supported)`);
});
