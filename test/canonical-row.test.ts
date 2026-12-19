import {afterEach, expect, it} from 'vitest';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildBinaryFiles, buildSearchIndex, buildPagedBinary, buildPagedSearchIndex, buildReferenceObject,
  parseCanonicalRow, formatCanonicalRow, canonicalTransportBudget} from '../src/build.js';
import {lookupIds, searchByName, clearIndexCache, clearSearchCache} from '../src/index.js';
import {readPagedSearchPostings} from '../src/paged-search.js';
import type {SourceConfig} from '../src/source-config.js';
import type {Storage} from '../src/storage.js';
import {MemoryObjects, rows} from './paged-fixture.js';

const encoding = 'json-string-v1' as const;
const binary = {idLength: 8, idRegex: /^\d{8}$/, prefixLength: 2, fieldCount: 2, fieldLengthBytes: 2 as const, inputFieldEncoding: encoding};
const source: SourceConfig = {country: 'xx', institution: 'fixture', dataset: 'codec', source: 'codec', baseName: 'codec', routePath: '/xx/fixture/codec',
  primaryId: {name: 'id', length: 8, regex: /^\d{8}$/, prefixLength: 2}, alternateIds: [], fieldNames: ['name', 'value'], searchFieldIndex: 0, statusFieldIndex: 1};
const directories: string[] = [];
function directory() {const root = mkdtempSync(join(tmpdir(), 'canonical-codec-')); directories.push(root); return root;}
function fileStorage(root: string): Storage {return {get: async (key, options) => {
  try {
    const full = readFileSync(join(root, key)), range = options?.range;
    const selected = range ? full.subarray(range.offset, range.offset + range.length) : full;
    return {arrayBuffer: async () => Uint8Array.from(selected).buffer};
  } catch {return null;}
}};}
afterEach(() => {clearIndexCache(); clearSearchCache(); for (const root of directories.splice(0)) rmSync(root, {recursive: true, force: true});});

const values = ['literal\\t and "quotes" | pipes', '\tboundary\t', 'CR\rLF\nCRLF\r\n', '\0\u0001\u001f\u007f\u0093',
  'Español ß ä português Кириллица Ελληνικά العربية 中文 हिन्दी 😀 e\u0301', '', 'x'.repeat(1187)];
const records = values.map((value, index) => [String(index).padStart(8, '0'), value, '\t\n\\"']);

it.each([false, true])('round trips every original field through binary build and ordinary lookup (paged=%s)', async paged => {
  const input = records.map(row => formatCanonicalRow(row, encoding));
  let storage: Storage;
  if (paged) {
    const store = new MemoryObjects(); await buildPagedBinary(rows(input), store.sink, {...binary, maxDataBytes: 4096}); storage = store;
  } else {
    const root = directory(); await buildBinaryFiles(rows(input), root, source.baseName, binary); storage = fileStorage(root);
  }
  for (const [id, name, value] of records) expect(await lookupIds(storage, source, id)).toEqual([{id, name, value}]);
});

const sortPairs = async function* (input: AsyncIterable<string>) {
  const all: string[] = []; for await (const line of input) all.push(line);
  yield* all.sort((a, b) => {const x = a.split('\t'), y = b.split('\t'); return Buffer.compare(Buffer.from(x[0]), Buffer.from(y[0])) || Buffer.compare(Buffer.from(x[1]), Buffer.from(y[1]));});
};
it.each(['v1', 'v3'] as const)('preserves inline and hydrated search fields including temporary pairs (%s)', async postingFormat => {
  for (const external of [false, true]) {
    clearIndexCache(); clearSearchCache();
    const root = directory(), record = ['12345678', 'ALPHA\tCafé\n中文', 'ACT\tIVO\r\n'];
    const input = formatCanonicalRow(record, encoding);
    await buildBinaryFiles(rows([input]), root, source.baseName, binary);
    await buildSearchIndex(rows([input]), root, source.baseName, {inputFieldEncoding: encoding, searchFieldIndex: 0, statusFieldIndex: 1, idRegex: binary.idRegex,
      postingFormat, ...(external ? {sortPairs} : {})}, 1);
    const result = await searchByName(fileStorage(root), source, 'alpha');
    expect(result).toHaveLength(1);
    expect((result as Record<string, string>[])[0]).toMatchObject({id: record[0], name: record[1], value: record[2]});
  }
});

it('preserves separators through paged search sorting, posting construction and runtime reads', async () => {
  const store = new MemoryObjects(), record = ['12345678', 'ALPHA\tCafé\n中文', 'ACT\tIVO\r\n'];
  const output = await buildPagedSearchIndex(rows([formatCanonicalRow(record, encoding)]), store.sink, {
    inputFieldEncoding: encoding, searchFieldIndex: 0, statusFieldIndex: 1, idRegex: binary.idRegex, idLength: 8, sortPairs,
  }, 1);
  expect((await readPagedSearchPostings(store, output, 'alpha', {offset: 0, limit: 1})).records)
    .toEqual([{id: record[0], name: record[1], status: record[2]}]);
});

