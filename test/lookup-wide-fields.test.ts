import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBinaryFiles } from '../src/build/binary';
import { clearIndexCache, lookupId, lookupIds } from '../src/lookup';
import type { SourceConfig } from '../src/source-config';
import type { Storage } from '../src/storage';

const source: SourceConfig = {
  country: 'co', institution: 'test', dataset: 'financials', source: 'wide',
  baseName: 'wide', routePath: '/co/test/financials',
  primaryId: { name: 'nit', length: 10, regex: /^\d{10}$/, prefixLength: 6 },
  alternateIds: [], fieldNames: ['concept', 'amount'], searchFieldIndex: 0,
};
const dirs: string[] = [];
afterEach(() => { clearIndexCache(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function fixture(values: string[], width?: 1 | 2) {
  const dir = mkdtempSync(join(tmpdir(), 'registry-engine-wide-synthetic-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'rows.tsv'), values.map(value => `0900328533\t${value}\t-12.50`).join('\n'));
  await buildBinaryFiles(join(dir, 'rows.tsv'), dir, 'wide', {
    idLength: 10, idRegex: /^\d{10}$/, prefixLength: 6, fieldCount: 2, fieldLengthBytes: width,
  });
  const storage: Storage = { get: async (key, options) => {
    const full = readFileSync(join(dir, key));
    const data = options?.range ? full.subarray(options.range.offset, options.range.offset + options.range.length) : full;
    return { arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
  } };
  return { dir, storage };
}

describe('index-advertised wide UTF-8 fields', () => {
  it('round trips complete Unicode and boundary sizes through single and multi-record lookups', async () => {
    const values = ['', 'a'.repeat(255), 'a'.repeat(256), 'Ganancia 💰 pérdida '.repeat(40)];
    const { dir, storage } = await fixture(values, 2);
    expect(readFileSync(join(dir, 'wide.idx')).readUInt32LE(12)).toBe(2);
    expect(await lookupIds(storage, source, '0900328533')).toEqual(values.map(concept => ({ nit: '0900328533', concept, amount: '-12.50' })));
    expect(await lookupId(storage, source, '0900328533')).toEqual({ nit: '0900328533', concept: '', amount: '-12.50' });
  });

  it('continues reading zero-reserved legacy indexes', async () => {
    const { dir, storage } = await fixture(['é'.repeat(127)], 1);
    expect(readFileSync(join(dir, 'wide.idx')).readUInt32LE(12)).toBe(0);
    expect((await lookupId(storage, source, '0900328533'))?.concept).toBe('é'.repeat(127));
  });

  it('rejects lossy narrow field truncation', async () => {
    await expect(fixture(['é'.repeat(128)], 1)).rejects.toThrow('declared byte limit');
    const value = 'a'.repeat(300);
    const { storage } = await fixture([value]);
    expect((await lookupId(storage, source, '0900328533'))?.concept).toBe(value);
  });

  it('rejects unsupported codecs before reading records', async () => {
    const { dir, storage } = await fixture(['concept'], 2);
    const index = readFileSync(join(dir, 'wide.idx'));
    index.writeUInt32LE(3, 12); writeFileSync(join(dir, 'wide.idx'), index);
    await expect(lookupIds(storage, source, '0900328533')).rejects.toThrow('Unsupported binary');
  });

  it('rejects malformed wide field lengths instead of returning partial fields', async () => {
    const { dir, storage } = await fixture(['concept'], 2);
    const bin = readFileSync(join(dir, 'wide-0.bin'));
    bin.writeUInt16LE(65535, 12); writeFileSync(join(dir, 'wide-0.bin'), bin);
    expect(await lookupId(storage, source, '0900328533')).toBeNull();
    expect(await lookupIds(storage, source, '0900328533')).toEqual([]);
  });

  it('fails on field and record overflow rather than wrapping or cropping', async () => {
    await expect(fixture(['a'.repeat(65536)], 2)).rejects.toThrow('field exceeds');
    await expect(fixture(['a'.repeat(65525)], 2)).rejects.toThrow('record exceeds');
  });
});
