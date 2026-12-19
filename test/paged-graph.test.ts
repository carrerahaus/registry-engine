import { describe, expect, it } from 'vitest';
import { buildPagedBinary } from '../src/build/paged-binary.js';
import { putImmutable, PagedTreeBuilder } from '../src/build/paged-tree.js';
import { PagedTreeReader } from '../src/paged-tree.js';
import { walkPagedBinaryReferences, PAGED_BINARY_MAGIC, type RecordList } from '../src/paged-binary.js';
import { MemoryObjects, rows } from './paged-fixture.js';

const config = { idLength: 8, idRegex: /^\d{8}$/, fieldCount: 1, maxDataBytes: 128, pageEntries: 3 };
async function consume(values: ReturnType<typeof walkPagedBinaryReferences>) { const result = []; for await (const value of values) result.push(value); return result; }

describe('bounded paged binary graph reachability', () => {
  it('visits every root/page/data reference across long repeated IDs without reading record bodies', async () => {
    const store = new MemoryObjects(), input = Array.from({ length: 2500 }, (_, i) => `${String(Math.floor(i / 1000)).padStart(8, '0')}\tá😀${i}`);
    const built = await buildPagedBinary(rows(input), store.sink, config);
    const found = await consume(walkPagedBinaryReferences(store, built.idx));
    expect(new Set(found.map(value => value.ref.hash))).toEqual(new Set(store.writes.map(value => value.hash)));
    for (const read of store.reads) {
      expect(store.kinds.get(read.key)).not.toBe('binary-data'); expect(read.range!.length).toBeLessThanOrEqual(65536);
    }
    // A retention graph is still traversable if a leaf body is missing. The
    // later mark/list comparison detects missing payloads; this reader is not
    // a content certifier and never silently drops their references.
    const leaf = found.find(value => value.kind === 'binary-data')!.ref;
    store.objects.delete(`shards/${leaf.hash}`);
    expect((await consume(walkPagedBinaryReferences(store, built.idx))).some(value => value.ref.hash === leaf.hash)).toBe(true);
  });
  it('retains repeated physical chunks and empty roots without a growing seen set', async () => {
    const store = new MemoryObjects(), empty = await buildPagedBinary(rows([]), store.sink, config);
    expect(await consume(walkPagedBinaryReferences(store, empty.idx))).toEqual([{ ref: empty.idx, kind: 'binary-root' }]);
    const built = await buildPagedBinary(rows(Array.from({ length: 30 }, () => '12345678\tidentical')), store.sink,
      { ...config, maxRecordsPerObject: 3 });
    const leaves = (await consume(walkPagedBinaryReferences(store, built.idx))).filter(value => value.kind === 'binary-data');
    expect(leaves).toHaveLength(10); expect(new Set(leaves.map(value => value.ref.hash)).size).toBe(1);
  });
  it('rejects missing or corrupt root/index pages', async () => {
    const store = new MemoryObjects(), built = await buildPagedBinary(rows(['12345678\tone']), store.sink, config);
    const key = `shards/${built.root.index!.hash}`, original = store.objects.get(key)!;
    store.objects.delete(key); await expect(consume(walkPagedBinaryReferences(store, built.idx))).rejects.toThrow('unavailable');
    store.objects.set(key, original.slice(1)); await expect(consume(walkPagedBinaryReferences(store, built.idx))).rejects.toThrow();
    store.objects.set(key, original); store.objects.get(`shards/${built.idx.hash}`)![0] ^= 1;
    await expect(consume(walkPagedBinaryReferences(store, built.idx))).rejects.toThrow('checksum or extent');
  });
  it.each(['leading-gap', 'trailing-gap', 'identifier-length'])('refuses a hash-valid incomplete graph: %s', async fault => {
    const store = new MemoryObjects(), built = await buildPagedBinary(rows(['12345678\tone', '12345678\ttwo']), store.sink, config);
    const entry = (await new PagedTreeReader(store).find(built.root.index, '12345678'))!;
    const original = (entry.value as RecordList).inline!, raw = store.objects.get(`shards/${original.ref.hash}`)!;
    const cut = raw[0] | raw[1] << 8, skip = fault === 'leading-gap' ? cut : 0, length = fault === 'trailing-gap' ? cut : original.length - skip;
    const segment = { ...original, offset: skip, length, count: 1, fences: [[skip, length, 1]] as Array<[number, number, number]> };
    const tree = new PagedTreeBuilder(store.sink); await tree.append(fault === 'identifier-length' ? 'short' : '12345678', { count: 1, inline: segment }, 1);
    const root = { ...built.root, records: 1, index: await tree.finish() };
    const idx = await putImmutable(store.sink, Buffer.from(PAGED_BINARY_MAGIC + JSON.stringify(root)), 'binary-root');
    await expect(consume(walkPagedBinaryReferences(store, idx))).rejects.toThrow();
  });
});