it('keeps reference field boundaries exact while preserving legacy trimming by default', async () => {
  const root = directory(), output = join(root, 'reference.json');
  const fields = ['\tA\t', 'B\r\n C \\ "'];
  await buildReferenceObject(rows([formatCanonicalRow(['01', ...fields], encoding)]), output, {fields: ['a', 'b'], codeRegex: /^\d{2}$/, inputFieldEncoding: encoding});
  expect(JSON.parse(readFileSync(output, 'utf8')).rows['01']).toEqual(fields);
  await buildReferenceObject(rows(['01\t A \t B ']), output, {fields: ['a', 'b'], codeRegex: /^\d{2}$/});
  expect(JSON.parse(readFileSync(output, 'utf8')).rows['01']).toEqual(['A', 'B']);
});

it('retains byte-identical legacy artifacts for representable fields', async () => {
  const roots = [directory(), directory()], record = ['12345678', 'Café Alpha', 'ACTIVE'];
  for (const [index, root] of roots.entries()) {
    const inputFieldEncoding = index ? encoding : undefined;
    const input = formatCanonicalRow(record, inputFieldEncoding);
    await buildBinaryFiles(rows([input]), root, source.baseName, {...binary, inputFieldEncoding});
    await buildSearchIndex(rows([input]), root, source.baseName, {inputFieldEncoding, searchFieldIndex: 0, statusFieldIndex: 1, idRegex: binary.idRegex}, 1);
  }
  for (const file of ['codec.idx', 'codec-0.bin', 'codec-search.idx', 'codec-search-0.dat'])
    expect(readFileSync(join(roots[0], file))).toEqual(readFileSync(join(roots[1], file)));
});

it.each(['unquoted', 'null', '42', 'true', '[]', '{}', '"\\ud800"', '"trailing"garbage', '"bad\\x00"'])('rejects malformed or non-string encoded fields: %s', async field => {
  const root = directory();
  await expect(buildBinaryFiles(rows([`12345678\t${field}\t""`]), root, source.baseName, binary)).rejects.toThrow();
});

it('enforces field widths and record limits after decoding rather than on escape lengths', async () => {
  const root = directory();
  const input = (value: string) => rows([formatCanonicalRow(['12345678', value, ''], encoding)]);
  await buildBinaryFiles(input('\n'.repeat(255)), root, source.baseName, {...binary, fieldLengthBytes: 1});
  await expect(buildBinaryFiles(input('é'.repeat(128)), root, source.baseName, {...binary, fieldLengthBytes: 1})).rejects.toThrow('field exceeds');
  await expect(buildBinaryFiles(input('\n'.repeat(65536)), root, source.baseName, binary)).rejects.toThrow('field exceeds');
  await expect(buildBinaryFiles(input('\n'.repeat(65524)), root, source.baseName, binary)).rejects.toThrow('record exceeds');
  const store = new MemoryObjects();
  await buildPagedBinary(input('\n'.repeat(40000)), store.sink, {...binary, maxDataBytes: 128 * 1024});
  expect((await lookupIds(store, source, '12345678'))[0].name).toBe('\n'.repeat(40000));
});

it('uses unambiguous encoded reference tuples for duplicate reconciliation', async () => {
  const root = directory(), output = join(root, 'reference.json');
  const inputs = [['01', 'a\tb', 'c'], ['01', 'a', 'b\tc']];
  for (const input of [inputs, [...inputs].reverse()]) {
    await buildReferenceObject(rows(input.map(row => formatCanonicalRow(row, encoding))), output,
      {fields: ['a', 'b'], codeRegex: /^\d{2}$/, duplicatePolicy: 'max-values', inputFieldEncoding: encoding});
    expect(JSON.parse(readFileSync(output, 'utf8')).rows['01']).toEqual(['a\tb', 'c']);
  }
});

it('bounds decoded long search records while escaping temporary inline pairs', async () => {
  const store = new MemoryObjects(), text = 'ALPHA' + '\n'.repeat(40000);
  const output = await buildPagedSearchIndex(rows([formatCanonicalRow(['12345678', text, ''], encoding)]), store.sink,
    {idLength: 8, idRegex: binary.idRegex, searchFieldIndex: 0, statusFieldIndex: 1, sortPairs, inputFieldEncoding: encoding}, 1);
  expect((await readPagedSearchPostings(store, output, 'alpha', {offset: 0, limit: 1})).records[0].name).toBe(text.slice(0, 80));
});

it('rejects field-count mismatch, literal separators, invalid Unicode and unsupported codecs', async () => {
  const root = directory();
  for (const line of ['12345678\t"one"', '12345678\t"one"\t"two"\t"extra"'])
    await expect(buildBinaryFiles(rows([line]), root, source.baseName, binary)).rejects.toThrow('field count');
  expect(() => formatCanonicalRow(['123\t4', 'x'], encoding)).toThrow('literal');
  expect(() => formatCanonicalRow(['1234', '\ud800'], encoding)).toThrow('Unicode');
  expect(() => formatCanonicalRow(['1234', '\t'])).toThrow('select json-string-v1');
  expect(() => parseCanonicalRow('1234\t"x"', 'guess' as typeof encoding)).toThrow('Unsupported');
  expect(() => canonicalTransportBudget(0, encoding)).toThrow('budget');
  expect(parseCanonicalRow('1234\tliteral\\t')).toEqual(['1234', 'literal\\t']);
});
