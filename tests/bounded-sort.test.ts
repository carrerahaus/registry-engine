import { describe, expect, it } from 'vitest';
import { boundedSort, type SortRunStore } from '../src/build/bounded-sort.js';
async function* rows(lines: string[]) { yield* lines; }
async function collect(lines: AsyncIterable<string>) { const result: string[] = []; for await (const line of lines) result.push(line); return result; }
function fixture() {
  let next = 0, peak = 0, failAt = 0, writes = 0;
  const runs = new Map<number, string[]>();
  const store: SortRunStore<number> = {
    async write(lines) {
      const contents = await collect(lines);
      if (++writes === failAt) throw new Error('injected store failure');
      runs.set(++next, contents); peak = Math.max(peak, runs.size); return next;
    },
    async *read(run) { const contents = runs.get(run); if (!contents) throw new Error('run discarded early'); yield* contents; },
    async remove(run) { runs.delete(run); },
  };
  return { store, runs, peak: () => peak, writes: () => writes, failAt: (at: number) => { failAt = at; } };
}
describe('bounded external sort', () => {
  it('sorts many runs with logarithmic live handles and cleans up', async () => {
    const f = fixture();
    const input = Array.from({ length: 2049 }, (_, n) => String(2049 - n).padStart(5, '0'));
    expect(await collect(boundedSort(rows(input), f.store, { memoryBytes: 512 }))).toEqual(input.toSorted());
    expect(f.writes()).toBeGreaterThan(1000); expect(f.peak()).toBeLessThanOrEqual(13); expect(f.runs.size).toBe(0);
  });
  it('preserves stable key ties and deduplicates only by the configured key', async () => {
    const f = fixture(), input = ['b\tfirst', 'a\tfirst', 'b\tsecond', 'a\tsecond', 'c\tfirst'];
    const compare = (a: string, b: string) => a[0].localeCompare(b[0]);
    expect(await collect(boundedSort(rows(input), f.store, { memoryBytes: 512, compare, unique: true })))
      .toEqual(['a\tfirst', 'b\tfirst', 'c\tfirst']); expect(f.runs.size).toBe(0);
  });
  it('uses UTF-8 byte order for accented, supplementary and empty records', async () => {
    const f = fixture(), input = ['𐀀', 'é', '', '\ue000', 'a', 'é'];
    expect(await collect(boundedSort(rows(input), f.store, { memoryBytes: 512 })))
      .toEqual([...input].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(f.runs.size).toBe(0);
  });
  it('cleans up on store/input failures and early consumer cancellation', async () => {
    const f = fixture(); f.failAt(4);
    await expect(collect(boundedSort(rows(Array.from({ length: 20 }, (_, n) => String(n))), f.store,
      { memoryBytes: 512 }))).rejects.toThrow('injected store failure'); expect(f.runs.size).toBe(0);
    const g = fixture();
    async function* failing() { for (let i = 0; i < 10; i++) yield String(i); throw new Error('input interrupted'); }
    await expect(collect(boundedSort(failing(), g.store, { memoryBytes: 512 }))).rejects.toThrow('input interrupted');
    expect(g.runs.size).toBe(0);
    const h = fixture();
    for await (const _ of boundedSort(rows(['3', '2', '1', '0']), h.store, { memoryBytes: 512 })) break;
    expect(h.runs.size).toBe(0);
  });
  it('rejects invalid budgets and oversized records before writing them', async () => {
    const f = fixture();
    await expect(collect(boundedSort(rows(['x'.repeat(200)]), f.store, { memoryBytes: 512 }))).rejects.toThrow('maxLineBytes');
    await expect(collect(boundedSort(rows(['x']), f.store, { memoryBytes: 1 }))).rejects.toThrow('budget');
    expect(f.writes()).toBe(0);
    expect(await collect(boundedSort(rows([]), f.store))).toEqual([]);
  });
});
