import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { searchByName, clearSearchCache, clearIndexCache, resolveQuery, getPostingData } from '../src/index.js';
import { buildSearchIndex } from '../src/build/search-index.js';
import { buildPagedSearchIndex } from '../src/build/paged-search.js';
import { buildPagedBinary } from '../src/build/paged-binary.js';
import type { SourceConfig } from '../src/source-config.js';
import type { Storage } from '../src/storage.js';
import { MemoryObjects, rows } from './paged-fixture.js';

const directories: string[] = [];
afterEach(() => { clearSearchCache(); clearIndexCache(); for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const sortPairs = async function* (pairs: AsyncIterable<string>) {
  const list = []; for await (const pair of pairs) list.push(pair);
  yield* list.sort((a, b) => {
    const x = a.split('\t'), y = b.split('\t');
    return Buffer.compare(Buffer.from(x[0]), Buffer.from(y[0])) || Buffer.compare(Buffer.from(x[1]), Buffer.from(y[1]));
  });
};
function source(): SourceConfig {
  return { country: 'xx', institution: 'fixture', dataset: 'registry', source: 'official', baseName: 'rank-fixture', cacheGeneration: null,
    routePath: '', primaryId: { name: 'id', length: 8, regex: /^\d{8}$/, prefixLength: 1 }, alternateIds: [],
    fieldNames: ['name', 'status', 'detail'], searchFieldIndex: 0, statusFieldIndex: 1, hasSearch: true };
}
async function paged(input: string[], inline = true, smallObjects = false) {
  const store = new MemoryObjects(), config = source();
  const canonical = await buildPagedBinary(rows(input), store.sink, { idLength: 8, idRegex: /^\d{8}$/, fieldCount: 3,
    fieldLengthBytes: 2, maxDataBytes: 256 * 1024, maxRecordsPerObject: 4096, pageEntries: 4 });
  const output = await buildPagedSearchIndex(rows(input), store.sink, { idLength: 8, idRegex: /^\d{8}$/, searchFieldIndex: 0,
    ...(inline ? { statusFieldIndex: 1 } : {}), sortPairs,
    binary: { maxDataBytes: smallObjects ? 256 : 256 * 1024, maxRecordsPerObject: smallObjects ? 2 : 4096, pageEntries: 4 },
  }, input.length);
  store.root = canonical.idx.hash;
  config.pagedSearch = output;
  if (!inline) config.statusFieldIndex = undefined;
  store.reads = [];
  return { store, config, output };
}

describe('paged search through the normal ranking entry point', () => {
  it.each([true, false])('retains legacy ranking, autocomplete, and canonical hydration: inline=%s', async inline => {
    const input = [
      '00000001\tENERGÍA SOLAR\tACTIVA\tfull canonical value one',
      '00000002\tSOLAR ENERGIA\tBAJA\tfull canonical value two',
      '00000003\tENERGIAS RENOVABLES\tACTIVA\tfull canonical value three',
      '00000004\tENERGETICA METALICA\tBAJA\tfull canonical value four',
      '00000005\tBANCO CREDITO\tACTIVA\tfull canonical value five',
    ];
    const f = await paged(input, inline, true), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rank-codecs-')); directories.push(dir);
    const file = path.join(dir, 'input.tsv'); fs.writeFileSync(file, input.join('\n') + '\n');
    await buildSearchIndex(file, dir, 'rank-fixture', { searchFieldIndex: 0, idRegex: /^\d{8}$/,
      ...(inline ? { statusFieldIndex: 1 } : {}) }, input.length);
    const legacy: Storage = { async get(key, options) {
      const target = path.join(dir, key);
      if (!fs.existsSync(target)) return f.store.get(key, options);
      const bytes = fs.readFileSync(target), range = options?.range;
      const part = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
      return { arrayBuffer: async () => Uint8Array.from(part).buffer };
    } };
    for (const query of ['energia', 'energ', 'energia solar', 'solar energia', 'metalica', 'banco cred', 'absent', 'x'.repeat(23)]) {
      const expected = await searchByName(legacy, { ...f.config, pagedSearch: undefined }, query);
      expect(await searchByName(f.store, f.config, query), query).toEqual(expected);
    }
    const result = await searchByName(f.store, f.config, 'energia solar');
    expect(result).toMatchObject([{ id: '00000001', name: 'ENERGÍA SOLAR' }, { id: '00000002', name: 'SOLAR ENERGIA' }]);
    expect((result as Record<string, string>[])[0].detail).toBe(inline ? undefined : 'full canonical value one');
  });

  it('coalesces a complete driver into bounded physical reads and loads its root only once', async () => {
    const input = Array.from({ length: 1600 }, (_, n) => `${String(n).padStart(8, '0')}\tCOMMON ALPHA\tACTIVE\tdetail`);
    const f = await paged(input), result = await searchByName(f.store, f.config, 'common alpha');
    expect(result).toHaveLength(20);
    expect((result as Record<string, string>[]).map(record => record.id)).toEqual(input.slice(0, 20).map(line => line.split('\t')[0]));
    const data = f.store.reads.filter(read => f.store.kinds.get(read.key) === 'binary-data');
    expect(data.length).toBeLessThanOrEqual(2);
    expect(data.every(read => read.range!.length <= 1024 * 1024)).toBe(true);
    expect(f.store.reads.filter(read => read.key === `shards/${f.output.binary.hash}`)).toHaveLength(1);
  });

  it('keeps the rare driver match at a high identifier without loading common posting lists', async () => {
    const input = Array.from({ length: 2000 }, (_, n) => `${String(n).padStart(8, '0')}\tCOMMON ${n === 1999 ? 'UNIQUE' : 'OTHER'}\tACTIVE\tdetail`);
    const f = await paged(input);
    expect(await searchByName(f.store, f.config, 'common unique')).toMatchObject([{ id: '00001999', name: 'COMMON UNIQUE' }]);
    const data = f.store.reads.filter(read => f.store.kinds.get(read.key) === 'binary-data');
    expect(data).toHaveLength(1); expect(data[0].range!.length).toBeLessThan(8192);
  });

  it('uses bounded dictionary continuations to choose the same top prefix terms beyond one tree page', async () => {
    const input = Array.from({ length: 400 }, (_, n) => `${String(n).padStart(8, '0')}\tPREFIX${String(n).padStart(4, '0')}\tACTIVE\tdetail`);
    // A frequent term after the first 256 lexicographic keys must be selected.
    for (let n = 400; n < 425; n++) input.push(`${String(n).padStart(8, '0')}\tPREFIX0399\tACTIVE\tdetail`);
    const f = await paged(input), result = await searchByName(f.store, f.config, 'prefix');
    expect(result).toHaveLength(20);
    expect((result as Record<string, string>[]).some(record => record.id === '00000399')).toBe(true);
    expect(f.store.reads.every(read => !read.range || read.range.length <= 1024 * 1024)).toBe(true);
  });

  it('pins mutable source and output arguments before its first storage await', async () => {
    const f = await paged(['00000001\tENERGIA\tACTIVE\tdetail']);
    let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
    const storage = { get: async (...args: Parameters<MemoryObjects['get']>) => { await wait; return f.store.get(...args); } };
    const result = searchByName(storage, f.config, 'energia');
    f.output.binary.hash = 'f'.repeat(64); f.output.idLength = 128;
    f.config.fieldNames = ['changed']; f.config.primaryId.length = 128;
    release(); expect(await result).toEqual([{ id: '00000001', name: 'ENERGIA', status: 'ACTIVE' }]);
  });

  it('fails on a missing driver object instead of presenting empty successful search results', async () => {
    const f = await paged(['00000001\tENERGIA\tACTIVE\tdetail']);
    for (const [key, kind] of f.store.kinds) if (kind === 'binary-data') f.store.objects.delete(key);
    await expect(searchByName(f.store, f.config, 'energia')).rejects.toThrow('posting reads failed');
  });

  it('rejects legacy client instructions before trying to reinterpret a paged graph as an old dictionary', async () => {
    const f = await paged(['00000001\tENERGIA\tACTIVE\tdetail']);
    expect(await resolveQuery(f.store, f.config, 'energia')).toMatchObject({ error: 'search_mode_unavailable', status: 503 });
    expect(await getPostingData(f.store, f.config, 'energia')).toMatchObject({ error: 'search_mode_unavailable', status: 503 });
    expect(f.store.reads).toEqual([]);
  });
});
