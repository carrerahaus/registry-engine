import { describe, it, expect } from 'vitest';
import { countSortedMatches } from '../src/build/sorted-matches.js';
async function* rows<T>(items: T[]) { yield* items; }
async function collect<T>(input: AsyncIterable<T>) { const result: T[] = []; for await (const value of input) result.push(value); return result; }

describe('bounded distinct sorted matches', () => {
  it.each(['country-a', 'country-b'])('counts distinct matches for %s with duplicates, gaps and repeated primary keys', async source => {
    const primary = ['a', 'b', 'b', 'c', 'z'].map(key => ({ source, key }));
    const secondary = [['0', 'skip'], ['b', '1'], ['b', '1'], ['b', '2'], ['y', 'skip']] as const;
    const emitted: string[] = [];
    const result = await collect(countSortedMatches(rows(primary), rows([...secondary]), { key: value => value.key,
      onMatch: (left, value) => { emitted.push(left.key + ':' + value); } }));
    expect(result.map(value => value.count)).toEqual([0, 2, 2, 0, 0]);
    expect(result.map(value => value.primary)).toEqual(primary); expect(emitted).toEqual(['b:1', 'b:2']);
  });
  it('processes one very large group using a scalar count and awaited delivery', async () => {
    let produced = 0, delivered = 0;
    async function* pairs(): AsyncGenerator<readonly [string, string]> {
      for (let n = 0; n < 100_000; n++) { produced++; yield ['same', String(n).padStart(8, '0')]; }
    }
    const result = await collect(countSortedMatches(rows(['same']), pairs(), { key: value => value, onMatch: async (_left, value) => {
      expect(produced).toBe(delivered + 1); expect(value).toBe(String(delivered++).padStart(8, '0')); await Promise.resolve();
    } }));
    expect(result).toEqual([{ primary: 'same', count: 100_000 }]); expect(delivered).toBe(100_000);
  }, 20_000);
  it('uses UTF-8 byte order for Unicode keys and values', async () => {
    const keys = ['\ue000', '😀'];
    expect((await collect(countSortedMatches(rows(keys), rows(keys.map(key => [key, 'ü'] as const)), { key: value => value }))).map(value => value.count)).toEqual([1, 1]);
  });
  it('rejects unsorted keys, unsorted values, bounds and invalid Unicode including unused tails', async () => {
    await expect(collect(countSortedMatches(rows(['b', 'a']), rows([]), { key: value => value }))).rejects.toThrow('Primary');
    await expect(collect(countSortedMatches(rows(['a']), rows([['a', 'z'], ['a', 'b']] as const), { key: value => value }))).rejects.toThrow('Secondary');
    await expect(collect(countSortedMatches(rows(['a']), rows([['a', 'x'], ['z', 'x'], ['b', 'x']] as const), { key: value => value }))).rejects.toThrow('Secondary');
    await expect(collect(countSortedMatches(rows(['a']), rows([['a', '123']] as const), { key: value => value, maxValueBytes: 2 }))).rejects.toThrow('budget');
    await expect(collect(countSortedMatches(rows(['a']), rows([['a', '\ud800']] as const), { key: value => value }))).rejects.toThrow('Unicode');
  });
  it('closes both inputs on early consumer return and retains callback plus synchronous cleanup errors', async () => {
    let closed = 0;
    const primary = (async function* () { try { yield 'a'; yield 'b'; } finally { closed++; } })();
    const secondary = (async function* (): AsyncGenerator<readonly [string,string]> { try { yield ['a', 'x']; yield ['b', 'y']; } finally { closed++; } })();
    const joined = countSortedMatches(primary, secondary, { key: value => value }); await joined.next(); await joined.return(undefined);
    expect(closed).toBe(2);
    let rightClosed = false;
    const badLeft = { [Symbol.asyncIterator]() { return { next: async () => ({ done: false as const, value: 'a' }), return() { throw new Error('left close'); } }; } };
    const right = (async function* (): AsyncGenerator<readonly [string,string]> { try { yield ['a','x']; } finally { rightClosed = true; } })();
    const error = await collect(countSortedMatches(badLeft, right, { key: value => value, onMatch() { throw new Error('delivery failed'); } })).catch(error => error);
    expect(error).toBeInstanceOf(AggregateError); expect(error.errors.map((value: Error) => value.message)).toEqual(['delivery failed', 'left close']); expect(rightClosed).toBe(true);
  });
});
