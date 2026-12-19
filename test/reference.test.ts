import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadReference, clearReferenceCache, referenceKey } from '../src/index';
import { buildReferenceObject } from '../src/build/reference';
import type { Storage, StorageObject } from '../src/storage';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'node:crypto';

// In-memory storage backed by files on disk (simulates R2/S3).
class FileStorage implements Storage {
  constructor(private dir: string) {}
  async getSourceCacheGeneration(name: string) {
    const file = path.join(this.dir, referenceKey(name));
    return fs.existsSync(file) ? createHash('sha256').update(this.dir).update(fs.readFileSync(file)).digest('hex') : null;
  }
  async get(key: string): Promise<StorageObject | null> {
    const filePath = path.join(this.dir, key);
    if (!fs.existsSync(filePath)) return null;
    const full = fs.readFileSync(filePath);
    return { arrayBuffer: async () => full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength) };
  }
}

const tmpDir = path.join(os.tmpdir(), `registry-engine-ref-test-${Date.now()}`);
const NAME = 'pe-inei-ubigeo';

beforeAll(async () => {
  fs.mkdirSync(path.join(tmpDir, 'reference'), { recursive: true });
  // sorted TSV: code \t departamento \t provincia \t distrito
  const tsv = [
    '040101\tAREQUIPA\tAREQUIPA\tAREQUIPA',
    '130101\tLA LIBERTAD\tTRUJILLO\tTRUJILLO',
    '150130\tLIMA\tLIMA\tSAN BORJA',
    'abc\tX\tY\tZ', // bad code → skipped by codeRegex
  ].join('\n') + '\n';
  const tsvPath = path.join(tmpDir, 'sorted.tsv');
  fs.writeFileSync(tsvPath, tsv);
  const r = await buildReferenceObject(tsvPath, path.join(tmpDir, referenceKey(NAME)), {
    fields: ['departamento', 'provincia', 'distrito'],
    codeRegex: /^\d{6}$/,
  });
  expect(r.rowCount).toBe(3);
  expect(r.skipped).toBe(1);
  clearReferenceCache();
});

afterAll(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

describe('reference table', () => {
  it('resolves a known code to its named fields', async () => {
    const t = await loadReference(new FileStorage(tmpDir), NAME);
    expect(t.get('150130')).toEqual({ departamento: 'LIMA', provincia: 'LIMA', distrito: 'SAN BORJA' });
  });

  it('returns null for an unknown code (caller falls back to raw)', async () => {
    const t = await loadReference(new FileStorage(tmpDir), NAME);
    expect(t.get('999999')).toBeNull();
  });

  it('exposes fields + size, and skips bad codes at build', async () => {
    const t = await loadReference(new FileStorage(tmpDir), NAME);
    expect(t.fields).toEqual(['departamento', 'provincia', 'distrito']);
    expect(t.size).toBe(3);
  });

  it('caches across calls (same instance returned)', async () => {
    clearReferenceCache(NAME);
    const t1 = await loadReference(new FileStorage(tmpDir), NAME);
    const t2 = await loadReference(new FileStorage(tmpDir), NAME);
    expect(t1).toBe(t2);
  });

  it('throws a clear error when the object is missing', async () => {
    clearReferenceCache('does-not-exist');
    await expect(loadReference(new FileStorage(tmpDir), 'does-not-exist')).rejects.toThrow();
  });
});
