import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildBinaryFiles } from '../src/build/binary';
import { clearIndexCache, encodeIndexPrefix, lookupId } from '../src/index';
import type { SourceConfig } from '../src/source-config';
import type { Storage, StorageObject } from '../src/storage';

class FileStorage implements Storage {
  constructor(private readonly dir: string) {}
  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<StorageObject | null> {
    const file = path.join(this.dir, key);
    if (!fs.existsSync(file)) return null;
    const full = fs.readFileSync(file);
    const value = options?.range
      ? full.subarray(options.range.offset, options.range.offset + options.range.length)
      : full;
    return { arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) };
  }
}

const source: SourceConfig = {
  country: 'mx', institution: 'sat', dataset: 'published', source: 'sat-published',
  baseName: 'mx-prefix-special', routePath: '/mx/sat/published',
  primaryId: { name: 'rfc', length: 12, regex: /^[A-Z&Ñ]{3}[0-9]{6}[A-Z0-9]{3}$/, prefixLength: 5 },
  alternateIds: [], fieldNames: ['legal_name'], searchFieldIndex: 0,
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-engine-prefix-special-'));

afterAll(() => {
  clearIndexCache(source.baseName);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('non-base36 identifier prefixes', () => {
  it('keeps legacy base36 codes unchanged', () => {
    expect(encodeIndexPrefix('AAA08')).toBe(Number.parseInt('AAA08', 36));
  });

  it('builds and looks up RFCs containing ampersand and Ñ', async () => {
    const records = [
      '&HI0102165P2\tAMPERSAND PREFIX',
      'A&A020110E86\tAMPERSAND MIDDLE',
      'AAA080808HL8\tBASE36 PREFIX',
      'AÑA020110E86\tENYE PREFIX',
    ];
    const tsv = path.join(tmpDir, 'records.tsv');
    fs.writeFileSync(tsv, records.join('\n'));
    await buildBinaryFiles(tsv, tmpDir, source.baseName, {
      idLength: 12,
      idRegex: source.primaryId.regex,
      prefixLength: 5,
      fieldCount: 1,
    });
    const storage = new FileStorage(tmpDir);
    for (const row of records) {
      const [rfc, legalName] = row.split('\t');
      await expect(lookupId(storage, source, rfc)).resolves.toMatchObject({ rfc, legal_name: legalName });
    }
  });
});
