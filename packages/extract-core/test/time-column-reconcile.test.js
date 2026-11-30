// A time column a collection DECLARES but its files do not have.
//
// `dataset-resolve.js` derives `timeColumn`/`timeInterval` from a collection's
// `table:columns` -- by NAME, and a collection's column list can be stale,
// aspirational, or simply about another file. `columns.js` then puts those
// names in `readColumns` as soon as `filter.time` is set, and hyparquet throws
// `parquet column not found: start_datetime` for every row group: the whole
// query fails (and, being surfaced as a retryable `DATASET_UNRESOLVED`, fails
// twice).
//
// The same list is trusted on type, too: `toEpochMs` reads a bare number as
// epoch MILLISECONDS, so an INT64 column of epoch seconds named `datetime`
// prunes against a window a thousand times off and silently returns nothing.
// `inferTableFromSchema` has always checked the type (`isTimeLike`); the
// declared path did not.
//
// The fix reconciles both against the first file's real footer, once planning
// has one: a column the file lacks, or cannot hold a time, is dropped, and the
// estimate says so with `no-statistics` instead of the read exploding.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/hyparquet-setup.js';
import { buildScenes, scenesDataset, scenesHost, SCENES_URL } from './helpers/scenes-fixture.js';
import { queryRows } from '../src/query.js';
import { estimate } from '../src/estimate.js';
import { openParquetFile, readRows } from '../src/parquet-io.js';
import { createHyparquetEngine } from '../src/engine-hyparquet.js';
import { rangeFetch, enginePlanFor, openFakeHostedParquet } from './helpers/fake-parquet-host.js';

/** 2025-06-06 .. 2025-06-12: rows r06, r07, r08 and r11 of the fixture. */
const WINDOW = { spec: 'cng-filter/1.0', spatial: { mode: 'intersects' }, time: { start: '2025-06-06T00:00:00Z', end: '2025-06-12T00:00:00Z', closed: '[)' } };

const codes = (plan) => plan.warnings.map((w) => w.code);

test('a declared timeInterval the file does not have is dropped, not read', async () => {
  const host = scenesHost(buildScenes());
  const dataset = scenesDataset();
  dataset.table.timeInterval = { start: 'start_datetime', end: 'end_datetime' };
  const result = await queryRows(dataset, null, WINDOW, { fetch: host.fetch });
  // The declared instant column (`datetime`) is real, so the window still applies.
  assert.deepEqual(result.rows.map((r) => r.datetime.slice(0, 10)), ['2025-06-06', '2025-06-07', '2025-06-08', '2025-06-11']);
  assert.ok(codes(result.plan).includes('no-statistics'), `expected no-statistics, got ${JSON.stringify(codes(result.plan))}`);
});

test('a declared timeColumn the file does not have is dropped, and the time filter is reported as unapplied', async () => {
  const host = scenesHost(buildScenes());
  const dataset = scenesDataset();
  dataset.table.timeColumn = 'acq_datetime';
  const result = await queryRows(dataset, null, WINDOW, { fetch: host.fetch });
  assert.equal(result.rows.length, 12, 'every row is returned: there is no column to filter on');
  assert.ok(codes(result.plan).includes('no-statistics'), `expected no-statistics, got ${JSON.stringify(codes(result.plan))}`);
});

test('a declared timeColumn that cannot hold a time (INT64) is dropped rather than compared as epoch ms', async () => {
  const host = scenesHost(buildScenes());
  const dataset = scenesDataset();
  // `big` is 5_000_000_000 + n: read as epoch ms that is 1970, so a June 2025
  // window pruned every row group away and the query returned nothing.
  dataset.table.timeColumn = 'big';
  const est = await estimate(dataset, null, WINDOW, { fetch: host.fetch });
  assert.equal(est.rowGroups.selected, 4, 'no row group may be pruned by a column that cannot be read as a time');
  assert.ok(est.warnings.some((w) => w.code === 'no-statistics'));
  const result = await queryRows(dataset, null, WINDOW, { fetch: host.fetch });
  assert.equal(result.rows.length, 12);
});

test('a declared time column the file DOES have, of a readable type, is still used', async () => {
  const host = scenesHost(buildScenes());
  const est = await estimate(scenesDataset(), null, WINDOW, { fetch: host.fetch });
  assert.equal(est.rowGroups.selected, 2, 'the June window still prunes two of four row groups');
  assert.ok(!est.warnings.some((w) => w.code === 'no-statistics'));
});

// --- a missing column is a deterministic failure, not a flaky one -----------

test('readRows names a missing column and refuses to be retried', async () => {
  const host = scenesHost(buildScenes());
  const handle = await openParquetFile(SCENES_URL, host.fetch, {});
  await assert.rejects(readRows(handle, { rowStart: 0, rowEnd: 3, columns: ['id', 'nope'] }), (err) => {
    assert.equal(err.code, 'DATASET_UNRESOLVED');
    assert.equal(err.retryable, false, 'reading a column that is not in the file cannot succeed on a second try');
    assert.equal(err.context.reason, 'schema');
    assert.equal(err.context.column, 'nope');
    return true;
  });
});

test('the engine does not retry a missing-column read', async () => {
  const { handle } = await openFakeHostedParquet({ groups: 2, rowsPerGroup: 4 });
  const enginePlan = enginePlanFor({ handle, readColumns: ['id', 'nope'] });
  const started = performance.now();
  // Three retries would cost at least 250 + 750 + 2250 ms of backoff.
  await assert.rejects(createHyparquetEngine().run(enginePlan, async () => {}, { readRetries: 3 }), (err) => err.context?.reason === 'schema');
  assert.ok(performance.now() - started < 200, 'the read was retried');
});

// A sanity check on the fixture itself: the file really does lack the columns
// the tests above declare, so nothing here passes for the wrong reason.
test('the fixture has no start_datetime/end_datetime/acq_datetime column', async () => {
  const handle = await openParquetFile(SCENES_URL, rangeFetch(buildScenes()), {});
  const names = handle.metadata.schema.slice(1).map((e) => e.name);
  for (const absent of ['start_datetime', 'end_datetime', 'acq_datetime']) assert.ok(!names.includes(absent), absent);
});
