import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { searchByName, clearSearchCache, clearIndexCache } from '../src/index';
import type { SourceConfig } from '../src/source-config';
import { buildBinaryFiles } from '../src/build/binary';
import { buildSearchIndex, searchSortArgs } from '../src/build/search-index';
import type { Storage, StorageObject } from '../src/storage';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const TEST_SOURCE: SourceConfig = {
  country: 'pe', institution: 'sunat', dataset: 'padron',
  source: 'sunat-padron', baseName: 'pe-sunat-padron',
  routePath: '/pe/sunat/padron',
  primaryId: { name: 'ruc', length: 11, regex: /^\d{11}$/, prefixLength: 5 },
  alternateIds: [],
  fieldNames: ['razon_social', 'estado', 'condicion', 'ubigeo', 'tipo_via', 'nombre_via', 'cod_zona', 'tipo_zona', 'numero', 'interior', 'lote', 'departamento', 'manzana'],
  searchFieldIndex: 0,
  statusFieldIndex: 1,
  hasSearch: true,
};

class FileStorage implements Storage {
  constructor(private dir: string) {}

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<StorageObject | null> {
    const filePath = path.join(this.dir, key);
    if (!fs.existsSync(filePath)) return null;

    const full = fs.readFileSync(filePath);
    if (options?.range) {
      const { offset, length } = options.range;
      const slice = full.subarray(offset, offset + length);
      return { arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
    }
    return { arrayBuffer: async () => full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength) };
  }
}

const tmpDir = path.join(os.tmpdir(), `registry-engine-search-test-${Date.now()}`);
let storage: FileStorage;

// Fictitious companies. IDs deliberately fail the RUC check digit, so they
// cannot belong to any real taxpayer.
// Synthetic data: companies with different name patterns
const TEST_RECORDS = [
  '20100040000\tBANCO DE CREDITO ANDINO\tACTIVO\tHABIDO\t150114\tAV.\tCENTENARIO\t\t\t156\t\t\t\t',
  '20100130001\tCOSTABANK PERU S.A.A.\tACTIVO\tHABIDO\t150131\tAV.\tDIONISIO DERTEANO\t\t\t102\t\t\t\t',
  '20100150000\tBANCO REGIONAL DE FINANZAS\tACTIVO\tHABIDO\t150115\tAV.\tRICARDO PALMA\t\t\t278\t\t\t\t',
  '20259700000\tCOMPAÑIA MINERA CORDILLERA S.A.\tACTIVO\tHABIDO\t150115\tAV.\tEL DERBY\t\t\t055\t\t\t\t',
  '20330790000\tCONSTRUCCIONES METÁLICAS DEMO E.I.R.L.\tBAJA\tHABIDO\t150101\tJR.\tLAMPA\t\t\t200\t\t\t\t',
  '20418890000\tCONDOR AIRLINES DEMO S.A.\tACTIVO\tHABIDO\t150112\tAV.\tJOSE PARDO\t\t\t231\t\t\t\t',
  '20462500001\tBANCO PACIFICO SUR S.A.\tACTIVO\tHABIDO\t150115\tAV.\tPASEO DE LA REPUBLICA\t\t\t3220\t\t\t\t',
  '20544480000\tNEXOBANK\tACTIVO\tHABIDO\t150115\tAV.\tCARLOS VILLARÁN\t\t\t140\t\t\t\t',
];

const baseName = 'pe-sunat-padron';

beforeAll(async () => {
  fs.mkdirSync(tmpDir, { recursive: true });
  const tsvPath = path.join(tmpDir, 'test.tsv');
  fs.writeFileSync(tsvPath, TEST_RECORDS.join('\n'));

  // Build binary files (needed for V1 secondary lookups)
  await buildBinaryFiles(tsvPath, tmpDir, baseName, {
    idLength: 11,
    idRegex: /^\d{11}$/,
    prefixLength: 5,
    fieldCount: 14,
  });

  // Build V2 search index (inline fields)
  await buildSearchIndex(tsvPath, tmpDir, baseName, {
    searchFieldIndex: 0,
    idRegex: /^\d{11}$/,
    statusFieldIndex: 1,
  }, TEST_RECORDS.length);

  storage = new FileStorage(tmpDir);
});

