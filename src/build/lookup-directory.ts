import { openSync, closeSync, readSync, writeFileSync, fstatSync } from 'node:fs';
import { LOOKUP_DIRECTORY_HEADER, LOOKUP_DIRECTORY_LIMIT, LOOKUP_PAGE_ROWS, parseLookupDirectory, type LookupPrefixRange } from '../lookup-directory.js';

/** Derive exact-ID block boundaries from immutable binary records, bounded I/O.
 * No fields are decoded and no record bytes are copied into the sidecar.
 */
export function buildLookupDirectory(shardPath: string, range: LookupPrefixRange, idLength: number, width: 1 | 2, outputPath: string, fileOffset = range.offset): string | null {
  if (!Number.isInteger(idLength) || idLength < 1 || idLength > 128 || !range.length) throw new Error('Invalid lookup directory input');
  const fd = openSync(shardPath, 'r');
  try {
    const end = range.offset + range.length;
    if (!Number.isSafeInteger(fileOffset) || fileOffset < 0 || fileOffset + range.length > fstatSync(fd).size) throw new Error('Truncated binary prefix');
    const window = Buffer.alloc(64 * 1024);
    let windowStart = -1, windowLength = 0, position = range.offset;
    const entries: { id: Buffer; offset: number; length: number; rows: number }[] = [];
    let current: typeof entries[number] | undefined;
    let previous: Buffer | undefined;
    while (position < end) {
      if (windowStart < 0 || position + idLength + 2 > windowStart + windowLength) {
        windowStart = position;
        windowLength = readSync(fd, window, 0, Math.min(window.length, end - position), fileOffset + position - range.offset);
      }
      const local = position - windowStart;
      if (local + idLength + 2 > windowLength) throw new Error('Truncated binary identifier');
      const length = window.readUInt16LE(local);
      if (length < idLength + 2 || position + length > end) throw new Error('Truncated binary record');
      const id = Buffer.from(window.subarray(local + 2, local + 2 + idLength));
      if (previous && Buffer.compare(previous, id) > 0) throw new Error('Unsorted binary identifiers');
      if (!current || !current.id.equals(id) || current.rows === LOOKUP_PAGE_ROWS) {
        current = { id, offset: position, length: 0, rows: 0 };
        entries.push(current);
        if (LOOKUP_DIRECTORY_HEADER + entries.length * (idLength + 12) > LOOKUP_DIRECTORY_LIMIT) return null;
      }
      current.length += length; current.rows++; position += length; previous = id;
    }
    const bytes = Buffer.alloc(LOOKUP_DIRECTORY_HEADER + entries.length * (idLength + 12));
    bytes.write('LIP1'); bytes.writeUInt32LE(entries.length, 4); bytes.writeUInt32LE(idLength, 8);
    bytes.writeUInt32LE(range.shard, 12); bytes.writeUInt32LE(range.offset, 16); bytes.writeUInt32LE(range.length, 20);
    bytes.writeUInt32LE(width, 24); bytes.writeUInt32LE(LOOKUP_PAGE_ROWS, 28);
    entries.forEach((entry, i) => {
      const pos = LOOKUP_DIRECTORY_HEADER + i * (idLength + 12);
      entry.id.copy(bytes, pos); bytes.writeUInt32LE(entry.offset, pos + idLength);
      bytes.writeUInt32LE(entry.length, pos + idLength + 4); bytes.writeUInt32LE(entry.rows, pos + idLength + 8);
    });
    parseLookupDirectory(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), range, idLength, width);
    writeFileSync(outputPath, bytes);
    return outputPath;
  } finally { closeSync(fd); }
}
