import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSearchCache, resolveQuery, searchCacheUsage } from '../src/search';
import type { Storage } from '../src/storage';
import type { SourceConfig } from '../src/source-config';

const source = (baseName = 'test') => ({ baseName } as SourceConfig);
// Virtual dictionary: only requested ranges are generated; no source download,
// parser, builder or large index file is involved in these runtime tests.
function virtualStorage(termCount = 10_000): Storage {
  return {
    get: vi.fn(async (_key, options) => {
      const { offset, length } = options!.range!;
      const buf = new ArrayBuffer(length);
      const view = new DataView(buf);
      if (offset === 0) {
        new Uint8Array(buf).set([0x4c, 0x53, 0x52, 0x33]);
        view.setUint32(4, termCount, true);
        view.setUint32(12, 100_000, true);
      } else {
        const first = (offset - 16) / 32;
        for (let i = 0; i < length / 32; i++) {
          new Uint8Array(buf, i * 32, 22).set(new TextEncoder().encode(`term${String(first + i).padStart(7, '0')}`));
          view.setUint32(i * 32 + 24, (first + i) * 128, true);
          view.setUint32(i * 32 + 28, 1, true);
        }
      }
      return { arrayBuffer: async () => buf };
    }),
  };
}

function withDirectory(storage: Storage, termCount: number): Storage {
  storage.getSearchDirectory = vi.fn(async () => {
    const buf = new ArrayBuffer(24 + Math.ceil(termCount / 2048) * 22);
    const view = new DataView(buf);
    new Uint8Array(buf).set(new TextEncoder().encode('LSD1'));
    view.setUint32(4, 2048, true);
    new Uint8Array(buf, 8, 4).set(new TextEncoder().encode('LSR3'));
    view.setUint32(12, termCount, true);
    view.setUint32(20, 100_000, true);
    for (let page = 0; page < Math.ceil(termCount / 2048); page++) {
      new Uint8Array(buf, 24 + page * 22, 22).set(new TextEncoder().encode(`term${String(page * 2048).padStart(7, '0')}`));
    }
    return { arrayBuffer: async () => buf };
  });
  return storage;
}

beforeEach(() => clearSearchCache());
describe('range-backed dictionary', () => {
  it('uses one dictionary page on a cold miss in a 2.4-million-term index', async () => {
    const plain = virtualStorage(2_400_000);
    const before = await resolveQuery(plain, source(), 'term2399999');
    clearSearchCache();
    const sparse = withDirectory(virtualStorage(2_400_000), 2_400_000);
    const after = await resolveQuery(sparse, source(), 'term2399999');
    expect(after).toEqual(before);
    expect(vi.mocked(sparse.get).mock.calls).toHaveLength(1);
    expect(vi.mocked(sparse.getSearchDirectory!).mock.calls).toHaveLength(1);
    expect(vi.mocked(plain.get).mock.calls.length).toBeGreaterThan(8);
  });

  it('preserves prefixes, boundary terms and misses with sparse fences', async () => {
    for (const query of ['term000204', 'term0002048', 'term0002047x', 'term0000000', 'term0009999', 'aaa', 'zzz']) {
      clearSearchCache();
      const expected = await resolveQuery(virtualStorage(), source(), query);
      clearSearchCache();
      expect(await resolveQuery(withDirectory(virtualStorage(), 10_000), source(), query)).toEqual(expected);
    }
  });

  it('falls back when a storage adapter has no published directory', async () => {
    const storage = virtualStorage();
    storage.getSearchDirectory = async () => null;
    expect(await resolveQuery(storage, source(), 'term000204')).toHaveProperty('tokens');
  });

  it('rejects a corrupt directory before reading mismatched pages', async () => {
    const storage = virtualStorage();
    storage.getSearchDirectory = async () => ({ arrayBuffer: async () => new ArrayBuffer(24) });
    await expect(resolveQuery(storage, source(), 'term000204')).rejects.toThrow('Invalid search directory');
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('bounds sparse directory memory across many sources', async () => {
    const storage = withDirectory(virtualStorage(2_400_000), 2_400_000);
    for (let i = 0; i < 100; i++) await resolveQuery(storage, source(`sparse-${i}`), 'term2399999');
    expect(searchCacheUsage().directoryBytes).toBeLessThanOrEqual(1024 * 1024);
  });

  it('finds a prefix across a page boundary with the existing binary format', async () => {
    const storage = virtualStorage();
    const result = await resolveQuery(storage, source(), 'term000204');
    expect('tokens' in result && result.tokens[0].instructions.map(e => e.term)).toEqual(
      Array.from({ length: 10 }, (_, i) => `term000204${i}`),
    );
    expect(vi.mocked(storage.get).mock.calls.every(([, options]) => options!.range!.length <= 65_536)).toBe(true);
  });

  it('keeps concurrent request I/O independent and retries after a failed header', async () => {
    const storage = virtualStorage();
    vi.mocked(storage.get).mockRejectedValueOnce(new Error('temporary'));
    await expect(resolveQuery(storage, source(), 'term000204')).rejects.toThrow('temporary');
    await Promise.all([resolveQuery(storage, source(), 'term000204'), resolveQuery(storage, source(), 'term000204')]);
    const reads = vi.mocked(storage.get).mock.calls.slice(1).map(([key, opt]) => `${key}:${opt!.range!.offset}`);
    expect(new Set(reads).size).toBeLessThan(reads.length);
    expect(searchCacheUsage().dictionaryBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('bounds retained memory while alternating many country dictionaries', async () => {
    const storage = virtualStorage(1_000_000);
    for (let i = 0; i < 30; i++) await resolveQuery(storage, source(`country-${i}`), 'term0500000');
    expect(searchCacheUsage().dictionaryBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(searchCacheUsage().pages).toBeGreaterThan(0);
    clearSearchCache();
    expect(searchCacheUsage().dictionaryBytes).toBe(0);
  });
});
