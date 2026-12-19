import { describe, expect, it } from 'vitest';
import { buildPagedBinary } from '../src/build/paged-binary.js';
import { validatePagedBinary } from '../src/build/validate-paged-binary.js';
import { PagedTreeBuilder, putImmutable } from '../src/build/paged-tree.js';
import { PagedTreeReader } from '../src/paged-tree.js';
import { PAGED_BINARY_MAGIC, type RecordList } from '../src/paged-binary.js';
import type { SourceConfig } from '../src/source-config.js';
import { MemoryObjects, rows } from './paged-fixture.js';

const config = { idLength: 8, idRegex: /^\d{8}$/, prefixLength: 2, fieldCount: 1, maxDataBytes: 256, pageEntries: 3 };
const source: SourceConfig = { country: 'xx', institution: 'test', dataset: 'scan', source: 'synthetic', baseName: 'scan', routePath: '/xx/test/scan',
  primaryId: { name: 'id', length: 8, regex: /^\d{8}$/, prefixLength: 2 }, alternateIds: [], fieldNames: ['value'], searchFieldIndex: 0 };

describe('independent stored paged binary validation', () => {
  it('scans all stored bytes/IDs in canonical order with bounded reads and awaited callbacks', async () => {
    const store = new MemoryObjects(), lines = Array.from({ length: 2000 }, (_, i) => `${String(Math.floor(i / 333)).padStart(8, '0')}\tá😀${i}`);
    const built = await buildPagedBinary(rows(lines), store.sink, config);
    let ordinal = 0, references = 0, activeCallbacks = 0;
    const result = await validatePagedBinary(store, source, built.idx, {
      async onRecord(record) {
        expect(++activeCallbacks).toBe(1); await Promise.resolve();
        expect(`${record.id}\t${record.value}`).toBe(lines[ordinal++]); activeCallbacks--;
      },
      async onReference(ref) { expect(store.objects.get(`shards/${ref.hash}`)?.length).toBe(ref.bytes); references++; },
    });
    expect(result.records).toBe(lines.length); expect(result.ids).toBe(7); expect(result.dataObjects).toBe(built.dataObjects);
    expect(ordinal).toBe(lines.length); expect(references).toBe(result.dataObjects + result.indexPages + 1);
    expect(result.peakReadBytes).toBeLessThanOrEqual(65536);
    expect(store.reads.every(read => read.range && read.range.length <= 65536)).toBe(true);
  });

  it('certifies empty collections and consecutive deduplicated physical chunks', async () => {
    const store = new MemoryObjects(); const empty = await buildPagedBinary(rows([]), store.sink, config);
    expect(await validatePagedBinary(store, source, empty.idx)).toMatchObject({ records: 0, ids: 0, dataObjects: 0 });
    const repeated = await buildPagedBinary(rows(Array.from({ length: 33 }, () => '12345678\tidentical')), store.sink,
      { ...config, maxRecordsPerObject: 3 });
    expect(repeated.dataObjects).toBe(11);
    expect(new Set(store.writes.filter(write => write.kind === 'binary-data').map(write => write.hash)).size).toBe(1);
    expect(await validatePagedBinary(store, source, repeated.idx)).toMatchObject({ records: 33, ids: 1, dataObjects: 11 });
  });

  it('rejects valid-looking field corruption even when lengths and IDs still match', async () => {
    const store = new MemoryObjects(), built = await buildPagedBinary(rows(['12345678\tvalid']), store.sink, config);
    const object = store.writes.find(write => write.kind === 'binary-data')!, bytes = store.objects.get(`shards/${object.hash}`)!;
    bytes[bytes.length - 1] ^= 1;
    await expect(validatePagedBinary(store, source, built.idx)).rejects.toThrow('checksum or coverage');
  });

  it('rejects a metadata graph that hides an original complete row in a physical object', async () => {
    const store = new MemoryObjects(), built = await buildPagedBinary(rows(['12345678\tone', '12345678\ttwo']), store.sink, config);
    const entry = (await new PagedTreeReader(store).find(built.root.index, '12345678'))!;
    const list = entry.value as RecordList, original = list.inline!;
    const raw = store.objects.get(`shards/${original.ref.hash}`)!, firstBytes = raw[0] | raw[1] << 8;
    const segment = { ...original, offset: firstBytes, length: original.length - firstBytes, count: 1,
      fences: [[firstBytes, original.length - firstBytes, 1]] as Array<[number, number, number]> };
    const tree = new PagedTreeBuilder(store.sink); await tree.append('12345678', { count: 1, inline: segment }, 1);
    const root = { ...built.root, records: 1, index: await tree.finish() };
    const idx = await putImmutable(store.sink, Buffer.from(PAGED_BINARY_MAGIC + JSON.stringify(root)), 'binary-root');
    await expect(validatePagedBinary(store, source, idx)).rejects.toThrow('start at zero');
  });

  it('propagates comparison/inventory failures and does not certify a partial scan', async () => {
    const store = new MemoryObjects(), built = await buildPagedBinary(rows(['12345678\tone']), store.sink, config);
    await expect(validatePagedBinary(store, source, built.idx, { onRecord: async () => { throw new Error('canonical mismatch'); } })).rejects.toThrow('canonical mismatch');
    await expect(validatePagedBinary(store, source, built.idx, { onReference: async () => { throw new Error('inventory write failed'); } })).rejects.toThrow('inventory write failed');
    const key = `shards/${built.idx.hash}`, original = store.objects.get(key)!;
    store.objects.set(key, original.slice(1)); await expect(validatePagedBinary(store, source, built.idx)).rejects.toThrow('root checksum or extent');
  });

  it('reuses bounded sequential data reads across thousands of tiny ID segments', async () => {
    const store = new MemoryObjects(), count = 3000;
    const lines = Array.from({ length: count }, (_, i) => `${String(i).padStart(8, '0')}\t${i}`);
    const built = await buildPagedBinary(rows(lines), store.sink, { ...config, maxDataBytes: 128 * 1024, pageEntries: 128 });
    expect(built.dataObjects).toBe(1);
    const validation = await validatePagedBinary(store, source, built.idx);
    expect(validation).toMatchObject({ records: count, ids: count, dataReads: 1 });
  });

  it('assembles wide row fences across sequential read-buffer boundaries', async () => {
    const store = new MemoryObjects(), payload = 'é'.repeat(32500);
    const built = await buildPagedBinary(rows(Array.from({ length: 64 }, () => `12345678\t${payload}`)), store.sink,
      { ...config, maxDataBytes: 8 * 1024 ** 2 });
    let count = 0;
    const result = await validatePagedBinary(store, source, built.idx, { onRecord: async row => { expect(row.value).toBe(payload); count++; } });
    expect(count).toBe(64); expect(result.dataReads).toBe(4); expect(result.peakReadBytes).toBeLessThanOrEqual(32 * 65535);
  });
});
