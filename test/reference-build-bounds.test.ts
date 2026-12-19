import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReferenceObject } from '../src/build/reference';
import { MAX_REFERENCE_BYTES } from '../src/reference-format';
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
function fixture(text: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-bounds-')); directories.push(directory);
  const input = path.join(directory, 'input.tsv'), output = path.join(directory, 'output.json'); fs.writeFileSync(input, text);
  return { input, output };
}
describe('small reference writer admission', () => {
  it('preserves exact duplicates, Unicode and prototype-named codes without losing bytes', async () => {
    const f = fixture('__proto__\tINVERSIÓN 中文\n001\tfirst\n001\tlast\n');
    const result = await buildReferenceObject(f.input, f.output, { fields: ['name'], codeRegex: /.+/ });
    expect(result).toMatchObject({ rowCount: 2, duplicates: 1 });
    const bytes = fs.readFileSync(f.output); expect(result.bytes).toBe(bytes.length);
    expect(JSON.parse(bytes.toString()).rows).toEqual({ ['__proto__']: ['INVERSIÓN 中文'], '001': ['last'] });
  });
  it.each(['line', 'payload', 'rows', 'fields'] as const)('rejects %s overflow without writing a partial object', async fault => {
    const text = fault === 'line' ? '001\t' + 'x'.repeat(MAX_REFERENCE_BYTES)
      : fault === 'payload' ? Array.from({ length: 100 }, (_, i) => `${i}\t${'x'.repeat(90_000)}\n`).join('')
      : fault === 'rows' ? Array.from({ length: 100_001 }, (_, i) => `${i}\t\n`).join('') : '001\tvalue\n';
    const f = fixture(text);
    await expect(buildReferenceObject(f.input, f.output, { fields: fault === 'fields' ? Array.from({ length: 65 }, (_, i) => `name${i}`) : ['name'], codeRegex: /.+/ })).rejects.toThrow();
    expect(fs.existsSync(f.output)).toBe(false);
  });
});
