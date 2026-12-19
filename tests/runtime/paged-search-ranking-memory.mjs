import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { buildPagedSearchIndex } from '../../dist/build/paged-search.js';
import { searchByName } from '../../dist/index.js';

assert.equal(process.platform, 'linux');
const count = 100_000, objects = new Map(), kinds = new Map();
let inputBytes = 0, maximumDataBytes = 0, metadataBytes = 0, dataReads = 0, dataBytes = 0, maximumReadBytes = 0;
async function* rows() {
  const padding = 'x'.repeat(16384);
  for (let n = 0; n < count; n++) {
    const row = `${20000000000 + n}\tCOMMON\tACTIVO\t${padding}`;
    inputBytes += Buffer.byteLength(row) + 1; yield row;
  }
}
const output = await buildPagedSearchIndex(rows(), async (ref, bytes, kind) => {
  assert.equal(bytes.length, ref.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), ref.hash);
  objects.set(`shards/${ref.hash}`, bytes.slice()); kinds.set(`shards/${ref.hash}`, kind);
  if (kind === 'binary-data') maximumDataBytes = Math.max(maximumDataBytes, bytes.length);
  else metadataBytes += bytes.length;
}, { idLength: 11, idRegex: /^\d{11}$/, searchFieldIndex: 0, statusFieldIndex: 1,
  // One term and ordered IDs: this generated input already has pair order.
  sortPairs: async function* (pairs) { yield* pairs; },
  binary: { maxDataBytes: 1024 ** 2, maxRecordsPerObject: 4096 },
}, count);
const storage = { async get(key, options) {
  const full = objects.get(key), range = options?.range;
  assert(full); assert(range); assert(range.length <= 1024 ** 2);
  maximumReadBytes = Math.max(maximumReadBytes, range.length);
  if (kinds.get(key) === 'binary-data') { dataReads++; dataBytes += range.length; }
  const bytes = full.slice(range.offset, range.offset + range.length);
  assert.equal(bytes.length, range.length);
  return { arrayBuffer: async () => bytes.buffer };
} };
const source = { country: 'xx', institution: 'fixture', dataset: 'registry', source: 'official', baseName: 'bounded-ranked', routePath: '',
  cacheGeneration: null, primaryId: { name: 'id', length: 11, regex: /^\d{11}$/, prefixLength: 1 }, alternateIds: [],
  fieldNames: ['name', 'status'], searchFieldIndex: 0, statusFieldIndex: 1, hasSearch: true, pagedSearch: output };
// Both tokens resolve to the same 100k group, so the multi-token driver must
// actually traverse its 50k budget rather than take the 30-candidate shortcut.
const started = performance.now(), results = await searchByName(storage, source, 'common comm');
assert(Array.isArray(results)); assert.equal(results.length, 20);
assert.deepEqual(results.map(record => record.id), Array.from({ length: 20 }, (_, n) => String(20000000000 + n)));
assert.equal(output.postings, count); assert.equal(output.terms, 1);
// Each fixed fixture record is 53 bytes. The final physical fence may include
// up to 31 more rows; nothing past that fence can be read by the capped driver.
assert(dataBytes >= 50_000 * 53); assert(dataBytes <= (50_000 + 31) * 53);
assert(dataReads <= 13); assert(maximumDataBytes <= 1024 ** 2); assert(metadataBytes < 1024 ** 2);
const heapLimitBytes = getHeapStatistics().heap_size_limit, maxRssBytes = process.resourceUsage().maxRSS * 1024;
assert(heapLimitBytes < 64 * 1024 ** 2); assert(maxRssBytes < 192 * 1024 ** 2);
assert(inputBytes > 1024 ** 3);
console.log(JSON.stringify({ verified: true, inputRecords: count, generatedInputBytes: inputBytes, driverBudget: 50_000,
  resultCount: results.length, dataReads, dataBytes, maximumReadBytes, heapLimitBytes, maxRssBytes,
  rankingMs: Math.round(performance.now() - started), localPayloadFiles: 0,
  scope: 'generated sorted input with a small in-memory content store and native Node ranking; no remote storage, external sort, complete canonical source or latency SLO acceptance' }));
