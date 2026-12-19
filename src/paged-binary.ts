import type { Storage } from './storage.js';
import type { SourceConfig } from './source-config.js';
import { decodeRecord } from './binary-record.js';
import { addCounts, assertContentRef, assertTreeRef, PagedTreeReader, safeCount, TREE_PAGE_BYTES,
  type ContentRef, type TreeRef } from './paged-tree.js';

export const PAGED_BINARY_MAGIC = 'LBK1';
export const MAX_BINARY_OBJECT_BYTES = 256 * 1024 ** 2;
export const RECORD_FENCE_COUNT = 32;
export interface RecordSegment {
  ref: ContentRef; offset: number; length: number; count: number;
  /** Object-relative byte offsets, byte lengths, row counts; continuous. */
  fences: Array<[number, number, number]>;
}
export type RecordList = { count: number; inline: RecordSegment; tree?: never }
  | { count: number; tree: TreeRef; inline?: never };
export interface PagedBinaryRoot {
  format: typeof PAGED_BINARY_MAGIC; version: 1; idLength: number; fieldCount: number;
  width: 1 | 2; records: number; ids: number; index: TreeRef | null;
}
export function assertRecordSegment(value: unknown): asserts value is RecordSegment {
  const segment = value as RecordSegment;
  if (!segment) throw new Error('Invalid binary segment');
  assertContentRef(segment.ref, MAX_BINARY_OBJECT_BYTES);
  safeCount(segment.offset, true); safeCount(segment.length); safeCount(segment.count);
  if (segment.offset + segment.length > segment.ref.bytes || !Array.isArray(segment.fences)
    || !segment.fences.length || segment.fences.length > 128) throw new Error('Invalid binary segment extent');
  let offset = segment.offset, count = 0;
  for (const fence of segment.fences) {
    if (!Array.isArray(fence) || fence.length !== 3 || fence[0] !== offset) throw new Error('Non-contiguous binary fences');
    safeCount(fence[1]); safeCount(fence[2]);
    if (fence[2] > RECORD_FENCE_COUNT || fence[1] > RECORD_FENCE_COUNT * 65535) throw new Error('Binary fence exceeds read bound');
    offset += fence[1]; count = addCounts(count, fence[2]);
  }
  if (offset !== segment.offset + segment.length || count !== segment.count) throw new Error('Incomplete binary segment');
}
export function parseRecordList(value: unknown, weight: number): RecordList {
  const list = value as RecordList;
  if (!list || list.count !== weight || Boolean(list.inline) === Boolean(list.tree)) throw new Error('Invalid identifier record list');
  if (list.inline) { assertRecordSegment(list.inline); if (list.inline.count !== weight) throw new Error('Identifier record count mismatch'); }
  else { assertTreeRef(list.tree); if (list.tree.weight !== weight) throw new Error('Identifier subtree count mismatch'); }
  return list;
}
export function parsePagedBinaryRoot(bytes: Uint8Array): PagedBinaryRoot {
  if (bytes.length > TREE_PAGE_BYTES || String.fromCharCode(...bytes.subarray(0, 4)) !== PAGED_BINARY_MAGIC) throw new Error('Invalid paged binary root');
  const root = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(4))) as PagedBinaryRoot;
  if (!root || root.format !== PAGED_BINARY_MAGIC || root.version !== 1
    || !Number.isSafeInteger(root.idLength) || root.idLength < 1 || root.idLength > 128
    || !Number.isSafeInteger(root.fieldCount) || root.fieldCount < 0 || root.fieldCount > 65535
    || ![1, 2].includes(root.width)) throw new Error('Invalid paged binary codec');
  safeCount(root.records, true); safeCount(root.ids, true);
  if (root.index) {
    assertTreeRef(root.index);
    if (root.index.weight !== root.records || root.index.items !== root.ids) throw new Error('Paged binary root count mismatch');
  } else if (root.records || root.ids) throw new Error('Paged binary index missing');
  // Retain only the bounded schema. Unknown JSON properties must not inflate
  // the completed root cache or become alternate, unchecked graph references.
  const index = root.index ? { hash: root.index.hash, bytes: root.index.bytes, first: root.index.first,
    last: root.index.last, weight: root.index.weight, items: root.index.items, level: root.index.level } : null;
  return { format: PAGED_BINARY_MAGIC, version: 1, idLength: root.idLength, fieldCount: root.fieldCount,
    width: root.width, records: root.records, ids: root.ids, index };
}
export interface PagedLookupPage { records: Record<string, string>[]; total: number; offset: number; nextOffset: number | null }

