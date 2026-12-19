/**
 * Binary lookup engine.
 *
 * 1. Load .idx from storage (cached in memory across calls)
 * 2. Binary search prefix index → shard + byte range
 * 3. Range request to the correct shard file
 * 4. Linear scan within chunk for exact ID match
 */

import type { SourceConfig } from './source-config.js';
import type { Storage } from './storage.js';
import { encodeIndexPrefix } from './prefix.js';
import { parseLookupDirectory, selectLookupRange } from './lookup-directory.js';
import { decodeRecord } from './binary-record.js';
import { PAGED_BINARY_MAGIC, parsePagedBinaryRoot, readPagedBinary, type PagedBinaryRoot } from './paged-binary.js';
import { TREE_PAGE_BYTES } from './paged-tree.js';
import { belongsToSource, sourceCacheKey } from './source-cache.js';

const MAGIC = new Uint8Array([0x4c, 0x49, 0x44, 0x58]); // "LIDX"
const HEADER_SIZE = 16;
const ENTRY_SIZE = 16;

const SAFE_NAME_RE = /^[a-zA-Z0-9_-]+$/;

function assertSafeBaseName(name: string): void {
  if (!SAFE_NAME_RE.test(name)) throw new Error(`Invalid baseName: ${name}`);
}

interface IndexEntry {
  prefix: number;
  shard: number;
  offset: number;
  length: number;
}

// The index kept in cache: the raw .idx bytes (a DataView over them) + entry count.
// Crucially NOT a materialized IndexEntry[] — for an 18M-record source that array is
// tens/hundreds of thousands of objects, and at low traffic every request lands on a
// fresh isolate (cache empty) and would pay that allocation. Binary-searching the
// buffer directly costs O(log N) u32 reads and allocates one IndexEntry, for the match.
interface RawIndex {
  layout: 'prefix';
  view: DataView;
  count: number;
  fieldLengthBytes: 1 | 2;
}

type LoadedIndex = RawIndex | { layout: 'paged'; root: PagedBinaryRoot };
const INDEX_CACHE_BYTES = 16 * 1024 ** 2;
const indexCache = new Map<string, { index: LoadedIndex; bytes: number }>();
let cachedIndexBytes = 0;
let cacheEpoch = 0;

function parseHeader(buf: ArrayBuffer): LoadedIndex {
  if (buf.byteLength < 4) throw new Error('Truncated index header');
  if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) === PAGED_BINARY_MAGIC) {
    return { layout: 'paged', root: parsePagedBinaryRoot(new Uint8Array(buf)) };
  }
  if (buf.byteLength < HEADER_SIZE) throw new Error('Truncated index header');
  const view = new DataView(buf);
  for (let i = 0; i < 4; i++) {
    if (view.getUint8(i) !== MAGIC[i]) throw new Error('Invalid index magic');
  }
  const width = view.getUint32(12, true);
  if (width !== 0 && width !== 1 && width !== 2) throw new Error('Unsupported binary field-length width');
  const count = view.getUint32(4, true);
  if (HEADER_SIZE + count * ENTRY_SIZE !== buf.byteLength) throw new Error('Invalid prefix index extent');
  return { layout: 'prefix', view, count, fieldLengthBytes: width === 2 ? 2 : 1 };
}

async function loadRawIndex(storage: Storage, source: SourceConfig): Promise<LoadedIndex> {
  assertSafeBaseName(source.baseName);
  const key = sourceCacheKey(source), epoch = cacheEpoch;
  const cached = key === null ? undefined : indexCache.get(key);
  if (cached) {
    indexCache.delete(key!); indexCache.set(key!, cached);
    return cached.index;
  }
  // Only completed immutable data is shared. A request must never await I/O
  // owned by a different Workers request, including an in-flight cold load.
  const obj = await storage.get(`${source.baseName}.idx`);
  if (!obj) throw new Error(`Index file not found: ${source.baseName}.idx`);
  const bytes = await obj.arrayBuffer(), index = parseHeader(bytes);
  // Charge each small decoded root a whole page, rather than its wire bytes,
  // to bound both root count and object/string overhead in the shared cache.
  const cacheBytes = index.layout === 'paged' ? TREE_PAGE_BYTES : Math.max(4096, bytes.byteLength);
  if (key !== null && epoch === cacheEpoch && cacheBytes <= INDEX_CACHE_BYTES) {
    const previous = indexCache.get(key);
    if (previous) { cachedIndexBytes -= previous.bytes; indexCache.delete(key); }
    while (indexCache.size && cachedIndexBytes + cacheBytes > INDEX_CACHE_BYTES) {
      const oldest = indexCache.keys().next().value!;
      cachedIndexBytes -= indexCache.get(oldest)!.bytes; indexCache.delete(oldest);
    }
    indexCache.set(key, { index, bytes: cacheBytes }); cachedIndexBytes += cacheBytes;
  }
  return index;
}

