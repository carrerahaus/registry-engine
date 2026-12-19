import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSearchDirectory } from '../src/build/search-directory';
import { parseSearchDirectory } from '../src/search-directory';

it('derives exact page fences and preserves the header from an existing dictionary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'directory-test-'));
  try {
    const input = Buffer.alloc(16 + 4097 * 32);
    input.write('LSR3'); input.writeUInt32LE(4097, 4); input.writeUInt32LE(1, 8); input.writeUInt32LE(123, 12);
    for (let i = 0; i < 4097; i++) input.write(`term${String(i).padStart(7, '0')}`, 16 + i * 32);
    const index = join(dir, 'test-search.idx');
    writeFileSync(index, input);
    const output = readFileSync(buildSearchDirectory(index));
    const parsed = parseSearchDirectory(output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength));
    expect(Buffer.from(parsed.header)).toEqual(input.subarray(0, 16));
    expect(output.length).toBe(24 + 3 * 22);
    expect(output.toString('ascii', 24, 35)).toBe('term0000000');
    expect(output.toString('ascii', 46, 57)).toBe('term0002048');
    expect(output.toString('ascii', 68, 79)).toBe('term0004096');
    writeFileSync(index, input.subarray(0, input.length - 1));
    expect(() => buildSearchDirectory(index)).toThrow('Truncated search index');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
