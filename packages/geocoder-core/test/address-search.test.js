import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findRangeMatches, addressQueryVariants, resolveRangeEncoding, DEFAULT_ADDRESS_STAGES } from '../src/index.js';

// `findRangeMatches` is the one piece of address matching that reads rows,
// so it takes its reading as an injected seam. These tests drive that seam
// with plain arrays and count the reads, which is the part that actually
// matters: the naive version of this re-reads the same row group once per
// candidate `low`, and a query probes up to ~100 of them.

const ENC = resolveRangeEncoding(undefined);

/** A fake range-mode source over fixed groups, counting reads. */
function fakeRangeSource(groups) {
  const reads = [];
  return {
    reads,
    groupsFor(prefix) {
      // Stand-in for the real binary search over footer statistics: which
      // groups could hold a row whose name_norm starts with `prefix`.
      const out = [];
      groups.forEach((rows, i) => {
        if (rows.some((r) => r.name_norm.startsWith(prefix))) out.push(i);
      });
      return out;
    },
    async readGroup(i) {
      reads.push(i);
      return groups[i];
    },
  };
}

const row = (name_norm, extra = {}) => ({ name_norm, name: name_norm, feature_id: name_norm, bbox: [0, 0, 1, 1], ...extra });

test('findRangeMatches: finds the range row that CONTAINS a number nothing prefix-matches', async () => {
  // The whole problem in one assertion: "2108 blair ave" sorts nowhere
  // near "2106-2110 blair ave", so prefix search cannot reach it.
  const source = fakeRangeSource([[row('2106-2110 blair ave st louis mo 63106'), row('2106 wyoming st')]]);
  const hits = await findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: ENC });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].range.low, 2106);
  assert.equal(hits[0].range.high, 2110);
  assert.equal(hits[0].range.rest, 'blair ave st louis mo 63106');
});

test('findRangeMatches: rejects a range on a DIFFERENT street, and one of the wrong parity', async () => {
  const source = fakeRangeSource([[
    row('2106-2110 blair ave'),
    row('2106-2110 blair ct'),
    row('2106-2110 market st'),
  ]]);
  const onStreet = await findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: ENC });
  assert.deepEqual(onStreet.map((h) => h.range.rest), ['blair ave']);

  const odd = await findRangeMatches(source, { number: 2107, restVariants: ['blair ave'], encoding: ENC });
  assert.deepEqual(odd, []);
  const oddMixed = await findRangeMatches(source, { number: 2107, restVariants: ['blair ave'], encoding: resolveRangeEncoding({ parity: 'mixed' }) });
  assert.equal(oddMixed.length, 1);
});

test('findRangeMatches: any of the street variants may match -- that is how alias folding reaches a range row', async () => {
  const source = fakeRangeSource([[row('4606-4610 st louis ave')]]);
  const hits = await findRangeMatches(source, {
    number: 4608,
    restVariants: ['saint louis ave', 'st louis ave'],
    encoding: ENC,
  });
  assert.equal(hits.length, 1);
});

test('findRangeMatches: the tightest containing range sorts first', async () => {
  // "2001-2099" neither contains 2108 nor shares its parity, so it is not
  // a candidate at all -- only the two that really do contain it are
  // returned, tightest first.
  const source = fakeRangeSource([[row('2001-2099 market st'), row('2106-2110 market st'), row('2100-2120 market st')]]);
  const hits = await findRangeMatches(source, { number: 2108, restVariants: ['market st'], encoding: resolveRangeEncoding({ max_span: 200 }) });
  assert.deepEqual(hits.map((h) => `${h.range.low}-${h.range.high}`), ['2106-2110', '2100-2120']);
});

test('findRangeMatches: reads each overlapping row group ONCE, not once per candidate low', async () => {
  // Every candidate low from 2108 down resolves to the same single group.
  // A naive implementation reads it once per candidate.
  const source = fakeRangeSource([Array.from({ length: 60 }, (_, i) => row(`${2050 + i}-${2050 + i + 2} blair ave`))]);
  const hits = await findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: ENC });
  assert.ok(hits.length >= 1);
  assert.equal(source.reads.length, 1, `read the same group ${source.reads.length} times`);
});

test('findRangeMatches: stages widen only when the cheap one found nothing', async () => {
  const near = [row('2106-2110 blair ave')];
  const far = [row('2050-2150 market st')];
  const source = fakeRangeSource([near, far]);
  // Found in stage 1 (span 12): the far group is never read.
  await findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: ENC });
  assert.deepEqual(source.reads, [0]);

  // A number only a wide range covers forces the later stage.
  const source2 = fakeRangeSource([near, far]);
  const hits = await findRangeMatches(source2, { number: 2100, restVariants: ['market st'], encoding: ENC });
  assert.equal(hits.length, 1);
  assert.ok(source2.reads.length >= 1);
});

test('findRangeMatches: the row-group budget is a hard cap', async () => {
  const groups = Array.from({ length: 40 }, (_, i) => [row(`${1000 + i}-${1000 + i} nothing here`)]);
  const source = fakeRangeSource(groups);
  const hits = await findRangeMatches(source, { number: 1039, restVariants: ['blair ave'], encoding: resolveRangeEncoding({ max_span: 100 }) }, { maxGroups: 5 });
  assert.deepEqual(hits, []);
  assert.ok(source.reads.length <= 5, `read ${source.reads.length} groups against a budget of 5`);
});

test('findRangeMatches: full-load mode uses prefixRows and fetches nothing', async () => {
  const rows = [row('2106-2110 blair ave'), row('2108 other st')];
  const source = { prefixRows: (p) => rows.filter((r) => r.name_norm.startsWith(p)) };
  const hits = await findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: ENC });
  assert.equal(hits.length, 1);
});

test('findRangeMatches: a catalog declaring max_span 0 disables interpolation entirely', async () => {
  const source = fakeRangeSource([[row('2106-2110 blair ave')]]);
  const hits = await findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: resolveRangeEncoding({ max_span: 0 }) });
  assert.deepEqual(hits, []);
  assert.deepEqual(source.reads, []);
});

test('findRangeMatches: a source with neither seam returns nothing rather than throwing', async () => {
  assert.deepEqual(await findRangeMatches({}, { number: 1, restVariants: ['a'], encoding: ENC }), []);
});

test('findRangeMatches: an aborted signal stops the probe', async () => {
  const controller = new AbortController();
  controller.abort();
  const source = fakeRangeSource([[row('2106-2110 blair ave')]]);
  await assert.rejects(
    () => findRangeMatches(source, { number: 2108, restVariants: ['blair ave'], encoding: ENC }, { signal: controller.signal }),
    (err) => err.name === 'AbortError',
  );
});

test('addressQueryVariants: collects every spelling of ONE house number', () => {
  const v = addressQueryVariants(['4608 saint louis avenue', '4608 st louis ave', 'not an address']);
  assert.equal(v.number, 4608);
  assert.deepEqual(v.restVariants, ['saint louis avenue', 'st louis ave']);
});

test('addressQueryVariants: a variant that disagrees about the number is a different query', () => {
  const v = addressQueryVariants(['2108 blair ave', '2110 blair ave']);
  assert.deepEqual(v.restVariants, ['blair ave']);
});

test('addressQueryVariants: no house number anywhere means no interpolation to do', () => {
  assert.equal(addressQueryVariants(['olive blvd', 'olive boulevard']), null);
});

test('DEFAULT_ADDRESS_STAGES: cheap stages first, ending at the declared span', () => {
  assert.deepEqual([...DEFAULT_ADDRESS_STAGES], [12, 30]);
});