/**
 * Public: the fully materialized index. Kept for backward compatibility / external
 * callers — the hot lookup path uses loadRawIndex + findPrefixRaw and never pays this
 * allocation. Materializes on demand from the cached buffer.
 */
export async function loadIndex(storage: Storage, source: SourceConfig): Promise<IndexEntry[]> {
  if (storage.resolveSource) source = await storage.resolveSource(source);
  const raw = await loadRawIndex(storage, source);
  if (raw.layout !== 'prefix') throw new Error('Paged indexes cannot be materialized as prefix entries');
  const { view, count } = raw;
  const entries: IndexEntry[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = HEADER_SIZE + i * ENTRY_SIZE;
    entries[i] = {
      prefix: view.getUint32(off, true),
      shard: view.getUint32(off + 4, true),
      offset: view.getUint32(off + 8, true),
      length: view.getUint32(off + 12, true),
    };
  }
  return entries;
}

/** Clear cached index (useful for tests or hot-reloading) */
export function clearIndexCache(baseName?: string): void {
  cacheEpoch++;
  if (baseName) {
    for (const [key, entry] of indexCache) if (belongsToSource(key, baseName)) {
      cachedIndexBytes -= entry.bytes; indexCache.delete(key);
    }
  } else {
    indexCache.clear();
    cachedIndexBytes = 0;
  }
}

// Binary search the raw index buffer (entries are 16 bytes, sorted by prefix u32).
// Reads u32s directly; allocates a single IndexEntry, only for the match.
function findPrefixRaw(raw: RawIndex, prefix: number): IndexEntry | null {
  const { view, count } = raw;
  let lo = 0;
  let hi = count - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const off = HEADER_SIZE + mid * ENTRY_SIZE;
    const p = view.getUint32(off, true);
    if (p === prefix) {
      return {
        prefix: p,
        shard: view.getUint32(off + 4, true),
        offset: view.getUint32(off + 8, true),
        length: view.getUint32(off + 12, true),
      };
    }
    if (p < prefix) lo = mid + 1;
    else hi = mid - 1;
  }

  return null;
}

// Compare a record's ID (at offset) against the target's pre-encoded `idBytes`,
// WITHOUT decoding fields and WITHOUT allocating per record. The linear scan walks a
// whole prefix chunk (tens of thousands of records for a coarse prefixLength), so the
// per-record cost dominates: the previous version allocated a DataView + an id String
// per record (~25ms warm on SUNAT padrón). Here we read the u16 length and compare ID
// bytes inline — measured ~42× faster on the scan. Returns cmp (-1/0/1) + record size,
// or null if malformed (mirrors decodeRecord so the scan terminates identically).
//
// Records are sorted by ID; IDs are fixed-length single-byte (ASCII) values, so a
// byte-wise comparison is equivalent to the String comparison it replaces. Fields are
// still decoded once, only for the matching record (decodeRecord).
function compareRecordId(
  data: Uint8Array,
  offset: number,
  idBytes: Uint8Array,
): { cmp: number; size: number } | null {
  if (offset + 2 > data.length) return null;
  const recordLen = data[offset] | (data[offset + 1] << 8); // u16 LE, no DataView
  const idLen = idBytes.length;
  if (recordLen < 2 + idLen) return null;
  if (offset + recordLen > data.length) return null;
  const base = offset + 2;
  let cmp = 0;
  for (let k = 0; k < idLen; k++) {
    const a = data[base + k];
    const b = idBytes[k];
    if (a !== b) {
      cmp = a < b ? -1 : 1;
      break;
    }
  }
  return { cmp, size: recordLen };
}

// Pre-encode the target ID as single-byte char codes, once per lookup. Stored IDs are
// fixed `idLen` ASCII bytes; the route validates id length/charset before we get here.
function encodeId(id: string, idLen: number): Uint8Array {
  const bytes = new Uint8Array(idLen);
  for (let k = 0; k < idLen; k++) bytes[k] = id.charCodeAt(k) & 0xff;
  return bytes;
}

