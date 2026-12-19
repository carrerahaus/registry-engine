import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadReference, clearReferenceCache, referenceCacheUsage, MAX_REFERENCE_BYTES } from '../src/reference';
import type { Storage } from '../src/storage';

const payload = (label: string) => new TextEncoder().encode(JSON.stringify({ fields: ['name'], rows: { '001': [label] } })).buffer;
const backend = (label: string, generation: string | null = 'a'.repeat(64)): Storage => ({
  getSourceCacheGeneration: async () => generation,
  get: vi.fn(async () => ({ arrayBuffer: async () => payload(label) })),
});
afterEach(() => clearReferenceCache());
describe('generation-bound bounded reference tables', () => {
  it('isolates generations/backends and reuses only completed immutable tables', async () => {
    const old = backend('old'), current = backend('current', 'b'.repeat(64)), other = backend('other backend', 'c'.repeat(64));
    const first = await loadReference(old, 'generic-table');
    expect(await loadReference(old, 'generic-table')).toBe(first); expect(old.get).toHaveBeenCalledTimes(1);
    expect((await loadReference(current, 'generic-table')).get('001')).toEqual({ name: 'current' });
    expect((await loadReference(other, 'generic-table')).get('001')).toEqual({ name: 'other backend' });
    expect(first.get('001')).toEqual({ name: 'old' });
  });
  it.each(['absent', 'null'] as const)('never shares mutable legacy tables: %s generation', async mode => {
    const storage = backend('legacy', null); if (mode === 'absent') delete storage.getSourceCacheGeneration;
    expect(await loadReference(storage, 'generic-table')).not.toBe(await loadReference(storage, 'generic-table'));
    expect(storage.get).toHaveBeenCalledTimes(2); expect(referenceCacheUsage().entries).toBe(0);
  });
  it('does not share in-flight I/O between independent requests', async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const one = backend('first'), two = backend('second');
    one.get = async () => { entered(); await gate; return { arrayBuffer: async () => payload('first') }; };
    const pending = loadReference(one, 'generic-table'); await started;
    expect((await loadReference(two, 'generic-table')).get('001')).toEqual({ name: 'second' });
    release(); expect((await pending).get('001')).toEqual({ name: 'first' });
  });
  it('does not poison a future load after failure or let a late old version replace the new one', async () => {
    const failed = backend('valid'); vi.mocked(failed.get).mockRejectedValueOnce(new Error('denied'));
    await expect(loadReference(failed, 'generic-table')).rejects.toThrow('denied');
    expect((await loadReference(failed, 'generic-table')).get('001')).toEqual({ name: 'valid' });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const old = backend('old', 'b'.repeat(64)), latest = backend('latest', 'c'.repeat(64));
    old.get = async () => { await gate; return { arrayBuffer: async () => payload('old') }; };
    const pending = loadReference(old, 'generic-table');
    await loadReference(latest, 'generic-table'); release(); await pending;
    expect((await loadReference(latest, 'generic-table')).get('001')).toEqual({ name: 'latest' });
  });
  it('prevents a cleared in-flight load refilling the cache', async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const storage = backend('late'); storage.get = async () => { entered(); await gate; return { arrayBuffer: async () => payload('late') }; };
    const pending = loadReference(storage, 'generic-table'); await started; clearReferenceCache('generic-table'); release(); await pending;
    expect(referenceCacheUsage().entries).toBe(0);
  });
  it('protects cached fields and rows from caller mutation and inherited properties', async () => {
    const table = await loadReference(backend('safe'), 'generic-table'); table.fields[0] = 'changed';
    table.get('001')!.name = 'changed'; expect(table.get('001')).toEqual({ name: 'safe' }); expect(table.get('toString')).toBeNull();
  });
  it.each([1, 100_000])('bounds completed cache bytes and entries with %s-byte values', async length => {
    for (let i = 0; i < 140; i++) await loadReference(backend('x'.repeat(length), i.toString(16).padStart(64, '0')), 'generic-table');
    expect(referenceCacheUsage().bytes).toBeLessThanOrEqual(referenceCacheUsage().maxBytes);
    expect(referenceCacheUsage().entries).toBeLessThanOrEqual(128);
    if (length === 1) expect(referenceCacheUsage().entries).toBe(128);
  });
  it.each(['oversized-head', 'oversized-body', 'changed-extent', 'invalid-utf8', 'wrong-shape', 'wrong-row', 'fields', 'rows', 'generation'] as const)(
    'rejects invalid or unbounded input: %s', async fault => {
      const storage = backend('test');
      const body = fault === 'oversized-body' ? new Uint8Array(MAX_REFERENCE_BYTES + 1).buffer : fault === 'invalid-utf8' ? Uint8Array.of(255).buffer
        : fault === 'wrong-shape' ? new TextEncoder().encode('{}').buffer
        : fault === 'wrong-row' ? new TextEncoder().encode('{"fields":["name"],"rows":{"001":[1]}}').buffer
        : fault === 'fields' ? new TextEncoder().encode(JSON.stringify({ fields: Array.from({ length: 65 }, (_, i) => `field${i}`), rows: {} })).buffer
        : fault === 'rows' ? new TextEncoder().encode(JSON.stringify({ fields: ['name'], rows: Object.fromEntries(Array.from({ length: 100_001 }, (_, i) => [String(i), ['']])) })).buffer : payload('test');
      const read = vi.fn(async () => body);
      storage.get = async () => ({ arrayBuffer: read, ...(fault === 'oversized-head' ? { byteLength: MAX_REFERENCE_BYTES + 1 } : fault === 'changed-extent' ? { byteLength: body.byteLength + 1 } : {}) });
      if (fault === 'generation') storage.getSourceCacheGeneration = async () => 'unbound';
      await expect(loadReference(storage, 'generic-table')).rejects.toThrow();
      if (fault === 'oversized-head' || fault === 'generation') expect(read).not.toHaveBeenCalled();
      expect(referenceCacheUsage().entries).toBe(0);
    });
});
