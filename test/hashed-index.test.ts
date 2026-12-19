import { describe, expect, it } from 'vitest';
import { findHashedIndexRow } from '../src/hashed-index';
describe('uint64 paged index search', () => {
  it.each(['uniform', 'skewed'])('bounds reads and resolves boundaries in %s indexes', async kind => {
    const count = 100000, bytes = new ArrayBuffer(8 + count * 12), view = new DataView(bytes);
    const hash = (i: number) => kind === 'uniform' ? BigInt(i) * 123456n : BigInt(i) ** 3n;
    for (let i = 0; i < count; i++) { view.setBigUint64(8 + i * 12, hash(i), true); view.setUint32(16 + i * 12, i, true); }
    let reads = 0;
    const read = async (offset: number, length: number) => { reads++; expect(length).toBeLessThanOrEqual(64 * 1024); return bytes.slice(offset, offset + length); };
    for (const i of [0, 511, 512, 70001, 99999]) {
      reads = 0; expect(await findHashedIndexRow(read, count, hash(i))).toBe(i); expect(reads).toBeLessThan(16);
    }
    expect(await findHashedIndexRow(read, count, hash(70001) + 1n)).toBeNull();
  });
});
