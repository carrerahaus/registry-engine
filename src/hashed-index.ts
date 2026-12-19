/** Interpolation with binary fallback over sorted uint64 + uint32 rows. */
export async function findHashedIndexRow(read: (offset: number, length: number) => Promise<ArrayBuffer>, count: number, key: bigint): Promise<number | null> {
  if (!Number.isSafeInteger(count) || count < 0 || count > Math.floor((Number.MAX_SAFE_INTEGER - 8) / 12)) throw new Error('Invalid hashed index count');
  if (!count) return null;
  const maximum = (1n << 64n) - 1n;
  if (key < 0n || key > maximum) return null;
  // A sorted hash index usually distributes keys across uint64. Fetch one
  // bounded window around the predicted rank before introducing endpoint
  // dependencies. This also resolves small indexes in one read. The window is
  // only a hint: skewed distributions retain the exact convergent fallback.
  const windowEntries = 4096;
  const rank = Number(key * BigInt(count - 1) / maximum);
  const windowStart = Math.max(0, Math.min(count - Math.min(count, windowEntries), rank - windowEntries / 2));
  const windowEnd = Math.min(count, windowStart + windowEntries);
  const windowBytes = await read(8 + windowStart * 12, (windowEnd - windowStart) * 12);
  if (windowBytes.byteLength !== (windowEnd - windowStart) * 12) throw new Error('Truncated hashed index window');
  const window = new DataView(windowBytes);
  let left = 0, right = windowEnd - windowStart - 1;
  while (left <= right) {
    const middle = Math.floor((left + right) / 2), candidate = window.getBigUint64(middle * 12, true);
    if (candidate === key) return window.getUint32(middle * 12 + 8, true);
    if (candidate < key) left = middle + 1; else right = middle - 1;
  }
  const windowLow = window.getBigUint64(0, true), windowHigh = window.getBigUint64((windowEnd - windowStart - 1) * 12, true);
  if ((key >= windowLow && key <= windowHigh) || windowStart === 0 && key < windowLow || windowEnd === count && key > windowHigh) return null;
  const pageEntries = 512;
  const below = key < windowLow;
  const endpoint = new DataView(await read(8 + (below ? 0 : count - 1) * 12, 12));
  let low = below ? 0 : windowEnd - 1, high = below ? windowStart : count - 1;
  let lowKey = below ? endpoint.getBigUint64(0, true) : windowHigh;
  let highKey = below ? windowLow : endpoint.getBigUint64(0, true);
  if (key < lowKey || key > highKey) return null;
  if (key === lowKey) return below ? endpoint.getUint32(8, true) : window.getUint32((windowEnd - windowStart - 1) * 12 + 8, true);
  if (key === highKey) return below ? window.getUint32(8, true) : endpoint.getUint32(8, true);
  let attempts = 0;
  while (high - low > 1) {
    // Hashes are spread across uint64: interpolation usually finds the
    // target page in two reads. Bound that optimization to two attempts; skewed
    // or adversarial distributions then retain binary-search convergence.
    const estimate = attempts++ < 2
      ? low + Number((key - lowKey) * BigInt(high - low) / (highKey - lowKey))
      : Math.floor((low + high) / 2);
    const middle = Math.max(low + 1, Math.min(high - 1, estimate));
    const start = Math.floor(middle / pageEntries) * pageEntries;
    const end = Math.min(count, start + pageEntries);
    const bytes = await read(8 + start * 12, (end - start) * 12);
    const page = new DataView(bytes);
    const pageLow = page.getBigUint64(0, true), pageHigh = page.getBigUint64((end - start - 1) * 12, true);
    if (key < pageLow) { high = start; highKey = pageLow; continue; }
    if (key > pageHigh) { low = end - 1; lowKey = pageHigh; continue; }
    let left = 0, right = end - start - 1;
    while (left <= right) {
      const mid = Math.floor((left + right) / 2);
      const candidate = page.getBigUint64(mid * 12, true);
      if (candidate === key) return page.getUint32(mid * 12 + 8, true);
      if (candidate < key) left = mid + 1;
      else right = mid - 1;
    }
    return null;
  }
  return null;
}
