import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PagedTreeBuilder } from '../src/build/paged-tree.js';
import { PagedTreeReader, compareKeys, TREE_PAGE_BYTES, TREE_PAGE_ENTRIES } from '../src/paged-tree.js';
import { MemoryObjects } from './paged-fixture.js';

describe('bounded immutable ordered tree', () => {
  it('permits a complete leaf root whose summary would require an unnecessary oversized parent',async()=>{
    const store=new MemoryObjects(),builder=new PagedTreeBuilder(store.sink,{pageBytes:1024});
    const key='\u0000'.repeat(96);await builder.append(key,'value');
    const root=(await builder.finish())!;
    expect(root.level).toBe(0);expect(store.writes).toHaveLength(1);
    expect(store.writes[0].bytes).toBeLessThanOrEqual(1024);
    expect((await new PagedTreeReader(store).find(root,key))?.value).toBe('value');
  });

  it('still refuses an actual parent that cannot fit one escaped child summary',async()=>{
    const store=new MemoryObjects(),builder=new PagedTreeBuilder(store.sink,{pageBytes:1024});
    await builder.append('a'+'\u0000'.repeat(96),'value');
    await builder.append('b'+'\u0000'.repeat(96),'value');
    await expect(builder.finish()).rejects.toThrow('byte limit');
    expect(store.writes.every(write=>write.bytes<=1024)).toBe(true);
  });

  it('owns serialized entry values and admitted budgets while packing exact escaped UTF-8 byte cuts',async()=>{
    const store=new MemoryObjects(),options={pageBytes:1024,pageEntries:256};
    const builder=new PagedTreeBuilder(store.sink,options),value={text:'first'};
    await builder.append('0000',value);value.text='mutated';options.pageBytes=1024**3;options.pageEntries=1000000;
    for(let n=1;n<100;n++)await builder.append(String(n).padStart(4,'0'),{text:'é😀"\\'.repeat(n%7+1)});
    const root=(await builder.finish())!,reader=new PagedTreeReader(store);
    expect((await reader.find(root,'0000'))?.value).toEqual({text:'first'});
    expect(store.writes.every(write=>write.bytes<=1024)).toBe(true);
    let count=0;for await(const item of reader.walk(root))if(item.page.type==='leaf')for(const entry of item.page.entries){
      if(count)expect(entry.value).toEqual({text:'é😀"\\'.repeat(count%7+1)});count++;
    }
    expect(count).toBe(100);
  });

  it('seeks capped key ranges across leaves without scanning unrelated pages or counting row weights',async()=>{
    const store=new MemoryObjects(),builder=new PagedTreeBuilder(store.sink,{pageEntries:4});
    for(let n=0;n<1000;n++)await builder.append(String(n).padStart(5,'0'),{n},n+1);
    const root=(await builder.finish())!,reader=new PagedTreeReader(store,0);
    store.reads=[];const found=[];
    for await(const entry of reader.range(root,{gte:'00990',lt:'00998',limit:5}))found.push(entry.key);
    expect(found).toEqual(['00990','00991','00992','00993','00994']);
    expect(store.reads.length).toBeLessThan(15);
    store.reads=[];
    const collect=async()=>{for await(const _ of reader.range(root,{gte:'1',lt:'0',limit:1})){};};
    await expect(collect()).rejects.toThrow('key range');expect(store.reads).toEqual([]);
  });

  it.each([0, 500])('packs default pages within both codec bounds for %i-byte values', async length => {
    const store = new MemoryObjects(), builder = new PagedTreeBuilder(store.sink), count = 1_000;
    for (let n = 0; n < count; n++) await builder.append(String(n).padStart(8, '0'), 'x'.repeat(length));
    const root = (await builder.finish())!, reader = new PagedTreeReader(store, 0);
    let seen = 0, leaves = 0, firstLeaf = 0;
    for await (const item of reader.walk(root)) {
      expect(item.ref.bytes).toBeLessThanOrEqual(TREE_PAGE_BYTES);
      if (item.page.type !== 'leaf') continue;
      if (!leaves++) firstLeaf = item.page.entries.length;
      expect(item.page.entries.length).toBeLessThanOrEqual(TREE_PAGE_ENTRIES);
      for (const entry of item.page.entries) {
        expect(entry.key).toBe(String(seen++).padStart(8, '0')); expect(entry.value).toBe('x'.repeat(length));
      }
    }
    expect(seen).toBe(count);
    if (!length) { expect(firstLeaf).toBe(TREE_PAGE_ENTRIES); expect(leaves).toBe(Math.ceil(count / TREE_PAGE_ENTRIES)); }
    else { expect(firstLeaf).toBeLessThan(TREE_PAGE_ENTRIES); expect(firstLeaf).toBeGreaterThan(100); }
  });

  it('streams deep pages, preserves UTF-8 order, and selects weighted boundaries', async () => {
    const store = new MemoryObjects(), builder = new PagedTreeBuilder(store.sink, { pageEntries: 3, pageBytes: 4096 });
    const keys = [...Array.from({ length: 513 }, (_, i) => String(i).padStart(4, '0')), 'é', 'ñ', 'Ā', '😀'].sort(compareKeys);
    const weights = keys.map((_, i) => i % 5 + 1);
    for (let i = 0; i < keys.length; i++) await builder.append(keys[i], { ordinal: i }, weights[i]);
    const root = (await builder.finish())!;
    expect(root.level).toBeGreaterThan(3); expect(root.items).toBe(keys.length);
    expect(root.weight).toBe(weights.reduce((a, b) => a + b));
    expect(store.writes.every(write => write.bytes <= 4096)).toBe(true);
    const reader = new PagedTreeReader(store, 8192);
    for (const i of [0, 1, 2, 3, 8, 26, 80, 242, keys.length - 1]) {
      expect(await reader.find(root, keys[i])).toEqual({ key: keys[i], value: { ordinal: i }, weight: weights[i] });
      const offset = weights.slice(0, i).reduce((a, b) => a + b, 0) + weights[i] - 1;
      const selected = [];
      for await (const entry of reader.slice(root, offset, 2)) selected.push(entry);
      expect(selected[0]).toMatchObject({ entry: { key: keys[i] }, skip: weights[i] - 1, take: 1 });
      if (i + 1 < keys.length) expect(selected[1]).toMatchObject({ entry: { key: keys[i + 1] }, skip: 0, take: 1 });
    }
    expect(await reader.find(root, 'missing')).toBeNull();
  });

  it('handles empty trees and safe counts beyond uint32 without truncation', async () => {
    const store = new MemoryObjects(); expect(await new PagedTreeBuilder(store.sink).finish()).toBeNull();
    const builder = new PagedTreeBuilder(store.sink); await builder.append('a', 1, 2 ** 32 + 17); await builder.append('b', 2, 3);
    const root = (await builder.finish())!, selected = [];
    for await (const entry of new PagedTreeReader(store).slice(root, 2 ** 32 + 16, 3)) selected.push(entry);
    expect(selected.map(item => [item.entry.key, item.skip, item.take])).toEqual([['a', 2 ** 32 + 16, 1], ['b', 0, 2]]);
    await expect(builder.append('c', 3)).rejects.toThrow('closed');
  });

  it('rejects duplicate/unordered keys, unsafe counts and oversized leaf values', async () => {
    const store = new MemoryObjects(), builder = new PagedTreeBuilder(store.sink, { pageBytes: 1024 });
    await builder.append('b', 1);
    await expect(builder.append('b', 2)).rejects.toThrow('ordered');
    await expect(builder.append('a', 2)).rejects.toThrow('ordered');
    await expect(builder.append('c', 2, Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow('count');
    await expect(builder.append('c', 'x'.repeat(2000))).rejects.toThrow('byte limit');
  });

  it('fails closed on missing, truncated, corrupt and semantically false pages', async () => {
    const store = new MemoryObjects(), builder = new PagedTreeBuilder(store.sink); await builder.append('key', 'value');
    const root = (await builder.finish())!, key = `shards/${root.hash}`, original = store.objects.get(key)!;
    store.objects.delete(key); await expect(new PagedTreeReader(store).find(root, 'key')).rejects.toThrow('unavailable');
    store.objects.set(key, original.slice(1)); await expect(new PagedTreeReader(store).find(root, 'key')).rejects.toThrow('Truncated');
    const changed = original.slice(); changed[changed.length - 2] ^= 1; store.objects.set(key, changed);
    await expect(new PagedTreeReader(store).find(root, 'key')).rejects.toThrow('checksum');
    store.objects.set(key, original);
    await expect(new PagedTreeReader(store).find({ ...root, weight: 2 }, 'key')).rejects.toThrow('summary');
    const reader = new PagedTreeReader(store); await reader.find(root, 'key');
    await expect(reader.find({ ...root, bytes: root.bytes + 1 }, 'key')).rejects.toThrow('extent');
    await expect(reader.find({ ...root, weight: 2 }, 'key')).rejects.toThrow('summary');
    const malformed = Buffer.from(JSON.stringify({ version: 1, type: 'leaf', entries: [{ key: 'z', weight: 1 }, { key: 'a', weight: 1 }] }));
    const hash = createHash('sha256').update(malformed).digest('hex'); store.objects.set(`shards/${hash}`, malformed);
    await expect(reader.page({ ...root, hash, bytes: malformed.length })).rejects.toThrow('Unordered');
  });

  it('bounds uncached traversal to a path and honors cache byte budgets', async () => {
    const store = new MemoryObjects(), builder = new PagedTreeBuilder(store.sink, { pageEntries: 4 });
    for (let i = 0; i < 1000; i++) await builder.append(String(i).padStart(5, '0'), i);
    const root = (await builder.finish())!, reader = new PagedTreeReader(store, 0);
    store.reads = []; await reader.find(root, '00999'); expect(store.reads.length).toBe(root.level + 1);
    const count = store.reads.length; await reader.find(root, '00999'); expect(store.reads.length).toBe(count * 2);
    expect(store.reads.every(read => read.range && read.range.length <= 65536)).toBe(true);
  });

  it('propagates sink failure without producing a root', async () => {
    let puts = 0;
    const builder = new PagedTreeBuilder(async () => { if (++puts === 2) throw new Error('backend down'); }, { pageEntries: 2 });
    await builder.append('a', 1); await builder.append('b', 2); await builder.append('c', 3);
    await expect(builder.finish()).rejects.toThrow('backend down');
  });
});