/** One codec implementation for paginated lookups and streaming consumers.
 * Validate the entire bounded fence before exposing any of its records. */
function decodeFence(bytes: Uint8Array, source: SourceConfig, width: 1 | 2, id: string, count: number): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  let position = 0;
  while (position < bytes.length) {
    const record = decodeRecord(bytes, position, source, width, true);
    if (!record || record.id !== id || records.length >= count) throw new Error('Paged record identifier or fields mismatch');
    records.push({ [source.primaryId.name]: record.id, ...record.fields });
    position += record.size;
  }
  if (records.length !== count) throw new Error('Paged fence record count mismatch');
  return records;
}

/** Sequential cursor over one ID group. Coalesce adjacent fences into bounded
 * reads instead of seeking the same tree and downloading a root for each page.
 * It retains one byte batch and at most 32 decoded records. */
export function iteratePagedBinaryRecords(storage: Storage, source: SourceConfig, root: PagedBinaryRoot,
  id: string, limit: number, reader = new PagedTreeReader(storage)): AsyncGenerator<Record<string, string>> {
  safeCount(limit);
  source = { ...source, primaryId: { ...source.primaryId }, fieldNames: [...source.fieldNames] };
  root = { ...root, index: root.index ? { ...root.index } : null };
  if (source.primaryId.length !== root.idLength || source.fieldNames.length !== root.fieldCount) throw new Error('Paged source codec mismatch');
  return (async function* () {
    const found = await reader.find(root.index, id);
    if (!found) return;
    const list = parseRecordList(found.value, found.weight), wanted = Math.min(limit, list.count);
    let produced = 0;
    async function* segments() {
      if (list.inline) yield { entry: { value: list.inline, weight: list.inline.count }, skip: 0, take: wanted };
      else yield* reader.slice(list.tree, 0, wanted);
    }
    for await (const selected of segments()) {
      assertRecordSegment(selected.entry.value);
      const segment = selected.entry.value;
      if (selected.skip !== 0 || selected.entry.weight !== segment.count) throw new Error('Binary segment weight mismatch');
      let remaining = selected.take;
      for (let first = 0; first < segment.fences.length && remaining; ) {
        const start = segment.fences[first][0];
        let end = first, length = 0, count = 0;
        while (end < segment.fences.length && count < remaining) {
          const fence = segment.fences[end];
          if (end > first && length + fence[1] > 1024 * 1024) break;
          length += fence[1]; count += fence[2]; end++;
        }
        const object = await storage.get(`shards/${segment.ref.hash}`, { range: { offset: start, length } });
        if (!object) throw new Error('Paged record object unavailable');
        const bytes = new Uint8Array(await object.arrayBuffer());
        if (bytes.length !== length) throw new Error('Truncated paged records');
        for (let part = first; part < end; part++) {
          const [offset, size, rows] = segment.fences[part];
          const records = decodeFence(bytes.subarray(offset - start, offset - start + size), source, root.width, id, rows);
          for (const record of records) {
            if (!remaining) break;
            remaining--; produced++; yield record;
          }
        }
        first = end;
      }
      if (remaining) throw new Error('Incomplete binary segment cursor');
    }
    if (produced !== wanted) throw new Error('Incomplete paged binary cursor');
  })();
}

export interface PagedBinaryReference { ref: ContentRef; kind: 'binary-root' | 'index' | 'binary-data' }

/** Complete metadata reachability for GC/retirement. Read hash-checked pages,
 * never record bodies. Occurrences may repeat content addresses; consumers
 * externally sort/deduplicate them. This is not stored-record certification.
 */
