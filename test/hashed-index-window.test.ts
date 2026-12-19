import { expect, it } from 'vitest';
import { findHashedIndexRow } from '../src/hashed-index';

const maximum = (1n << 64n) - 1n;
function fixture(count: number, keyAt = (index: number) => BigInt(index) * maximum / BigInt(Math.max(1, count - 1))) {
  const bytes = new ArrayBuffer(8 + count * 12), view = new DataView(bytes);
  for (let i = 0; i < count; i++) { view.setBigUint64(8 + i * 12, keyAt(i), true); view.setUint32(16 + i * 12, i, true); }
  const reads: Array<{ offset: number; length: number }> = [];
  return { reads, keyAt, read: async (offset: number, length: number) => {
    expect(offset).toBeGreaterThanOrEqual(8); expect(offset + length).toBeLessThanOrEqual(bytes.byteLength);
    expect(length).toBeLessThanOrEqual(64 * 1024); reads.push({ offset, length }); return bytes.slice(offset, offset + length);
  } };
}

it('resolves cold distributed hashes with one bounded read, including both endpoints', async () => {
  const f = fixture(1_000_003);
  for (const index of [0, 1, 511, 512, 4095, 4096, 123456, 500001, 999998, 1000002]) {
    const before = f.reads.length;
    expect(await findHashedIndexRow(f.read, 1_000_003, f.keyAt(index))).toBe(index);
    expect(f.reads.length - before).toBe(1);
  }
});

it.each([1, 2, 512, 4095, 4096, 4097])('reads small indexes and window transitions exactly: %s', async count => {
  const f = fixture(count, i => BigInt(i * 2 + 100));
  for (const index of [0, Math.floor(count / 2), count - 1]) expect(await findHashedIndexRow(f.read, count, f.keyAt(index))).toBe(index);
  for (const key of [99n, 101n, BigInt(count * 2 + 100)]) expect(await findHashedIndexRow(f.read, count, key)).toBeNull();
});

it.each(['low', 'high', 'cubic'] as const)('converges for skewed hashes beyond either prediction window: %s', async kind => {
  const count = 100_003;
  const f = fixture(count, i => kind === 'low' ? BigInt(i * 2) : kind === 'high' ? maximum - BigInt((count - i) * 2) : BigInt(i) ** 3n);
  for (const index of [0, 511, 512, 4096, 50001, 70001, count - 1]) {
    const before = f.reads.length;
    expect(await findHashedIndexRow(f.read, count, f.keyAt(index))).toBe(index);
    expect(f.reads.length - before).toBeLessThan(24);
    const missing = kind === 'cubic' && index === 0 ? 2n : f.keyAt(index) + 1n;
    expect(await findHashedIndexRow(f.read, count, missing)).toBeNull();
  }
});

it('returns exact matches in repeated-key distributions and rejects absent keys', async () => {
  const f = fixture(10000, () => 17n);
  expect(await findHashedIndexRow(f.read, 10000, 17n)).toBeTypeOf('number');
  expect(await findHashedIndexRow(f.read, 10000, 16n)).toBeNull();
  expect(await findHashedIndexRow(f.read, 10000, 18n)).toBeNull();
});

it('rejects truncated windows and invalid address spaces without accepting partial results', async () => {
  await expect(findHashedIndexRow(async () => new ArrayBuffer(11), 1, 1n)).rejects.toThrow('Truncated');
  for (const count of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) await expect(findHashedIndexRow(async () => { throw new Error('must not read'); }, count, 1n)).rejects.toThrow('Invalid');
  const f = fixture(0);
  expect(await findHashedIndexRow(f.read, 0, 1n)).toBeNull();
  expect(await findHashedIndexRow(f.read, 0, -1n)).toBeNull();
  expect(f.reads).toHaveLength(0);
});
