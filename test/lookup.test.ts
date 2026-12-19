import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { lookupId, clearIndexCache } from '../src/index';
import type { SourceConfig } from '../src/source-config';
import { buildBinaryFiles } from '../src/build/binary';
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
};

// In-memory storage backed by files on disk (simulates R2/S3)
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

const tmpDir = path.join(os.tmpdir(), `registry-engine-test-${Date.now()}`);
let storage: FileStorage;

// Synthetic test data: 5 RUCs with known fields
// Fictitious companies. IDs deliberately fail the RUC check digit, so they
// cannot belong to any real taxpayer.
const TEST_RECORDS = [
  '20100040000\tBANCO DE CREDITO ANDINO\tACTIVO\tHABIDO\t150114\tAV.\tCENTENARIO\t\t\t156\t\t\t\t',
  '20100130001\tCOSTABANK PERU S.A.A.\tACTIVO\tHABIDO\t150131\tAV.\tDIONISIO DERTEANO\t\t\t102\t\t\t\t',
  '20259700000\tCOMPANIA MINERA CORDILLERA\tACTIVO\tHABIDO\t150115\tAV.\tEL DERBY\t\t\t055\t\t\t\t',
  '20418890000\tCONDOR AIRLINES DEMO\tACTIVO\tHABIDO\t150112\tAV.\tJOSE PARDO\t\t\t231\t\t\t\t',
  '20544480000\tNEXOBANK\tACTIVO\tHABIDO\t150115\tAV.\tCARLOS VILLARÁN\t\t\t140\t\t\t\t',
];

beforeAll(async () => {
  // Write sorted TSV
  fs.mkdirSync(tmpDir, { recursive: true });
  const tsvPath = path.join(tmpDir, 'test.tsv');
  fs.writeFileSync(tsvPath, TEST_RECORDS.join('\n'));

  // Build binary files
  await buildBinaryFiles(tsvPath, tmpDir, 'pe-sunat-padron', {
    idLength: 11,
    idRegex: /^\d{11}$/,
    prefixLength: 5,
    fieldCount: 14,
  });

  storage = new FileStorage(tmpDir);
});

afterAll(() => {
  clearIndexCache('pe-sunat-padron');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('lookup end-to-end', () => {
  it('builds .idx and .bin files', () => {
    expect(fs.existsSync(path.join(tmpDir, 'pe-sunat-padron.idx'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'pe-sunat-padron-0.bin'))).toBe(true);
  });

  it('finds Banco de Credito Andino by RUC', async () => {
    const source = TEST_SOURCE;
    const result = await lookupId(storage, source, '20100040000');
    expect(result).not.toBeNull();
    expect(result!.ruc).toBe('20100040000');
    expect(result!.razon_social).toBe('BANCO DE CREDITO ANDINO');
    expect(result!.estado).toBe('ACTIVO');
    expect(result!.condicion).toBe('HABIDO');
  });

  it('finds Costabank by RUC', async () => {
    const source = TEST_SOURCE;
    const result = await lookupId(storage, source, '20100130001');
    expect(result).not.toBeNull();
    expect(result!.razon_social).toBe('COSTABANK PERU S.A.A.');
  });

  it('finds Nexobank by RUC', async () => {
    const source = TEST_SOURCE;
    const result = await lookupId(storage, source, '20544480000');
    expect(result).not.toBeNull();
    expect(result!.razon_social).toBe('NEXOBANK');
  });

  it('returns null for non-existent RUC', async () => {
    const source = TEST_SOURCE;
    const result = await lookupId(storage, source, '20100040002');
    expect(result).toBeNull();
  });

  it('returns null for non-existent prefix', async () => {
    const source = TEST_SOURCE;
    const result = await lookupId(storage, source, '99999999999');
    expect(result).toBeNull();
  });

  it('decodes all fields correctly', async () => {
    const source = TEST_SOURCE;
    const result = await lookupId(storage, source, '20259700000');
    expect(result).not.toBeNull();
    expect(result!.razon_social).toBe('COMPANIA MINERA CORDILLERA');
    expect(result!.ubigeo).toBe('150115');
    expect(result!.tipo_via).toBe('AV.');
    expect(result!.nombre_via).toBe('EL DERBY');
    expect(result!.numero).toBe('055');
  });

  it('lookups are fast (< 5ms per lookup after index loaded)', async () => {
    const source = TEST_SOURCE;
    const start = performance.now();
    for (let i = 0; i < 100; i++) {
      await lookupId(storage, source, '20100040000');
    }
    const elapsed = performance.now() - start;
    expect(elapsed / 100).toBeLessThan(5);
  });
});