export async function* walkPagedBinaryReferences(storage: Storage, index: ContentRef): AsyncGenerator<PagedBinaryReference> {
  assertContentRef(index); index = { hash: index.hash, bytes: index.bytes };
  const object = await storage.get(`shards/${index.hash}`, { range: { offset: 0, length: index.bytes } });
  if (!object) throw new Error('Paged binary root unavailable');
  const bytes = await object.arrayBuffer();
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  if (bytes.byteLength !== index.bytes || digest !== index.hash) throw new Error('Paged binary root checksum or extent mismatch');
  const root = parsePagedBinaryRoot(new Uint8Array(bytes)), reader = new PagedTreeReader(storage, 0);
  yield { ref: { ...index }, kind: 'binary-root' };
  let ids = 0, records = 0;
  let active: { hash: string; bytes: number; offset: number } | undefined;
  function reference(segment: RecordSegment): PagedBinaryReference {
    assertRecordSegment(segment);
    if (active && active.offset === active.bytes) active = undefined;
    if (!active) {
      if (segment.offset !== 0) throw new Error('Paged data coverage must start at zero');
      active = { ...segment.ref, offset: 0 };
    }
    if (active.hash !== segment.ref.hash || active.bytes !== segment.ref.bytes || active.offset !== segment.offset) throw new Error('Paged data segments overlap or omit bytes');
    active.offset += segment.length;
    return { ref: { ...segment.ref }, kind: 'binary-data' };
  }
  for await (const item of reader.walk(root.index)) {
    yield { ref: { hash: item.ref.hash, bytes: item.ref.bytes }, kind: 'index' };
    if (item.page.type !== 'leaf') continue;
    for (const entry of item.page.entries) {
      if (entry.key.length !== root.idLength) throw new Error('Paged identifier length mismatch');
      const list = parseRecordList(entry.value, entry.weight); let idRecords = 0;
      if (list.inline) { yield reference(list.inline); idRecords = list.inline.count; }
      else for await (const part of reader.walk(list.tree)) {
        yield { ref: { hash: part.ref.hash, bytes: part.ref.bytes }, kind: 'index' };
        if (part.page.type === 'leaf') for (const segment of part.page.entries) {
          assertRecordSegment(segment.value);
          if (segment.weight !== segment.value.count) throw new Error('Binary segment weight mismatch');
          yield reference(segment.value); idRecords = addCounts(idRecords, segment.value.count);
        }
      }
      if (idRecords !== list.count) throw new Error('Paged identifier record count mismatch');
      records = addCounts(records, idRecords); ids = addCounts(ids, 1);
    }
  }
  if (active && active.offset !== active.bytes) throw new Error('Incomplete paged data coverage');
  if (ids !== root.ids || records !== root.records) throw new Error('Paged binary graph totals mismatch');
}

/** Bound each physical read to at most 32 original rows. The requested page
 * may span any number of shards; no prefix or repeated ID must stay in one.
 */
export async function readPagedBinary(storage: Storage, source: SourceConfig, root: PagedBinaryRoot, id: string,
  page?: { offset: number; limit: number }): Promise<PagedLookupPage> {
  if (source.primaryId.length !== root.idLength || source.fieldNames.length !== root.fieldCount) throw new Error('Paged source codec mismatch');
  const offset = page?.offset ?? 0, limit = page?.limit ?? Number.MAX_SAFE_INTEGER;
  safeCount(offset, true); safeCount(limit);
  const reader = new PagedTreeReader(storage), found = await reader.find(root.index, id);
  const result: PagedLookupPage = { records: [], total: found?.weight ?? 0, offset, nextOffset: null };
  if (!found) return result;
  const list = parseRecordList(found.value, found.weight);
  if (offset >= list.count) return result;
  const wanted = Math.min(limit, list.count - offset);
  async function* segments() {
    if (list.inline) yield { segment: list.inline, skip: offset, take: wanted };
    else for await (const selected of reader.slice(list.tree, offset, wanted)) {
      assertRecordSegment(selected.entry.value);
      if (selected.entry.weight !== selected.entry.value.count) throw new Error('Binary segment weight mismatch');
      yield { segment: selected.entry.value, skip: selected.skip, take: selected.take };
    }
  }
  for await (const selected of segments()) {
    let skip = selected.skip, remaining = selected.take;
    for (const [start, length, count] of selected.segment.fences) {
      if (skip >= count) { skip -= count; continue; }
      const object = await storage.get(`shards/${selected.segment.ref.hash}`, { range: { offset: start, length } });
      if (!object) throw new Error('Paged record object unavailable');
      const bytes = new Uint8Array(await object.arrayBuffer());
      if (bytes.length !== length) throw new Error('Truncated paged records');
      const records = decodeFence(bytes, source, root.width, id, count);
      const chosen = records.slice(skip, skip + remaining);
      result.records.push(...chosen); remaining -= chosen.length;
      skip = 0; if (!remaining) break;
    }
    if (remaining) throw new Error('Incomplete binary segment page');
  }
  if (result.records.length !== wanted) throw new Error('Incomplete paged lookup');
  result.nextOffset = offset + result.records.length < list.count ? offset + result.records.length : null;
  return result;
}
