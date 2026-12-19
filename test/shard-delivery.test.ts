import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBinaryFiles, buildSearchIndex, type CompletedBuildShard } from '../src/build.js';

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-delivery-')); directories.push(dir);
  const input = path.join(dir, 'input.tsv');
  fs.writeFileSync(input, '1001\tALFA TEXTIL\tACTIVO\n2001\tBETA MODA\tACTIVO\n3001\tGAMA CALZADO\tBAJA\n');
  return { dir, input };
}

describe('awaited delivery of complete build shards', () => {
  it.each(['binary', 'search-v1', 'search-v3'] as const)('releases %s shards while retaining identical bytes and offsets', async kind => {
    const { dir, input } = workspace();
    const bytes: Buffer[] = [], events: CompletedBuildShard[] = [];
    const consume = async (shard: CompletedBuildShard) => {
      // Yield to exercise async delivery before rotation, not an observer.
      await new Promise(resolve => setTimeout(resolve, 1));
      expect(fs.existsSync(shard.path)).toBe(true);
      expect(fs.existsSync(shard.path.replace(/(\d+)\.(bin|dat)$/, (_, n, ext) => `${Number(n) + 1}.${ext}`))).toBe(false);
      const body = fs.readFileSync(shard.path);
      expect(body.length).toBe(shard.bytes);
      events.push(shard); bytes.push(body); fs.unlinkSync(shard.path);
    };
    const build = (name: string, onShardComplete?: typeof consume) => kind === 'binary'
      ? buildBinaryFiles(input, dir, name, { idLength: 4, idRegex: /^\d{4}$/, prefixLength: 1,
          fieldCount: 2, maxShardBytes: 1, onShardComplete })
      : buildSearchIndex(input, dir, name, { searchFieldIndex: 0, idRegex: /^\d{4}$/,
          ...(kind === 'search-v3' ? { statusFieldIndex: 1 } : {}), maxShardBytes: 1, onShardComplete }, 3);
    const baseline = await build('baseline');
    const delivered = await build('delivered', consume);
    expect(bytes.length).toBeGreaterThan(1);
    expect(bytes).toEqual(baseline.shardPaths.map(file => fs.readFileSync(file)));
    expect(fs.readFileSync(delivered.idxPath)).toEqual(fs.readFileSync(baseline.idxPath));
    expect(delivered.shardPaths.every(file => !fs.existsSync(file))).toBe(true);
    expect(events.map(event => event.index)).toEqual(bytes.map((_, i) => i));
    if (kind === 'binary') for (const event of events) {
      expect(event.ranges.length).toBeGreaterThan(0);
      expect(event.ranges.every(range => range.shard === event.index && range.offset + range.length <= event.bytes)).toBe(true);
    }
  });

  it.each(['binary', 'search'] as const)('aborts %s on delivery failure and keeps the failed shard', async kind => {
    const { dir, input } = workspace();
    let calls = 0;
    const onShardComplete = async () => { calls++; throw new Error('remote verification failed'); };
    const build = kind === 'binary'
      ? buildBinaryFiles(input, dir, 'failed', { idLength: 4, idRegex: /^\d{4}$/, prefixLength: 1,
          fieldCount: 2, maxShardBytes: 1, onShardComplete })
      : buildSearchIndex(input, dir, 'failed', { searchFieldIndex: 0, idRegex: /^\d{4}$/,
          maxShardBytes: 1, onShardComplete }, 3);
    await expect(build).rejects.toThrow('remote verification failed');
    expect(calls).toBe(1);
    expect(fs.existsSync(path.join(dir, kind === 'binary' ? 'failed-0.bin' : 'failed-search-0.dat'))).toBe(true);
    expect(fs.existsSync(path.join(dir, kind === 'binary' ? 'failed.idx' : 'failed-search.idx'))).toBe(false);
  });
});
