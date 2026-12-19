import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBinaryFiles, buildSearchIndex, buildReferenceObject, type BuildProgress, type BuildInput } from '../src/build.js';
import { readUtf8Lines } from '../src/build/read-utf8-lines.js';

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
async function* rows(values: string[]) { yield* values; }
function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-stream-input-')); directories.push(dir);
  const values = ['\ufeff1001\tALFA ÑANDÚ\tACTIVO', '2001\tBETA 中文\tACTIVO', '3001\tGAMA MODA\tBAJA'];
  const file = path.join(dir, 'input.tsv'); fs.writeFileSync(file, values.join('\n') + '\n'); return { dir, values, file };
}

describe('one-pass streamed builder inputs', () => {
  it.each(['binary', 'search-v1', 'search-v3', 'reference'] as const)('preserves exact %s bytes and existing file input compatibility', async kind => {
    const { dir, values, file } = workspace();
    const build = async (name: string, mode: 'file' | 'records' | 'bytes') => {
      const body = Buffer.from(values.join('\n') + '\n');
      const input: BuildInput = mode === 'file' ? file : mode === 'records' ? rows(values)
        : { read: async function* () { for (let start = 0; start < body.length; start++) yield body.subarray(start, start + 1); } };
      if (kind === 'reference') {
        const result = await buildReferenceObject(input, path.join(dir, name + '.json'), { fields: ['name', 'status'], codeRegex: /^\d{4}$/ });
        return [fs.readFileSync(result.outPath)];
      }
      const result = kind === 'binary'
        ? await buildBinaryFiles(input, dir, name, { idLength: 4, idRegex: /^\d{4}$/, prefixLength: 1, fieldCount: 2, maxShardBytes: 1 })
        : await buildSearchIndex(input, dir, name, { searchFieldIndex: 0, idRegex: /^\d{4}$/, maxShardBytes: 1,
            ...(kind === 'search-v3' ? { statusFieldIndex: 1 } : {}) }, 3);
      return [fs.readFileSync(result.idxPath), ...result.shardPaths.map(file => fs.readFileSync(file))];
    };
    const baseline = await build('file', 'file'); fs.unlinkSync(file);
    expect(await build('records', 'records')).toEqual(baseline); expect(await build('bytes', 'bytes')).toEqual(baseline);
  });
  it('reports measured streamed bytes with an unknown total', async () => {
    const { dir, values, file } = workspace(); fs.unlinkSync(file); const events: BuildProgress[] = [];
    await buildBinaryFiles(rows(values), dir, 'stream', { idLength: 4, idRegex: /^\d{4}$/, prefixLength: 1, fieldCount: 2,
      onProgress: event => events.push(event) });
    expect(events[0]).toMatchObject({ total: null, completed: 0, unit: 'bytes' });
    expect(events.at(-1)).toMatchObject({ total: null, completed: Buffer.byteLength(values.join('\n') + '\n'), state: 'completed' });
  });
  it('streams tokenization into the existing external pair sorter without a canonical or pair file', async () => {
    const { dir, values, file } = workspace();
    const baseline = await buildSearchIndex(file, dir, 'baseline', { searchFieldIndex: 0, statusFieldIndex: 1, idRegex: /^\d{4}$/ }, 3);
    fs.unlinkSync(file);
    // Tiny fixture sorter only; bounded external store behavior has its own proof.
    const sortPairs = async function* (pairs: AsyncIterable<string>) {
      const values: string[] = []; for await (const pair of pairs) values.push(pair);
      yield* values.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    };
    const result = await buildSearchIndex(rows(values), dir, 'stream', { searchFieldIndex: 0, statusFieldIndex: 1, idRegex: /^\d{4}$/, sortPairs }, 3);
    expect(fs.readFileSync(result.idxPath)).toEqual(fs.readFileSync(baseline.idxPath));
    expect(fs.readFileSync(result.shardPaths[0])).toEqual(fs.readFileSync(baseline.shardPaths[0]));
    expect(fs.existsSync(path.join(dir, 'search-pairs.tsv'))).toBe(false); expect(fs.existsSync(path.join(dir, 'search-pairs-sorted.tsv'))).toBe(false);
  });
  it.each(['bad\nrow', 'bad\rrow', '\ud800', '\udc00', '😀😀x'])('rejects malformed or oversized streamed records: %j', async value => {
    let closed = false;
    const input = async function* () { try { yield value; } finally { closed = true; } };
    await expect((async () => { for await (const _ of readUtf8Lines(input(), undefined, 8)) {} })()).rejects.toThrow();
    expect(closed).toBe(true);
  });
  it('checks complete streamed UTF-8, line and chunk bounds before successful EOF', async () => {
    const collect = async (body: Uint8Array, maximum = 8) => {
      for await (const _ of readUtf8Lines({ read: async function* () { yield body; } }, undefined, maximum)) {}
    };
    await expect(collect(Buffer.from([0xc3]))).rejects.toThrow();
    await expect(collect(Buffer.from('😀😀x'))).rejects.toThrow('record exceeds');
    await expect(collect(Buffer.alloc(8 * 1024 ** 2 + 1))).rejects.toThrow('chunk exceeds');
  });
  it('closes an unfinished upstream when shard delivery fails', async () => {
    const { dir, file } = workspace(); fs.unlinkSync(file); let closed = false, produced = 0;
    const input = async function* () {
      try { for (const line of ['1001\tALFA\tACTIVO', '2001\tBETA\tACTIVO', '3001\tGAMA\tACTIVO']) { produced++; yield line; } }
      finally { closed = true; }
    };
    await expect(buildBinaryFiles(input(), dir, 'failed', { idLength: 4, idRegex: /^\d{4}$/, prefixLength: 1, fieldCount: 2,
      maxShardBytes: 1, onShardComplete: async () => { throw new Error('Delivery failed'); } })).rejects.toThrow('Delivery failed');
    expect(closed).toBe(true); expect(produced).toBe(2); expect(fs.existsSync(path.join(dir, 'failed.idx'))).toBe(false);
  });
  it('does not write a final index or completed event after an interrupted input', async () => {
    const { dir, file } = workspace(); fs.unlinkSync(file); const events: BuildProgress[] = [];
    const input = async function* () { yield '1001\tALFA\tACTIVO'; throw new Error('Input interrupted'); };
    await expect(buildBinaryFiles(input(), dir, 'interrupted', { idLength: 4, idRegex: /^\d{4}$/, prefixLength: 1, fieldCount: 2,
      onProgress: event => events.push(event) })).rejects.toThrow('Input interrupted');
    expect(events.some(event => event.state === 'completed')).toBe(false); expect(fs.existsSync(path.join(dir, 'interrupted.idx'))).toBe(false);
  });
  it('reconciles unsorted reference duplicates identically to byte-sorted last-wins input', async () => {
    const { dir } = workspace(), input = ['é\tfirst\tB', 'AA\tzulu\tA', 'é\tlast\tA', 'AA\talfa\tB', '中文\tvalue\tC', 'AA\tzulu\tZ'];
    const original = path.join(dir, 'unsorted.tsv'), sorted = path.join(dir, 'sorted.tsv');
    fs.writeFileSync(original, input.join('\n') + '\n');
    execFileSync('sort', ['-t', '\t', '-k1,1', original, '-o', sorted], { env: { ...process.env, LC_ALL: 'C' } });
    const baseline = await buildReferenceObject(sorted, path.join(dir, 'sorted.json'), { fields: ['name', 'status'], codeRegex: /.+/ });
    for (const values of [input, [...input].reverse()]) {
      const result = await buildReferenceObject(rows(values), path.join(dir, 'streamed.json'), { fields: ['name', 'status'], codeRegex: /.+/, duplicatePolicy: 'max-values' });
      expect(fs.readFileSync(result.outPath)).toEqual(fs.readFileSync(baseline.outPath));
      expect(result.rowCount).toBe(baseline.rowCount); expect(result.duplicates).toBe(baseline.duplicates);
    }
  });
});
