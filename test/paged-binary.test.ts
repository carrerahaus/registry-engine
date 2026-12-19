import { afterEach, describe, expect, it } from 'vitest';
import { buildPagedBinary } from '../src/build/paged-binary.js';
import { parsePagedBinaryRoot, readPagedBinary } from '../src/paged-binary.js';
import { lookupId, lookupIds, lookupIdsPage, loadIndex, clearIndexCache } from '../src/lookup.js';
import type { SourceConfig } from '../src/source-config.js';
import type { BuildProgress } from '../src/build/progress.js';
import { MemoryObjects, rows } from './paged-fixture.js';

const config = { idLength: 8, idRegex: /^\d{8}$/, prefixLength: 2, fieldCount: 2, maxDataBytes: 512, pageEntries: 4 };
const source: SourceConfig = { country: 'xx', institution: 'test', dataset: 'paged', source: 'synthetic', baseName: 'paged-test',
  routePath: '/xx/test/paged', primaryId: { name: 'id', length: 8, regex: /^\d{8}$/, prefixLength: 2 },
  alternateIds: [], fieldNames: ['name', 'value'], searchFieldIndex: 0, multiRecord: true };
afterEach(() => clearIndexCache());

describe('paged binary output and ordinary lookup API', () => {
  it('splits one repeated ID across more than 256 physical objects, retaining every original row', async () => {
    const store = new MemoryObjects(), count = 5000, id = '12345678';
    const line = (i: number) => `${id}\tniño 😀 ${i}\t${i}`;
    const result = await buildPagedBinary(rows(Array.from({ length: count }, (_, i) => line(i))), store.sink, config);
    expect(result.dataObjects).toBeGreaterThan(256); expect(result.recordCount).toBe(count); expect(result.root.ids).toBe(1);
    expect(store.writes.filter(write => write.kind === 'binary-data').every(write => write.bytes <= 512)).toBe(true);
    expect(store.writes.at(-1)?.kind).toBe('binary-root');
    expect(parsePagedBinaryRoot(store.objects.get(`shards/${result.idx.hash}`)!)).toEqual(result.root);
    const all = await lookupIds(store, source, id);
    expect(all).toEqual(Array.from({ length: count }, (_, i) => ({ id, name: `niño 😀 ${i}`, value: String(i) })));
    expect(await lookupId(store, source, id)).toEqual(all[0]);
    // Every physical data cut appears in this exhaustive page walk. Page size
    // deliberately differs from fence/object limits, including the final tail.
    const paged: typeof all = [];
    for (let offset = 0; offset < count; offset += 19) {
      const page = await lookupIdsPage(store, source, id, { offset, limit: 19 });
      expect(page.total).toBe(count); expect(page.offset).toBe(offset);
      expect(page.nextOffset).toBe(offset + page.records.length < count ? offset + page.records.length : null);
      paged.push(...page.records);
    }
    expect(paged).toEqual(all);
    store.reads = [];
    expect((await lookupIdsPage(store, source, id, { offset: count - 2, limit: 1 })).records).toEqual([all[count - 2]]);
    expect(store.reads.length).toBeLessThan(12);
    expect(await lookupIdsPage(store, source, id, { offset: count, limit: 1 })).toEqual({ records: [], total: count, offset: count, nextOffset: null });
    expect(await lookupId(store, source, '99999999')).toBeNull();
    await expect(loadIndex(store, source)).rejects.toThrow('cannot be materialized');
  });

  it('splits a common prefix containing many IDs and preserves cross-ID cuts', async () => {
    const store = new MemoryObjects(), lines: string[] = [], expected = new Map<string, Record<string, string>[]>();
    for (let i = 0; i < 600; i++) {
      const id = '12' + String(i).padStart(6, '0'), records = [];
      for (let j = 0; j < i % 4 + 1; j++) { lines.push(`${id}\t${i}-${j}\té`); records.push({ id, name: `${i}-${j}`, value: 'é' }); }
      expected.set(id, records);
    }
    const result = await buildPagedBinary(rows(lines), store.sink, { ...config, maxDataBytes: 129, maxRecordsPerObject: 3 });
    expect(result.root.ids).toBe(600); expect(result.dataObjects).toBeGreaterThan(256);
    for (const [id, records] of expected) expect(await lookupIds(store, source, id)).toEqual(records);
    expect(store.writes.filter(write => write.kind === 'binary-data').every(write => write.bytes <= 129)).toBe(true);
  });

  it('pages an ID that needs multiple metadata segments inside one data object', async () => {
    const store = new MemoryObjects(), count = 9000;
    const built = await buildPagedBinary(rows(Array.from({ length: count }, (_, i) => `12345678\t${i}\t`)), store.sink,
      { ...config, maxDataBytes: 256 * 1024 });
    expect(built.dataObjects).toBe(1);
    for (const offset of [0, 31, 32, 4095, 4096, 8191, 8192, 8999]) {
      store.reads = [];
      const page = await lookupIdsPage(store, source, '12345678', { offset, limit: 1 });
      expect(page.records).toEqual([{ id: '12345678', name: String(offset), value: '' }]);
      expect(store.reads.filter(read => store.kinds.get(read.key) === 'binary-data')).toHaveLength(1);
      expect(store.reads.filter(read => store.kinds.get(read.key) === 'binary-data')[0].range!.length).toBeLessThan(1024);
    }
  });

  it.each([1, 2] as const)('keeps the %i-byte field codec, empty/missing fields, and Latin-1 IDs', async width => {
    const store = new MemoryObjects(), text = width === 2 ? 'á😀'.repeat(100) : 'á😀';
    const lines = ['é0000001\t' + text + '\t', 'é0000002\t', 'é0000003'];
    const result = await buildPagedBinary(rows(lines), store.sink, { ...config, idRegex: /^é\d{7}$/, fieldLengthBytes: width, maxDataBytes: 4096 });
    expect(await readPagedBinary(store, source, result.root, 'é0000001')).toMatchObject({ records: [{ id: 'é0000001', name: text, value: '' }] });
    for (const id of ['é0000002', 'é0000003']) expect((await readPagedBinary(store, source, result.root, id)).records).toEqual([{ id, name: '', value: '' }]);
  });

  it('handles an empty input and deterministic stateful regular expressions', async () => {
    const empty = new MemoryObjects(), result = await buildPagedBinary(rows([]), empty.sink, config);
    expect(result.root).toMatchObject({ records: 0, ids: 0, index: null }); expect(result.dataObjects).toBe(0);
    expect(await lookupId(empty, source, '12345678')).toBeNull(); clearIndexCache();
    const store = new MemoryObjects();
    const built = await buildPagedBinary(rows(['bad\tignored', '12345678\ta', '12345678\tb']), store.sink, { ...config, idRegex: /^\d{8}$/g });
    expect(built.recordCount).toBe(2);
  });

  it('awaits durable delivery before reading the next object and never publishes a root after failure', async () => {
    const store = new MemoryObjects(); let consumed = 0, unblock!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { unblock = resolve; });
    async function* input() { for (let i = 0; i < 20; i++) { consumed++; yield `12345678\t${i}\t${i}`; } }
    let first = true;
    const building = buildPagedBinary(input(), async (ref, bytes, kind) => {
      if (first) { first = false; const before = bytes.slice(); entered(); await gate; expect(bytes).toEqual(before); }
      await store.sink(ref, bytes, kind);
    }, { ...config, maxRecordsPerObject: 2 });
    await ready; expect(consumed).toBe(3); unblock(); await building;
    const failed = new MemoryObjects(); let dataPuts = 0, closed = false;
    async function* failedInput() { try { for (let i = 0; i < 20; i++) yield `12345678\t${i}`; } finally { closed = true; } }
    await expect(buildPagedBinary(failedInput(), async (ref, bytes, kind) => {
      if (kind === 'binary-data' && ++dataPuts === 2) throw new Error('upload lost');
      await failed.sink(ref, bytes, kind);
    }, { ...config, maxRecordsPerObject: 2 })).rejects.toThrow('upload lost');
    expect(closed).toBe(true); expect(failed.root).toBeUndefined();
  });

  it('rejects unrepresentable input and invalid budgets instead of truncating or overshooting', async () => {
    for (const [lines, options, error] of [
      [['12345679', '12345678'], {}, 'not sorted'],
      [['12345678\ta\tb\tc'], {}, 'undeclared'],
      [['12345678\t' + 'x'.repeat(600)], {}, 'maxDataBytes'],
      [['12345678\t' + 'x'.repeat(65536)], {}, 'row codec'],
      [['12345678\t' + 'x'.repeat(256)], { fieldLengthBytes: 1 }, 'field exceeds'],
      [[], { maxDataBytes: 0 }, 'budget'], [[], { pageEntries: 1 }, 'budget'],
    ] as const) {
      const store = new MemoryObjects();
      await expect(buildPagedBinary(rows(lines), store.sink, { ...config, ...options })).rejects.toThrow(error);
      expect(store.root).toBeUndefined();
    }
  });

  it('fails closed on incomplete data and codec mismatches', async () => {
    const store = new MemoryObjects(), result = await buildPagedBinary(rows(['12345678\tuno\t1', '12345678\tdos\t2']), store.sink, config);
    const object = store.writes.find(write => write.kind === 'binary-data')!, key = `shards/${object.hash}`, original = store.objects.get(key)!;
    store.objects.delete(key); await expect(lookupIds(store, source, '12345678')).rejects.toThrow('unavailable');
    store.objects.set(key, original.slice(1)); await expect(lookupIds(store, source, '12345678')).rejects.toThrow('Truncated');
    const wrong = original.slice(); wrong[2] = 57; store.objects.set(key, wrong);
    await expect(lookupIds(store, source, '12345678')).rejects.toThrow('mismatch');
    await expect(readPagedBinary(store, { ...source, fieldNames: [] }, result.root, '12345678')).rejects.toThrow('codec');
  });

  it('allows a fresh request to recover after a failed cold index load', async () => {
    const store = new MemoryObjects(); await buildPagedBinary(rows(['12345678\tname\tvalue']), store.sink, config);
    let fail = true;
    const backend = { get: async (...args: Parameters<typeof store.get>) => {
      if (args[0].endsWith('.idx') && fail) { fail = false; throw new Error('transient storage failure'); }
      return store.get(...args);
    } };
    await expect(lookupId(backend, source, '12345678')).rejects.toThrow('transient');
    expect(await lookupId(backend, source, '12345678')).toEqual({ id: '12345678', name: 'name', value: 'value' });
  });

  it('bounds completed decoded roots across many source generations', async () => {
    const store = new MemoryObjects(); await buildPagedBinary(rows(['12345678\tname\tvalue']), store.sink, config);
    for (let i = 0; i < 257; i++) await lookupId(store, { ...source, baseName: `cache-${i}` }, '12345678');
    const rootReads = () => store.reads.filter(read => read.key.endsWith('.idx')).length;
    expect(rootReads()).toBe(257);
    await lookupId(store, { ...source, baseName: 'cache-256' }, '12345678'); expect(rootReads()).toBe(257);
    await lookupId(store, { ...source, baseName: 'cache-0' }, '12345678'); expect(rootReads()).toBe(258);
  });

  it('reports streamed record progress only completes after durable root delivery', async () => {
    const store = new MemoryObjects(), events: BuildProgress[] = [];
    let rootAtCompletion = false;
    await buildPagedBinary(rows(['bad', '12345678\tname', '12345678\tother']), store.sink, { ...config, onProgress(event) {
      events.push(event); if (event.state === 'completed') rootAtCompletion = Boolean(store.root);
    } });
    expect(rootAtCompletion).toBe(true);
    expect(events[0]).toMatchObject({ stage: 'binary', completed: 0, total: null, unit: 'records', state: 'running' });
    expect(events.at(-1)).toMatchObject({ completed: 2, total: null, unit: 'records', state: 'completed' });
    events.length = 0;
    await expect(buildPagedBinary(rows(['12345678\tname']), async () => { throw new Error('upload failed'); },
      { ...config, onProgress: event => events.push(event) })).rejects.toThrow('upload failed');
    expect(events.some(event => event.state === 'completed')).toBe(false);
  });

  it('rejects incompatible legacy delivery options and isolates observer errors', async () => {
    for (const legacy of [{ maxShardBytes: 100 }, { onShardComplete: async () => {} }]) {
      const store = new MemoryObjects();
      await expect(buildPagedBinary(rows(['12345678\tname']), store.sink, { ...config, ...legacy } as never)).rejects.toThrow('immutable sink');
      expect(store.writes).toHaveLength(0);
    }
    const a = new MemoryObjects(), b = new MemoryObjects();
    const input = ['12345678\tname'];
    const plain = await buildPagedBinary(rows(input), a.sink, config);
    const observed = await buildPagedBinary(rows(input), b.sink, { ...config, onProgress() { throw new Error('observer failed'); } });
    expect(observed.idx).toEqual(plain.idx);
  });
});
