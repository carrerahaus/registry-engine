import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';

// The optional module is the unchanged published builder for byte-parity
// comparison. Normal runs always use the current compiled builder.
const reference = process.env.SEARCH_DICTIONARY_REFERENCE;
const { buildSearchIndex } = await import(reference ? pathToFileURL(reference).href : '../../dist/build/search-index.js');
const count = Number(process.env.SEARCH_DICTIONARY_ROWS ?? 2_200_000);
assert(Number.isSafeInteger(count) && count >= 2_200_000 && count <= 9_000_000);
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-search-memory-'));
const digest = async file => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};
const reports = [];
try {
  for (const version of ['v1', 'v3']) {
    let inputBytes = 0, deliveries = 0, postingBytes = 0;
    const postingHashes = [];
    async function* input() {
      for (let n = 0; n < count; n++) {
        const row = `${20000000000 + n}\tterm${String(n).padStart(7, '0')}\tACTIVO\t${'x'.repeat(512)}`;
        inputBytes += Buffer.byteLength(row) + 1;
        yield row;
      }
    }
    const result = await buildSearchIndex(input(), directory, version, {
      searchFieldIndex: 0, idRegex: /^\d{11}$/,
      ...(version === 'v3' ? { statusFieldIndex: 1 } : {}),
      sortPairs: async function* (pairs) { yield* pairs; },
      onShardComplete: async shard => {
        assert.equal(shard.index, deliveries++);
        assert.equal((await fs.stat(shard.path)).size, shard.bytes);
        postingBytes += shard.bytes; postingHashes.push(await digest(shard.path));
        // Delivery acknowledges the complete shard before removing it.
        await fs.unlink(shard.path);
      },
    }, count);
    const dictionaryBytes = (await fs.stat(result.idxPath)).size;
    assert.equal(dictionaryBytes, 16 + count * 32);
    assert(dictionaryBytes > 64 * 1024 ** 2);
    assert(inputBytes > 1024 ** 3);
    assert.equal(postingBytes, count * (version === 'v3' ? 128 : 8));
    assert.equal(deliveries, result.shardPaths.length);
    const fd = await fs.open(result.idxPath, 'r');
    try {
      const header = Buffer.alloc(16); assert.equal((await fd.read(header)).bytesRead, 16);
      assert.equal(header.subarray(0, 4).toString(), version === 'v3' ? 'LSR3' : 'LSRX');
      assert.equal(header.readUInt32LE(4), count); assert.equal(header.readUInt32LE(8), deliveries);
      assert.equal(header.readUInt32LE(12), count);
      for (const n of [0, 1, Math.floor(count / 2), count - 1]) {
        const record = Buffer.alloc(32);
        assert.equal((await fd.read(record, 0, 32, 16 + n * 32)).bytesRead, 32);
        assert.equal(record.subarray(0, 22).toString().replace(/\0+$/, ''), `term${String(n).padStart(7, '0')}`);
        assert.equal(record.readUInt32LE(28), 1);
      }
    } finally { await fd.close(); }
    reports.push({ version, rows: count, inputBytes, dictionaryBytes, dictionarySha256: await digest(result.idxPath), postingBytes, postingHashes, deliveries });
    await fs.unlink(result.idxPath);
  }
  assert.deepEqual(await fs.readdir(directory), []);
  const maxRssBytes = process.resourceUsage().maxRSS * 1024;
  const resources = { heapLimitBytes: getHeapStatistics().heap_size_limit, maxRssBytes, memory: process.memoryUsage() };
  if (!reference) {
    assert(resources.heapLimitBytes < 64 * 1024 ** 2, 'Native probe must enforce a total V8 heap smaller than its dictionary');
    assert(maxRssBytes < 192 * 1024 ** 2, `RSS ${maxRssBytes} exceeds bounded search budget: ${JSON.stringify(resources)}`);
    for (const report of reports) assert(report.inputBytes > 4 * maxRssBytes);
  }
  console.log(JSON.stringify({ verified: true, reference: Boolean(reference), ...resources, reports }));
} finally { await fs.rm(directory, { recursive: true, force: true }); }
