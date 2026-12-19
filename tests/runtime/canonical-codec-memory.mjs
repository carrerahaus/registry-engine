import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import {buildBinaryFiles, formatCanonicalRow} from '../../dist/build.js';
import {decodeRecord} from '../../dist/binary-record.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-codec-memory-'));
const name = 'ALPHA\t\r\n\\"😀'.repeat(1000), value = '\0\t\n', count = 10000;
const source = {primaryId: {name: 'id', length: 8}, fieldNames: ['name', 'value']};
let inputBytes = 0, verified = 0, outputBytes = 0;
async function* input() {
  for (let index = 0; index < count; index++) {
    const row = formatCanonicalRow([String(10000000 + index), name, value], 'json-string-v1');
    inputBytes += Buffer.byteLength(row) + 1;
    yield row;
  }
}
try {
  const result = await buildBinaryFiles(input(), directory, 'codec', {
    idLength: 8, idRegex: /^\d{8}$/, prefixLength: 6, fieldCount: 2,
    inputFieldEncoding: 'json-string-v1', maxShardBytes: 4 * 1024 ** 2,
    onShardComplete: async shard => {
      const bytes = fs.readFileSync(shard.path); let offset = 0;
      while (offset < bytes.length) {
        const decoded = decodeRecord(bytes, offset, source, 2, true);
        assert.ok(decoded); assert.equal(decoded.id, String(10000000 + verified));
        assert.equal(decoded.fields.name, name); assert.equal(decoded.fields.value, value);
        offset += decoded.size; verified++;
      }
      assert.equal(offset, bytes.length); outputBytes += bytes.length;
    },
  });
  assert.equal(result.recordCount, count); assert.equal(verified, count);
  assert.ok(inputBytes > v8.getHeapStatistics().heap_size_limit);
  console.log(JSON.stringify({verified: true, records: verified, inputBytes, outputBytes,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit, maxRssBytes: process.resourceUsage().maxRSS * 1024}));
} finally {fs.rmSync(directory, {recursive: true, force: true});}
