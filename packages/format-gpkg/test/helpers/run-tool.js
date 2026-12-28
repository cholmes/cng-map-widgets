// Running an external validator (ogrinfo, duckdb) so that a failure says
// what went wrong.
//
// `execFileSync` without this throws `Error: Command failed: <the command
// line>` and nothing else: the tool's own stderr goes to the parent's
// stderr if `stdio` says so, or into a Buffer nobody reads if it does
// not, and node:test shows only the message. A DuckDB spatial extension
// that failed to load, a GDAL build without the GPKG driver and a
// genuinely malformed file are then indistinguishable -- which is exactly
// how a CI failure in this repo (PR #14, run 46384664590: one
// `INSTALL spatial; LOAD spatial; ST_Read(...)` call failing while six
// others passed) could not be diagnosed from the log at all.

import { execFileSync } from 'node:child_process';

/**
 * Runs `bin args`, returning stdout as a string. On failure throws an
 * Error carrying the exit status and the tool's own stderr and stdout.
 *
 * @param {string} bin
 * @param {readonly string[]} args
 * @param {{ maxBuffer?: number }} [opts]
 * @returns {string}
 */
export function runTool(bin, args, opts = {}) {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8',
      // Captured rather than inherited, so it can be put in the message.
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = String(err?.stderr ?? '').trim();
    const stdout = String(err?.stdout ?? '').trim();
    const parts = [`${bin} failed (exit ${err?.status ?? 'unknown'}${err?.signal ? `, signal ${err.signal}` : ''})`, `  args: ${JSON.stringify(args)}`];
    if (stderr) parts.push(`  stderr: ${stderr}`);
    if (stdout) parts.push(`  stdout: ${stdout}`);
    if (!stderr && !stdout) parts.push('  (the tool printed nothing on either stream)');
    const wrapped = new Error(parts.join('\n'));
    wrapped.cause = err;
    throw wrapped;
  }
}

/** True if `bin` is on PATH. */
export function hasTool(bin) {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
