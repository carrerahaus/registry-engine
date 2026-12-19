import { openSync, closeSync, fstatSync, readSync, writeFileSync } from 'node:fs';
import { SEARCH_PAGE_TERMS, SEARCH_DIRECTORY_HEADER, SEARCH_TERM_BYTES, parseSearchDirectory } from '../search-directory.js';

/** Build a tiny sidecar from an existing dictionary, without rebuilding postings. */
export function buildSearchDirectory(indexPath: string, outputPath = indexPath.replace(/\.idx$/, '.dir')): string {
  const fd = openSync(indexPath, 'r');
  try {
    const header = Buffer.alloc(16);
    if (readSync(fd, header, 0, 16, 0) !== 16 || !['LSRX', 'LSRY', 'LSR3'].includes(header.toString('ascii', 0, 4))) {
      throw new Error('Invalid search index header');
    }
    const count = header.readUInt32LE(4);
    if (fstatSync(fd).size !== 16 + count * 32) throw new Error('Truncated search index');
    const pages = Math.ceil(count / SEARCH_PAGE_TERMS);
    const output = Buffer.alloc(SEARCH_DIRECTORY_HEADER + pages * SEARCH_TERM_BYTES);
    output.write('LSD1');
    output.writeUInt32LE(SEARCH_PAGE_TERMS, 4);
    header.copy(output, 8);
    for (let page = 0; page < pages; page++) {
      const offset = SEARCH_DIRECTORY_HEADER + page * SEARCH_TERM_BYTES;
      if (readSync(fd, output, offset, SEARCH_TERM_BYTES, 16 + page * SEARCH_PAGE_TERMS * 32) !== SEARCH_TERM_BYTES) {
        throw new Error('Truncated search fence');
      }
    }
    parseSearchDirectory(output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength));
    writeFileSync(outputPath, output);
    return outputPath;
  } finally { closeSync(fd); }
}