afterAll(() => {
  clearSearchCache(baseName);
  clearIndexCache(baseName);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('search end-to-end (V2)', () => {
  it('builds search index files', () => {
    expect(fs.existsSync(path.join(tmpDir, `${baseName}-search.idx`))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, `${baseName}-search-0.dat`))).toBe(true);
  });

  it('finds "banco" — multiple results', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'banco');
    expect(Array.isArray(results)).toBe(true);
    expect((results as any[]).length).toBeGreaterThanOrEqual(3);
    const names = (results as any[]).map((r: any) => r.razon_social);
    expect(names.some((n: string) => n.includes('CREDITO'))).toBe(true);
    expect(names.some((n: string) => n.includes('PACIFICO'))).toBe(true);
  });

  it('finds "banco credito" — multi-token intersection', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'banco credito');
    expect(Array.isArray(results)).toBe(true);
    expect((results as any[]).length).toBeGreaterThanOrEqual(1);
    expect((results as any[])[0].razon_social).toContain('CREDITO');
  });

  it('finds "condor airlines" — exact phrase scores highest', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'condor airlines');
    expect(Array.isArray(results)).toBe(true);
    expect((results as any[])[0].razon_social).toContain('CONDOR');
  });

  it('handles prefix search — "const" matches "construcciones"', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'const');
    expect(Array.isArray(results)).toBe(true);
    expect((results as any[]).length).toBeGreaterThanOrEqual(1);
  });

  it('returns V2 inline fields (razon_social + estado)', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'nexobank');
    expect(Array.isArray(results)).toBe(true);
    const r = (results as any[])[0];
    expect(r.ruc).toBe('20544480000');
    expect(r.razon_social).toBe('NEXOBANK');
    expect(r.estado).toBe('ACTIVO');
  });

  it('handles diacritics — "metalica" matches "METÁLICAS"', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'metalica');
    expect(Array.isArray(results)).toBe(true);
    expect((results as any[]).length).toBeGreaterThanOrEqual(1);
  });

  it('rejects short queries', async () => {
    const source = TEST_SOURCE;
    const result = await searchByName(storage, source, 'ab');
    expect('error' in result).toBe(true);
  });

  it('rejects all-stopword queries', async () => {
    const source = TEST_SOURCE;
    const result = await searchByName(storage, source, 'de la el');
    expect('error' in result).toBe(true);
  });

  it('returns empty for non-matching query', async () => {
    const source = TEST_SOURCE;
    const results = await searchByName(storage, source, 'zzzznotexist');
    expect(Array.isArray(results)).toBe(true);
    expect((results as any[]).length).toBe(0);
  });
});

describe('streaming posting builder', () => {
  it('compresses GNU sort temporary runs without changing the final pair files', () => {
    expect(searchSortArgs('/tmp/pairs.tsv', '/tmp/sorted.tsv', true)).toEqual([
      '-t', '\t', '-k1,1', '-k2,2', '-u', '--compress-program=gzip',
      '/tmp/pairs.tsv', '-o', '/tmp/sorted.tsv',
    ]);
    expect(searchSortArgs('/tmp/pairs.tsv', '/tmp/sorted.tsv', false)).not.toContain(
      '--compress-program=gzip',
    );
  });

  it('writes a high-frequency V3 term through backpressure without buffering its posting list', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-engine-common-term-'));
    const tsvPath = path.join(dir, 'records.tsv');
    const total = 20_000;
    const records = Array.from({ length: total }, (_, index) => (
      `${String(index).padStart(14, '0')}\tCOMMON HOLDING ${index}\tACTIVE`
    ));
    fs.writeFileSync(tsvPath, records.join('\n'));

    try {
      await buildSearchIndex(tsvPath, dir, 'common', {
        searchFieldIndex: 0,
        idRegex: /^\d{14}$/,
        statusFieldIndex: 1,
      }, total);

      const idx = fs.readFileSync(path.join(dir, 'common-search.idx'));
      const termCount = idx.readUInt32LE(4);
      let commonPostingCount = 0;
      for (let index = 0; index < termCount; index++) {
        const offset = 16 + index * 32;
        const term = idx.subarray(offset, offset + 22).toString('utf8').replace(/\0+$/, '');
        if (term === 'common') commonPostingCount = idx.readUInt32LE(offset + 28);
      }
      expect(commonPostingCount).toBe(total);
      expect(fs.statSync(path.join(dir, 'common-search-0.dat')).size).toBeGreaterThanOrEqual(total * 128);

      const ranges: number[] = [];
      const files = new FileStorage(dir);
      const observed: Storage = {
        get: async (key, options) => {
          if (key.endsWith('.dat') && options?.range) ranges.push(options.range.length);
          return files.get(key, options);
        },
      };
      const source: SourceConfig = {
        ...TEST_SOURCE,
        baseName: 'common',
        primaryId: { name: 'ruc', length: 14, regex: /^\d{14}$/, prefixLength: 5 },
      };
      const single = await searchByName(observed, source, 'common');
      expect(Array.isArray(single) && single.length).toBe(20);
      expect(ranges).toEqual([30 * 128]);

      ranges.length = 0;
      const multiple = await searchByName(observed, source, 'common holding');
      expect(multiple).toEqual(single);
      expect(ranges).toEqual([total * 128]);
      clearSearchCache('common');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('continues reading after awaiting a V3 shard rollover', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-engine-shard-rollover-'));
    const tsvPath = path.join(dir, 'records.tsv');
    const total = 200;
    const records = Array.from({ length: total }, (_, index) => (
      `${String(index).padStart(14, '0')}\tALPHA COMMON ${index}\tACTIVE`
    ));
    fs.writeFileSync(tsvPath, records.join('\n'));

    try {
      const result = await buildSearchIndex(tsvPath, dir, 'rollover', {
        searchFieldIndex: 0,
        idRegex: /^\d{14}$/,
        statusFieldIndex: 1,
        maxShardBytes: 1_024,
      }, total);

      const idx = fs.readFileSync(result.idxPath);
      expect(idx.readUInt32LE(8)).toBeGreaterThan(1);
      expect(result.shardPaths.length).toBe(idx.readUInt32LE(8));
      expect(result.shardPaths.every((shard) => fs.statSync(shard).size > 0)).toBe(true);

      const indexedPostings = Array.from({ length: idx.readUInt32LE(4) }, (_, index) => (
        idx.readUInt32LE(16 + index * 32 + 28)
      )).reduce((sum, count) => sum + count, 0);
      expect(indexedPostings).toBeGreaterThanOrEqual(total * 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
