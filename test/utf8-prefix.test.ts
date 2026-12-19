import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSearchIndex } from '../src/build/search-index.js';
import { readUtf8Lines } from '../src/build/read-utf8-lines.js';
import { TextDecoder } from 'node:util';
import { utf8Prefix } from '../src/build/utf8-prefix.js';
describe('search previews preserve complete Unicode', () => {
  it('handles every byte boundary across alphabets and combining characters', () => {
    for (const value of ['INVERSIÓN SÃO', 'Straße München', 'Ελληνικά Кириллица', 'العربية हिन्दी', '中文日本語😀', 'e\u0301']) {
      for (let limit = 0; limit <= Buffer.byteLength(value) + 1; limit++) {
        const bytes = utf8Prefix(value, limit);
        const decoded = new TextDecoder('utf8', { fatal: true }).decode(bytes);
        expect(bytes.length).toBeLessThanOrEqual(limit);
        expect(value.startsWith(decoded)).toBe(true);
        const rest = value.slice(decoded.length);
        if (rest) expect(bytes.length + Buffer.byteLength(Array.from(rest)[0])).toBeGreaterThan(limit);
      }
    }
  });
  it('builds search postings without splitting name or status characters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'utf8-search-'));
    try {
      const file = join(dir, 'rows.tsv');
      writeFileSync(file, `123\t${'a'.repeat(79)}Ó\t${'b'.repeat(19)}😀\n`);
      const result = await buildSearchIndex(file, dir, 'test', { idRegex: /^\d{3}$/, searchFieldIndex: 0, statusFieldIndex: 1 });
      const bytes = readFileSync(result.shardPaths[0]);
      for (let offset = 0; offset < bytes.length; offset += 128) {
        expect(new TextDecoder('utf8', {fatal:true}).decode(bytes.subarray(offset+27,offset+27+bytes[offset+26]))).toBe('a'.repeat(79));
        expect(new TextDecoder('utf8', {fatal:true}).decode(bytes.subarray(offset+108,offset+108+bytes[offset+107]))).toBe('b'.repeat(19));
      }
    } finally { rmSync(dir, {recursive:true,force:true}); }
  });
  it('rejects malformed raw UTF-8 before either builder can replace it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'utf8-raw-'));
    try {
      const file = join(dir, 'rows.tsv');
      writeFileSync(file, Buffer.from([49, 50, 51, 9, 0xc3, 0x20, 10]));
      await expect((async () => { for await (const _line of readUtf8Lines(file)) {} })()).rejects.toThrow();
    } finally { rmSync(dir, {recursive:true,force:true}); }
  });
  it('refuses silent replacement of unpaired surrogates', () => {
    expect(() => utf8Prefix('bad\ud800', 80)).toThrow('surrogate');
  });
});
