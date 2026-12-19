/** Optional exact-ID ranges for oversized LIDX prefix groups. Worker-safe. */
export const LOOKUP_DIRECTORY_HEADER = 32;
export const LOOKUP_PAGE_ROWS = 64;
export const LOOKUP_DIRECTORY_LIMIT = 2 * 1024 * 1024;
export interface LookupPrefixRange { prefix: number; shard: number; offset: number; length: number }
export interface LookupDirectory {
  bytes: Uint8Array; view: DataView; count: number; idLength: number; entrySize: number;
}

export function parseLookupDirectory(buffer: ArrayBuffer, range: LookupPrefixRange, idLength: number, width: number): LookupDirectory {
  const bytes = new Uint8Array(buffer), view = new DataView(buffer);
  if (bytes.length < LOOKUP_DIRECTORY_HEADER || bytes.length > LOOKUP_DIRECTORY_LIMIT
    || String.fromCharCode(...bytes.subarray(0, 4)) !== 'LIP1') throw new Error('Invalid lookup directory');
  const count = view.getUint32(4, true), entrySize = idLength + 12;
  if (!count || view.getUint32(8, true) !== idLength || view.getUint32(12, true) !== range.shard
    || view.getUint32(16, true) !== range.offset || view.getUint32(20, true) !== range.length
    || view.getUint32(24, true) !== width || view.getUint32(28, true) !== LOOKUP_PAGE_ROWS
    || bytes.length !== LOOKUP_DIRECTORY_HEADER + count * entrySize) throw new Error('Lookup directory extent mismatch');
  let end = range.offset;
  for (let i = 0; i < count; i++) {
    const pos = LOOKUP_DIRECTORY_HEADER + i * entrySize;
    const offset = view.getUint32(pos + idLength, true), length = view.getUint32(pos + idLength + 4, true);
    const rows = view.getUint32(pos + idLength + 8, true);
    if (offset !== end || !rows || rows > LOOKUP_PAGE_ROWS || length < rows * (idLength + 2)) throw new Error('Invalid lookup directory range');
    for (let k = 0; k < idLength; k++) {
      // Binary identifiers use single-byte character codes, including Ñ in RFCs.
      if (bytes[pos + k] < 32) throw new Error('Invalid directory identifier');
    }
    if (i && compareIds(bytes, pos - entrySize, bytes.subarray(pos, pos + idLength)) > 0) throw new Error('Unsorted lookup directory');
    end += length;
  }
  if (end !== range.offset + range.length) throw new Error('Lookup directory coverage mismatch');
  return { bytes, view, count, idLength, entrySize };
}

function compareIds(bytes: Uint8Array, position: number, id: Uint8Array): number {
  for (let k = 0; k < id.length; k++) if (bytes[position + k] !== id[k]) return bytes[position + k] - id[k];
  return 0;
}

/** Select contiguous record blocks; skip is within the first block, never bytes. */
export function selectLookupRange(directory: LookupDirectory, id: Uint8Array, offset = 0, limit = Infinity): {
  offset: number; length: number; skip: number; take: number; total: number;
} | null {
  const { bytes, view, count, idLength, entrySize } = directory;
  let low = 0, high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareIds(bytes, LOOKUP_DIRECTORY_HEADER + middle * entrySize, id) < 0) low = middle + 1;
    else high = middle;
  }
  let total = 0, start = -1, end = -1, skip = 0;
  for (let i = low; i < count; i++) {
    const pos = LOOKUP_DIRECTORY_HEADER + i * entrySize;
    if (compareIds(bytes, pos, id) !== 0) break;
    const rows = view.getUint32(pos + idLength + 8, true);
    if (total + rows > offset && total < offset + limit) {
      if (start < 0) { start = view.getUint32(pos + idLength, true); skip = offset - total; }
      end = view.getUint32(pos + idLength, true) + view.getUint32(pos + idLength + 4, true);
    }
    total += rows;
  }
  if (!total) return null;
  return { offset: Math.max(0, start), length: start < 0 ? 0 : end - start, skip, take: Math.max(0, Math.min(limit, total - offset)), total };
}
