import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPagedBinary } from '../src/build/paged-binary.js';
import { lookupIdsPage, clearIndexCache } from '../src/lookup.js';
import { searchByName, clearSearchCache, searchCacheUsage } from '../src/search.js';
import type { SourceConfig } from '../src/source-config.js';
import type { Storage } from '../src/storage.js';
import { MemoryObjects, rows } from './paged-fixture.js';

const source: SourceConfig = { country: 'xx', institution: 'test', dataset: 'generation', source: 'synthetic', baseName: 'generation-test',
  routePath: '/xx/test/generation', primaryId: { name: 'id', length: 8, regex: /^\d{8}$/, prefixLength: 2 },
  alternateIds: [], fieldNames: ['name'], searchFieldIndex: 0, multiRecord: true };
const a = { ...source, cacheGeneration: 'a'.repeat(64) }, b = { ...source, cacheGeneration: 'b'.repeat(64) };
afterEach(() => { clearIndexCache(); clearSearchCache(); });
async function binary(name: string) {
  const store = new MemoryObjects();
  await buildPagedBinary(rows([`12345678\t${name}`]), store.sink, { idLength: 8, idRegex: /^\d{8}$/, fieldCount: 1, maxDataBytes: 128 });
  return store;
}
function search(name: string, term = 'acme'): Storage & { get: ReturnType<typeof vi.fn> } {
  const index = new Uint8Array(48), view = new DataView(index.buffer);
  index.set(new TextEncoder().encode('LSR3')); view.setUint32(4, 1, true); view.setUint32(12, 1, true);
  index.set(new TextEncoder().encode(term), 16); view.setUint32(44, 1, true);
  const posting = new Uint8Array(128), id = new TextEncoder().encode('12345678'), label = new TextEncoder().encode(name);
  posting[0] = id.length; posting.set(id, 1); posting[26] = label.length; posting.set(label, 27);
  return { get: vi.fn(async (key: string, options?: { range?: { offset: number; length: number } }) => {
    const all = key.endsWith('.idx') ? index : posting;
    const bytes = options?.range ? all.slice(options.range.offset, options.range.offset + options.range.length) : all.slice();
    return { arrayBuffer: async () => bytes.buffer };
  }) };
}

describe('immutable source generations', () => {
  it('resolves adapter generations automatically for existing lookup and search callers', async () => {
    const old = await binary('OLD'), fresh = await binary('NEW');
    const oldResolved = Object.assign(old, { resolveSource: async () => a });
    const newResolved = Object.assign(fresh, { resolveSource: async () => b });
    expect((await lookupIdsPage(oldResolved, source, '12345678', { offset: 0, limit: 1 })).records[0].name).toBe('OLD');
    expect((await lookupIdsPage(newResolved, source, '12345678', { offset: 0, limit: 1 })).records[0].name).toBe('NEW');
    const oldSearch = search('ACME OLD'), newSearch = search('ACME NEW');
    oldSearch.resolveSource = async () => a; newSearch.resolveSource = async () => b;
    expect(((await searchByName(oldSearch, source, 'acme')) as Record<string, string>[])[0].name).toBe('ACME OLD');
    expect(((await searchByName(newSearch, source, 'acme')) as Record<string, string>[])[0].name).toBe('ACME NEW');
  });
  it.each([true, false])('isolates a late old index load across a publication (explicit generation: %s)', async explicit => {
    const old = await binary('OLD'), fresh = await binary('NEW');
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const delayed: Storage = { async get(key, options) {
      if (key.endsWith('.idx')) { entered(); await wait; }
      return old.get(key, options);
    } };
    const oldSource = explicit ? a : source, newSource = explicit ? b : source;
    const pending = lookupIdsPage(delayed, oldSource, '12345678', { offset: 0, limit: 1 });
    await started;
    if (!explicit) clearIndexCache(source.baseName);
    expect((await lookupIdsPage(fresh, newSource, '12345678', { offset: 0, limit: 1 })).records[0].name).toBe('NEW');
    release(); expect((await pending).records[0].name).toBe('OLD');
    expect((await lookupIdsPage(fresh, newSource, '12345678', { offset: 0, limit: 1 })).records[0].name).toBe('NEW');
    expect(fresh.reads.filter(read => read.key.endsWith('.idx'))).toHaveLength(1);
    clearIndexCache(source.baseName);
    await lookupIdsPage(fresh, newSource, '12345678', { offset: 0, limit: 1 });
    expect(fresh.reads.filter(read => read.key.endsWith('.idx'))).toHaveLength(2);
  });
  it('disables shared index caches for mutable storage without a generation', async () => {
    const old = await binary('OLD'), fresh = await binary('NEW'), mutable = { ...source, cacheGeneration: null };
    expect((await lookupIdsPage(old, mutable, '12345678', { offset: 0, limit: 1 })).records[0].name).toBe('OLD');
    expect((await lookupIdsPage(fresh, mutable, '12345678', { offset: 0, limit: 1 })).records[0].name).toBe('NEW');
    await lookupIdsPage(fresh, mutable, '12345678', { offset: 0, limit: 1 });
    expect(fresh.reads.filter(read => read.key.endsWith('.idx'))).toHaveLength(2);
  });
  it.each(['acme', 'zenith'])('isolates dictionaries and postings when the new term is %s', async term => {
    const old = search('ACME OLD'), fresh = search('ACME NEW', term);
    expect(((await searchByName(old, a, 'acme')) as Record<string, string>[])[0].name).toBe('ACME OLD');
    expect(((await searchByName(fresh, b, term)) as Record<string, string>[])[0].name).toBe('ACME NEW');
    const reads = fresh.get.mock.calls.length;
    await searchByName(fresh, b, term); expect(fresh.get.mock.calls.length).toBe(reads);
    clearSearchCache(source.baseName);
    await searchByName(fresh, b, term); expect(fresh.get.mock.calls.length).toBeGreaterThan(reads);
  });
  it('does not share mutable dictionaries, directory pages or posting lists', async () => {
    const mutable = { ...source, cacheGeneration: null };
    expect(((await searchByName(search('ACME OLD'), mutable, 'acme')) as Record<string, string>[])[0].name).toBe('ACME OLD');
    expect(((await searchByName(search('ACME NEW'), mutable, 'acme')) as Record<string, string>[])[0].name).toBe('ACME NEW');
    expect(searchCacheUsage()).toEqual({ dictionaryBytes: 0, directoryBytes: 0, postingBytes: 0, pages: 0 });
  });
});
