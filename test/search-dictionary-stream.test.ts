import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSearchIndex } from '../src/build.js';

const workspaces: string[] = [];
afterEach(() => { for (const dir of workspaces.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-dictionary-'));
  workspaces.push(dir); return dir;
}
async function* rows(count: number) {
  for (let index = 0; index < count; index++) yield `${20000000000 + index}\tterm${String(index).padStart(7, '0')}\tACTIVO`;
}
const alreadySorted = async function* (pairs: AsyncIterable<string>) { yield* pairs; };
const config = { searchFieldIndex: 0, idRegex: /^\d{11}$/, sortPairs: alreadySorted };

describe('incremental legacy search dictionaries', () => {
  it.each(['v1', 'v3'] as const)('streams %s entries before final delivery and publishes only the complete header', async version => {
    const dir = workspace(), count = 6_000;
    let deliveries = 0;
    const result = await buildSearchIndex(rows(count), dir, 'stream', {
      ...config, ...(version === 'v3' ? { statusFieldIndex: 1 } : {}),
      onShardComplete: async shard => {
        await new Promise(resolve => setTimeout(resolve, 1)); deliveries++;
        expect(fs.existsSync(path.join(dir, 'stream-search.idx'))).toBe(false);
        const pending = fs.readdirSync(dir).filter(name => name.startsWith('stream-search.idx.pending-'));
        expect(pending).toHaveLength(1);
        // A complete dictionary already exceeds a stream buffer. Bytes must
        // reach disk before delivery, with no valid public header yet.
        const partial = fs.readFileSync(path.join(dir, pending[0]));
        expect(partial.length).toBeGreaterThan(16 * 1024);
        expect(partial.subarray(0, 16)).toEqual(Buffer.alloc(16));
        expect(fs.statSync(shard.path).size).toBe(count * (version === 'v3' ? 128 : 8));
      },
    }, count);
    const dictionary = fs.readFileSync(result.idxPath);
    expect(dictionary.length).toBe(16 + count * 32);
    expect(dictionary.subarray(0, 4).toString()).toBe(version === 'v3' ? 'LSR3' : 'LSRX');
    expect(dictionary.readUInt32LE(4)).toBe(count);
    expect(dictionary.readUInt32LE(8)).toBe(1);
    expect(dictionary.readUInt32LE(12)).toBe(count);
    expect(deliveries).toBe(1);
    expect(fs.readdirSync(dir).some(name => name.includes('.pending-'))).toBe(false);
  });

  it.each(['input', 'delivery'] as const)('keeps the prior index and removes its pending dictionary on %s failure', async failure => {
    const dir = workspace(), target = path.join(dir, 'stream-search.idx');
    const previous = Buffer.from('previous-index'); fs.writeFileSync(target, previous);
    const problem = new Error(`original ${failure} error`);
    const input = async function* () { yield* rows(6_000); if (failure === 'input') throw problem; };
    await expect(buildSearchIndex(input(), dir, 'stream', { ...config,
      onShardComplete: async () => { if (failure === 'delivery') { await Promise.resolve(); throw problem; } },
    }, 6_000)).rejects.toBe(problem);
    expect(fs.readFileSync(target)).toEqual(previous);
    expect(fs.readdirSync(dir).some(name => name.includes('.pending-'))).toBe(false);
  });

  it.each([
    { totalDocs: -1 }, { totalDocs: 0x100000000 }, { totalDocs: 1.5 },
    { maxShardBytes: 0 }, { maxShardBytes: 0x100000000 }, { maxShardBytes: NaN },
  ])('rejects unsupported codec limits before consuming input: %j', async options => {
    const dir = workspace(); let consumed = false;
    const input = async function* () { consumed = true; yield* rows(1); };
    await expect(buildSearchIndex(input(), dir, 'bad', { ...config,
      ...('maxShardBytes' in options ? { maxShardBytes: options.maxShardBytes } : {}),
    }, options.totalDocs ?? 1)).rejects.toThrow(/legacy search/);
    expect(consumed).toBe(false); expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('supports all 256 shard indices and rejects a 257th without publishing an index', async () => {
    const dir = workspace();
    const valid = await buildSearchIndex(rows(256), dir, 'valid', { ...config, maxShardBytes: 1 }, 256);
    const dictionary = fs.readFileSync(valid.idxPath);
    expect(dictionary.readUInt32LE(8)).toBe(256);
    expect(dictionary.readUInt8(16 + 255 * 32 + 22)).toBe(255);
    await expect(buildSearchIndex(rows(257), dir, 'invalid', { ...config, maxShardBytes: 1 }, 257))
      .rejects.toThrow('Shard count exceeds the legacy search codec');
    expect(fs.existsSync(path.join(dir, 'invalid-search.idx'))).toBe(false);
    expect(fs.readdirSync(dir).some(name => name.includes('.pending-'))).toBe(false);
  });
});