export interface LookupPage {
  records: Record<string, string>[];
  total: number;
  offset: number;
  nextOffset: number | null;
}

async function readRecords(storage: Storage, source: SourceConfig, id: string,
  page?: { offset: number; limit: number }): Promise<LookupPage> {
  const raw = await loadRawIndex(storage, source);
  if (raw.layout === 'paged') return readPagedBinary(storage, source, raw.root, id, page);
  const prefix = encodeIndexPrefix(id.substring(0, source.primaryId.prefixLength));
  const entry = findPrefixRaw(raw, prefix);
  const empty = (): LookupPage => ({ records: [], total: 0, offset: page?.offset ?? 0, nextOffset: null });
  if (!entry) return empty();
  const idBytes = encodeId(id, source.primaryId.length);
  let range = { offset: entry.offset, length: entry.length };
  let skip = page?.offset ?? 0, take = page?.limit ?? Infinity;
  let expectedTotal: number | undefined;
  // Small prefixes already cost one small range read. Oversized groups benefit
  // from one small sidecar followed by exactly this identifier's record blocks.
  if (entry.length > 64 * 1024 && storage.getLookupDirectory) {
    const object = await storage.getLookupDirectory(`${source.baseName}.idx`, entry);
    if (object) {
      const directory = parseLookupDirectory(await object.arrayBuffer(), entry, source.primaryId.length, raw.fieldLengthBytes);
      const selected = selectLookupRange(directory, idBytes, skip, take);
      if (!selected) return empty();
      range = { offset: selected.offset, length: selected.length };
      skip = selected.skip; take = selected.take; expectedTotal = selected.total;
      if (!range.length) return { ...empty(), total: expectedTotal };
    }
  }
  const object = await storage.get(`${source.baseName}-${entry.shard}.bin`, { range });
  if (!object) {
    if (expectedTotal !== undefined) throw new Error('Exact lookup shard unavailable');
    return empty();
  }
  const data = new Uint8Array(await object.arrayBuffer());
  if (data.byteLength !== range.length) throw new Error('Truncated lookup range');
  const records: Record<string, string>[] = [];
  let position = 0, matched = 0;
  while (position < data.length) {
    const record = compareRecordId(data, position, idBytes);
    if (!record) throw new Error('Malformed lookup record');
    if (expectedTotal !== undefined && record.cmp !== 0) throw new Error('Exact lookup identifier mismatch');
    if (record.cmp > 0) break;
    if (record.cmp === 0) {
      if (matched >= skip && records.length < take) {
        const decoded = decodeRecord(data, position, source, raw.fieldLengthBytes);
        if (!decoded) {
          if (expectedTotal !== undefined) throw new Error('Malformed lookup fields');
          matched++; position += record.size; continue;
        }
        records.push({ [source.primaryId.name]: decoded.id, ...decoded.fields });
      }
      matched++;
    }
    position += record.size;
  }
  if (expectedTotal !== undefined && records.length !== take && Number.isFinite(take)) throw new Error('Incomplete lookup page');
  if (expectedTotal !== undefined && !page && matched !== expectedTotal) throw new Error('Incomplete exact lookup');
  const offset = page?.offset ?? 0, total = expectedTotal ?? matched;
  return { records, total, offset, nextOffset: offset + records.length < total ? offset + records.length : null };
}

export async function lookupId(storage: Storage, source: SourceConfig, id: string): Promise<Record<string, string> | null> {
  if (storage.resolveSource) source = await storage.resolveSource(source);
  return (await readRecords(storage, source, id, { offset: 0, limit: 1 })).records[0] ?? null;
}

/** All original records for this ID, unchanged order and shape. */
export async function lookupIds(storage: Storage, source: SourceConfig, id: string): Promise<Record<string, string>[]> {
  if (storage.resolveSource) source = await storage.resolveSource(source);
  return (await readRecords(storage, source, id)).records;
}

/** Explicit pagination. Missing sidecars preserve correctness via legacy scan. */
export async function lookupIdsPage(storage: Storage, source: SourceConfig, id: string, options: { offset: number; limit: number }): Promise<LookupPage> {
  if (!Number.isSafeInteger(options.offset) || options.offset < 0 || !Number.isSafeInteger(options.limit) || options.limit < 1) throw new Error('Invalid lookup page');
  if (storage.resolveSource) source = await storage.resolveSource(source);
  return readRecords(storage, source, id, options);
}
