// Build a lookup index and a search index from a sorted TSV, then query both
// through a tiny filesystem-backed Storage adapter. All records are synthetic.
//
//   npm run build && node examples/quickstart.mjs
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lookupId, searchByName } from '../dist/index.js';
import { buildBinaryFiles, buildSearchIndex } from '../dist/build.js';

// 1. Sorted, tab-separated input: id <TAB> name <TAB> status <TAB> city
const rows = [
  '00000001\tACME HOLDINGS S.A.C.\tACTIVE\tLIMA',
  '00000002\tANDES SOLAR ENERGY S.A.\tACTIVE\tAREQUIPA',
  '00000003\tACME LOGISTICS E.I.R.L.\tINACTIVE\tCUSCO',
  '00000004\tPACIFIC FISHERIES S.A.\tACTIVE\tPIURA',
];
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'registry-engine-quickstart-'));
const input = path.join(dir, 'companies.tsv');
await fs.writeFile(input, rows.join('\n'));

// 2. Build: prefix index + record shards, then an inverted index with inline name/status.
await buildBinaryFiles(input, dir, 'companies', { idLength: 8, idRegex: /^\d{8}$/, prefixLength: 4, fieldCount: 3 });
await buildSearchIndex(input, dir, 'companies', { idRegex: /^\d{8}$/, searchFieldIndex: 0, statusFieldIndex: 1 }, rows.length);

// 3. Storage adapter: anything that can return whole objects or byte ranges (R2, S3, fs, memory).
const storage = {
  async get(key, options) {
    let bytes;
    try { bytes = await fs.readFile(path.join(dir, key)); } catch { return null; }
    if (options?.range) bytes = bytes.subarray(options.range.offset, options.range.offset + options.range.length);
    return { byteLength: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  },
};

// 4. Describe the dataset and query it.
const source = {
  baseName: 'companies',
  primaryId: { name: 'id', length: 8, regex: /^\d{8}$/, prefixLength: 4 },
  fieldNames: ['name', 'status', 'city'],
  searchFieldIndex: 0,
  statusFieldIndex: 1,
};

console.log(await lookupId(storage, source, '00000002'));
console.log(await searchByName(storage, source, 'acme'));
console.log(await searchByName(storage, source, 'acme logi')); // last token is a prefix (autocomplete)

await fs.rm(dir, { recursive: true, force: true });
