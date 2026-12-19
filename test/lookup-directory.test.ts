import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildBinaryFiles } from '../src/build/binary';
import { buildLookupDirectory } from '../src/build/lookup-directory';
import { lookupId, lookupIds, lookupIdsPage, loadIndex, clearIndexCache } from '../src/lookup';
import { parseLookupDirectory } from '../src/lookup-directory';
import type { SourceConfig } from '../src/source-config';
import type { Storage } from '../src/storage';

const source: SourceConfig = { country: 'pe', institution: 'test', dataset: 'rows', source: 'test',
  baseName: 'test', routePath: '/pe/test/rows', primaryId: { name: 'ruc', length: 11, regex: /^\d{11}$/, prefixLength: 6 },
  alternateIds: [], fieldNames: ['concept', 'amount'], searchFieldIndex: 0, multiRecord: true };
const dirs: string[] = [];
afterEach(() => { clearIndexCache(); dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const buffer = (bytes: Buffer) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
async function fixture(width: 1 | 2 = 2, latin1 = false) {
  const dir = mkdtempSync(join(tmpdir(), 'lookup-directory-synthetic-')); dirs.push(dir);
  const records = [['20100000001', 1200], ['20100000002', 3], ['20100000003', 200]].flatMap(([id, count]) =>
    Array.from({ length: Number(count) }, (_, i) => `${latin1 ? String(id).replace(/^2/, 'Ñ') : id}\t${width === 2 ? 'Concepto 💰 '.repeat(40) : 'value'}${i}\t${i}`));
  writeFileSync(join(dir, 'test.tsv'), records.join('\n'));
  await buildBinaryFiles(join(dir, 'test.tsv'), dir, 'test', { idLength: 11, idRegex: /^[0-9Ñ]{11}$/, prefixLength: 6, fieldCount: 2, fieldLengthBytes: width });
  let binaryBytes = 0;
  const storage: Storage = { get: async (key, options) => {
    const full = readFileSync(join(dir, key));
    const bytes = options?.range ? full.subarray(options.range.offset, options.range.offset + options.range.length) : full;
    if (key.endsWith('.bin')) binaryBytes += bytes.length;
    return { arrayBuffer: async () => buffer(bytes) };
  } };
  const range = (await loadIndex(storage, source))[0];
  buildLookupDirectory(join(dir, 'test-0.bin'), range, 11, width, join(dir, 'test.dir'));
  const directory = readFileSync(join(dir, 'test.dir'));
  const optimized: Storage = { ...storage, getLookupDirectory: async () => ({ arrayBuffer: async () => buffer(directory) }) };
  return { storage, optimized, directory, range, dir, getBytes: () => binaryBytes, resetBytes: () => { binaryBytes = 0; } };
}

describe('immutable exact-ID lookup directories', () => {
  it('preserves single-byte Latin-1 identifiers used by Mexican RFCs', async () => {
    const f = await fixture(2, true);
    const expected = await lookupIds(f.storage, source, 'Ñ0100000002');
    expect(expected).toHaveLength(3);
    expect(await lookupIds(f.optimized, source, 'Ñ0100000002')).toEqual(expected);
    expect((await lookupIdsPage(f.optimized, source, 'Ñ0100000001', {offset: 63, limit: 2})).records.map(r=>r.ruc)).toEqual(['Ñ0100000001','Ñ0100000001']);
  });
  it('preserves every field/row/order and reads only a tiny RUC in an oversized prefix', async () => {
    const f = await fixture();
    const expected = await lookupIds(f.storage, source, '20100000002');
    const legacyBytes = f.getBytes(); f.resetBytes();
    expect(await lookupIds(f.optimized, source, '20100000002')).toEqual(expected);
    expect(f.getBytes()).toBeLessThan(2500);
    expect(legacyBytes).toBeGreaterThan(700000);
    for (const id of ['20100000001', '20100000003']) expect(await lookupIds(f.optimized, source, id)).toEqual(await lookupIds(f.storage, source, id));
    expect(await lookupId(f.optimized, source, '20100000001')).toEqual((await lookupIds(f.storage, source, '20100000001'))[0]);
  });
  it('pages across block boundaries, exposes exact totals, and never silently drops rows', async () => {
    const f = await fixture();
    const full = await lookupIds(f.storage, source, '20100000001');
    for (const offset of [0, 63, 64, 65, 1199, 1200, 9999]) {
      f.resetBytes();
      const page = await lookupIdsPage(f.optimized, source, '20100000001', { offset, limit: 100 });
      expect(page.records).toEqual(full.slice(offset, offset + 100));
      expect(page.total).toBe(1200); expect(page.nextOffset).toBe(offset + page.records.length < 1200 ? offset + page.records.length : null);
      expect(f.getBytes()).toBeLessThan(150000);
    }
    expect((await lookupIdsPage(f.storage, source, '20100000001', { offset: 65, limit: 100 })).records).toEqual(full.slice(65, 165));
  });
  it('returns absent IDs without a binary read and rejects truncated or wrong-ID data', async () => {
    const f = await fixture(); f.resetBytes();
    expect(await lookupIds(f.optimized, source, '20100000000')).toEqual([]); expect(f.getBytes()).toBe(0);
    const bad: Storage = { ...f.optimized, get: async (key, options) => {
      const result = await f.storage.get(key, options);
      if (!key.endsWith('.bin')) return result;
      const bytes = new Uint8Array(await result!.arrayBuffer()); bytes[2] = 57;
      return { arrayBuffer: async () => bytes.buffer };
    } };
    await expect(lookupIds(bad, source, '20100000002')).rejects.toThrow('identifier mismatch');
  });
  it('rejects corrupt extent, offsets, sort order, field widths and binary inputs', async () => {
    const f = await fixture();
    for (const [offset, value] of [[4, 1], [8, 12], [12, 99], [16, 7], [20, 1], [24, 1], [28, 1], [43, 5]]) {
      const bytes = Buffer.from(f.directory); bytes.writeUInt32LE(value, offset);
      expect(() => parseLookupDirectory(buffer(bytes), f.range, 11, 2)).toThrow();
    }
    expect(() => parseLookupDirectory(buffer(f.directory.subarray(0, -1)), f.range, 11, 2)).toThrow();
    const shard = join(f.dir, 'bad.bin'); writeFileSync(shard, Buffer.alloc(100));
    expect(() => buildLookupDirectory(shard, { ...f.range, length: 100 }, 11, 2, join(f.dir, 'bad.dir'))).toThrow();
    await expect(lookupIdsPage(f.optimized, source, '20100000001', { offset: -1, limit: 100 })).rejects.toThrow();
  });
  it('derives a downloaded prefix while retaining absolute shard offsets', async () => {
    const f = await fixture();
    const shifted = { ...f.range, offset: 123456 };
    const path = join(f.dir, 'shifted.dir');
    buildLookupDirectory(join(f.dir, 'test-0.bin'), shifted, 11, 2, path, 0);
    expect(() => parseLookupDirectory(buffer(readFileSync(path)), shifted, 11, 2)).not.toThrow();
    expect(() => parseLookupDirectory(buffer(readFileSync(path)), f.range, 11, 2)).toThrow();
  });
});
