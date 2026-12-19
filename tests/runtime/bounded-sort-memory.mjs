import assert from 'node:assert/strict';
import { boundedSort } from '../../dist/build/bounded-sort.js';
const live = new Set();
const store = {
  async write(input) { const values = []; for await (const line of input) values.push(line); live.add(values); return values; },
  async *read(run) { yield* run; }, async remove(run) { live.delete(run); },
};
let originalBytes = 0;
async function* input() {
  for (let n = 0; n < 100; n++) {
    // V8 slices can retain this whole producer allocation. The actual sort
    // rows total only 51,200 bytes and must own those bytes while buffering.
    const parent = String(n).padStart(8, '0') + 'x'.repeat(2 * 1024 ** 2);
    originalBytes += Buffer.byteLength(parent);
    yield parent.slice(0, 512);
  }
}
let rows = 0;
for await (const row of boundedSort(input(), store, { memoryBytes: 1024 ** 2, maxLineBytes: 512 })) {
  assert.equal(row.slice(0, 8), String(rows++).padStart(8, '0')); assert.equal(row.length, 512);
}
assert.equal(rows, 100); assert.equal(live.size, 0); assert(originalBytes > 200 * 1024 ** 2);
console.log(JSON.stringify({ verified: true, originalBytes, retainedRowBytes: rows * 512, heapLimitMiB: 96, rows, maxRssBytes: process.resourceUsage().maxRSS * 1024 }));
