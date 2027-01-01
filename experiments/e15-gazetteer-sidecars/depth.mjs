/**
 * Request-chain depth, the metric this experiment's conclusions rest on.
 * Its own module so it can be unit-tested offline -- `measure.mjs` reads a
 * corpus and talks to the network the moment it is imported.
 */

/**
 * Longest chain of sequentially dependent requests. A is treated as a
 * dependency of B when A's body finished before B started (`a.end <=
 * b.start`), and the answer is the longest such chain: N requests issued in
 * parallel are depth 1, a manifest -> footer -> row-group ladder is depth 3.
 *
 * O(n^2) over the requests of one query, which is tens at most.
 *
 * @param {readonly { start: number, end: number }[]} entries
 * @returns {number} 0 for no requests at all
 */
export function depthOf(entries) {
  const sorted = [...entries].sort((a, b) => a.start - b.start);
  const best = sorted.map(() => 1);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = 0; j < i; j++) {
      if (sorted[j].end <= sorted[i].start) best[i] = Math.max(best[i], best[j] + 1);
    }
  }
  return best.length ? Math.max(...best) : 0;
}
