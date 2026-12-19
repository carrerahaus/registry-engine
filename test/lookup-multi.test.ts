import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { lookupId, lookupIds, clearIndexCache } from '../src/index';
import type { SourceConfig } from '../src/source-config';
import { buildBinaryFiles } from '../src/build/binary';
import type { Storage, StorageObject } from '../src/storage';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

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

const tmpDir = path.join(os.tmpdir(), `registry-engine-multi-test-${Date.now()}`);
let storage: FileStorage;

// Synthetic multi-record dataset: RUCs with N anexos each (address-per-anexo)
// Sorted by RUC. RUC 20100040000 has 3 anexos, RUC 20100130001 has 1, RUC 20259700000 has 5.
// Fictitious companies. IDs deliberately fail the RUC check digit, so they
// cannot belong to any real taxpayer.
const TEST_RECORDS = [
  '20100040000\t150114\tAV.\tCENTENARIO\t\t\t156\t\t\t\t\t',
  '20100040000\t150122\tAV.\tJAVIER PRADO\t\t\t4550\t\t\t\t\t',
  '20100040000\t150125\tAV.\tLARCO\t\t\t345\t\t\t\t\t',
  '20100130001\t150131\tAV.\tDIONISIO DERTEANO\t\t\t102\t\t\t\t\t',
  '20259700000\t150115\tAV.\tEL DERBY\t\t\t055\t\t\t\t\t',
  '20259700000\t150116\tAV.\tCORDILLERA\t\t\t1\t\t\t\t\t',
  '20259700000\t150117\tCAL.\tLAS PALMERAS\t\t\t12\t\t\t\t\t',
  '20259700000\t150118\tJR.\tHUANCAVELICA\t\t\t200\t\t\t\t\t',
  '20259700000\t150119\tAV.\tAREQUIPA\t\t\t500\t\t\t\t\t',
];

const LOCALES_SOURCE: SourceConfig = {
  country: 'pe', institution: 'sunat', dataset: 'locales',
  source: 'sunat-locales', baseName: 'pe-sunat-locales',
  routePath: '/pe/sunat/locales',
  primaryId: { name: 'ruc', length: 11, regex: /^\d{11}$/, prefixLength: 5 },
  alternateIds: [],
  fieldNames: ['ubigeo', 'tipo_via', 'nombre_via', 'codigo_zona', 'tipo_zona', 'numero', 'kilometro', 'interior', 'lote', 'departamento', 'manzana'],
  searchFieldIndex: 0,
  multiRecord: true,
};

beforeAll(async () => {
  fs.mkdirSync(tmpDir, { recursive: true });
  const tsvPath = path.join(tmpDir, 'test.tsv');
  fs.writeFileSync(tsvPath, TEST_RECORDS.join('\n'));

  await buildBinaryFiles(tsvPath, tmpDir, 'pe-sunat-locales', {
    idLength: 11,
    idRegex: /^\d{11}$/,
    prefixLength: 5,
    fieldCount: 11,
  });

  storage = new FileStorage(tmpDir);
});

afterAll(() => {
  clearIndexCache('pe-sunat-locales');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('lookupIds (multi-record)', () => {
  it('returns all 3 anexos for RUC 20100040000', async () => {
    const results = await lookupIds(storage, LOCALES_SOURCE, '20100040000');
    expect(results).toHaveLength(3);
    expect(results[0].ruc).toBe('20100040000');
    expect(results[0].nombre_via).toBe('CENTENARIO');
    expect(results[1].nombre_via).toBe('JAVIER PRADO');
    expect(results[2].nombre_via).toBe('LARCO');
  });

  it('returns 1 anexo for RUC 20100130001', async () => {
    const results = await lookupIds(storage, LOCALES_SOURCE, '20100130001');
    expect(results).toHaveLength(1);
    expect(results[0].nombre_via).toBe('DIONISIO DERTEANO');
  });

  it('returns all 5 anexos for RUC 20259700000', async () => {
    const results = await lookupIds(storage, LOCALES_SOURCE, '20259700000');
    expect(results).toHaveLength(5);
    expect(results.map(r => r.nombre_via)).toEqual([
      'EL DERBY', 'CORDILLERA', 'LAS PALMERAS', 'HUANCAVELICA', 'AREQUIPA',
    ]);
  });

  it('returns empty array for non-existent RUC', async () => {
    const results = await lookupIds(storage, LOCALES_SOURCE, '20100040002');
    expect(results).toEqual([]);
  });

  it('returns empty array for non-existent prefix', async () => {
    const results = await lookupIds(storage, LOCALES_SOURCE, '99999999999');
    expect(results).toEqual([]);
  });

  it('lookupId still returns first match (single-record API)', async () => {
    // Back-compat: lookupId on a multi-record source returns the first matching record
    const result = await lookupId(storage, LOCALES_SOURCE, '20100040000');
    expect(result).not.toBeNull();
    expect(result!.nombre_via).toBe('CENTENARIO');
  });
});
