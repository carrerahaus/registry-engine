/**
 * Inverted-index search engine.
 *
 * V1 (.dat entries = uint64 ID, 8 bytes each):
 *   Requires secondary lookupId calls to fetch display fields.
 *
 * V2 (.dat entries = 110 bytes: uint64 ID + name + status, magic "LSRY"):
 *   Legacy inline format. Read-only — new indexes build as V3.
 *
 * V3 (.dat entries = 128 bytes: string ID + name + status, magic "LSR3"):
 *   String IDs (alphanumeric supported). Zero secondary lookups.
 *
 * Common path:
 *   1. Load search .idx from storage (cached globally)
 *   2. Tokenize query
 *   3. Resolve tokens: exact or prefix scan (last token = autocomplete)
 *   4. Fetch posting lists in parallel via range requests
 *   5. Union prefix-expanded lists, then merge-intersect smallest-first
 *   6. Score (IDF + phrase proximity + position + specificity)
 *   7. V1: lookupId for full records. V2/V3: return inline fields directly.
 */

import { tokenize, isAllStopWords } from './tokenize.js';
import { lookupId } from './lookup.js';
import type { SourceConfig } from './source-config.js';
import type { Storage } from './storage.js';
import { SEARCH_PAGE_TERMS, parseSearchDirectory } from './search-directory.js';
import { belongsToSource, sourceCacheKey } from './source-cache.js';
import { resolveSearchToken, MAX_PREFIX_SCAN, type SearchTermWeight } from './search-terms.js';
import { openPagedSearchReader } from './paged-search.js';

// V1 magic: "LSRX"
const MAGIC_V1 = new Uint8Array([0x4c, 0x53, 0x52, 0x58]);
// V2 magic: "LSRY" — legacy inline stored fields (uint64 IDs)
const MAGIC_V2 = new Uint8Array([0x4c, 0x53, 0x52, 0x59]);
// V3 magic: "LSR3" — string IDs + inline fields
const MAGIC_V3 = new Uint8Array([0x4c, 0x53, 0x52, 0x33]);

const HEADER_SIZE = 16;
const ENTRY_SIZE = 32;
const TERM_LEN = 22;

const ENTRY_SIZE_V2 = 110;
const ENTRY_SIZE_V3 = 128;

const MAX_POSTINGS = 50_000;
const MAX_RESULTS = 20;
const CANDIDATE_POOL = 30;
const PREFIX_IDF_WEIGHT = 0.8;
const DEFAULT_TOTAL_DOCS = 18_000_000;

const MAX_POSTING_CACHE_ENTRIES = 200;
const MAX_POSTING_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_DICTIONARY_CACHE_BYTES = 8 * 1024 * 1024;
const TERMS_PER_PAGE = SEARCH_PAGE_TERMS;
const MAX_DIRECTORY_BYTES = 1024 * 1024;
// Dictionary pages include no JS objects per term: 64 KiB of binary entries.
const dictionaryPages = new Map<string, ArrayBuffer>();
let cacheGeneration = 0;
let dictionaryBytes = 0;
interface CachedPosting { v1?: BigUint64Array; v2?: PostingEntryV2[]; ts: number; bytes: number }
const postingCache = new Map<string, CachedPosting>();

interface TermEntry {
  term: string;
  shard: number;
  offset: number;
  count: number;
}

interface ResolvedToken<T = TermEntry> {
  entries: T[];
  isPrefix: boolean;
  totalDf: number;
}

interface SearchIndexCache {
  key: string;
  namespace: string | null;
  generation: number;
  termCount: number;
  totalDocs: number;
  version: 1 | 2 | 3;
  fences?: ArrayBuffer;
}

interface PostingEntryV2 {
  id: string;
  name: string;
  status: string;
}

const searchIndexCache = new Map<string, SearchIndexCache>();


const SAFE_NAME_RE = /^[a-zA-Z0-9_-]+$/;

async function loadSearchIndex(storage: Storage, source: SourceConfig): Promise<SearchIndexCache> {
  if (!SAFE_NAME_RE.test(source.baseName)) throw new Error(`Invalid baseName: ${source.baseName}`);
  const cacheKey = sourceCacheKey(source);
  const cached = cacheKey === null ? undefined : searchIndexCache.get(cacheKey);
  if (cached?.generation === cacheGeneration) return cached;

  const generation = cacheGeneration;
  // Only completed bytes are shared. R2 promises belong to the request that
  // created them; sharing across Worker requests can cancel another's I/O.
  return (async () => {
    const key = `${source.baseName}-search.idx`;
    const directoryObject = await storage.getSearchDirectory?.(key);
    const directory = directoryObject ? parseSearchDirectory(await directoryObject.arrayBuffer()) : undefined;
    const obj = directory ? undefined : await storage.get(key, { range: { offset: 0, length: HEADER_SIZE } });
    if (!directory && !obj) throw new Error(`Search index not found: ${key}`);
    const buf = directory?.header ?? await obj!.arrayBuffer();

    if (buf.byteLength !== HEADER_SIZE) throw new Error(`Truncated search header: ${key}`);
    const magic = new Uint8Array(buf, 0, 4);
    const magicMatch = (ref: Uint8Array) =>
      magic[0] === ref[0] && magic[1] === ref[1] && magic[2] === ref[2] && magic[3] === ref[3];
    const isV3 = magicMatch(MAGIC_V3);
    const isV2 = !isV3 && magicMatch(MAGIC_V2);
    const isV1 = !isV3 && !isV2 && magicMatch(MAGIC_V1);
    if (!isV1 && !isV2 && !isV3) throw new Error('Invalid search index magic');

    const view = new DataView(buf);
    const termCount = view.getUint32(4, true);
    const storedTotal = view.getUint32(12, true);
    const totalDocs = storedTotal > 0 ? storedTotal : DEFAULT_TOTAL_DOCS;
    const version: 1 | 2 | 3 = isV3 ? 3 : isV2 ? 2 : 1;

    const entry: SearchIndexCache = { key, namespace: cacheKey === null ? null : `${cacheKey}-search.idx`, generation, termCount, totalDocs, version, fences: directory?.fences };
    let bytes = [...searchIndexCache.values()].reduce((sum, e) => sum + (e.fences?.byteLength ?? 0), 0);
    while (searchIndexCache.size && (searchIndexCache.size >= 200 || bytes + (entry.fences?.byteLength ?? 0) > MAX_DIRECTORY_BYTES)) {
      const oldest = searchIndexCache.keys().next().value!;
      bytes -= searchIndexCache.get(oldest)!.fences?.byteLength ?? 0;
      searchIndexCache.delete(oldest);
    }
    if (cacheKey !== null && generation === cacheGeneration) searchIndexCache.set(cacheKey, entry);
    return entry;
  })();
}

async function readDictionaryPage(storage: Storage, index: SearchIndexCache, page: number): Promise<ArrayBuffer> {
  const key = `${index.namespace ?? index.key}/${page}`;
  const hit = index.namespace === null ? undefined : dictionaryPages.get(key);
  if (hit && index.generation === cacheGeneration) { dictionaryPages.delete(key); dictionaryPages.set(key, hit); return hit; }
  const generation = cacheGeneration;
  return (async () => {
    const first = page * TERMS_PER_PAGE;
    const length = Math.min(TERMS_PER_PAGE, index.termCount - first) * ENTRY_SIZE;
    const obj = await storage.get(index.key, { range: { offset: HEADER_SIZE + first * ENTRY_SIZE, length } });
    if (!obj) throw new Error(`Search dictionary page not found: ${key}`);
    const buf = await obj.arrayBuffer();
    if (buf.byteLength !== length) throw new Error(`Truncated search dictionary page: ${key}`);
    if (index.namespace !== null && generation === cacheGeneration && index.generation === cacheGeneration) {
      while (dictionaryBytes + length > MAX_DICTIONARY_CACHE_BYTES && dictionaryPages.size) {
        const oldest = dictionaryPages.keys().next().value!;
        dictionaryBytes -= dictionaryPages.get(oldest)!.byteLength;
        dictionaryPages.delete(oldest);
      }
      const previous = dictionaryPages.get(key);
      if (previous) dictionaryBytes -= previous.byteLength;
      dictionaryPages.set(key, buf);
      dictionaryBytes += length;
    }
    return buf;
  })();

}

/** Clear cached search index (useful for tests) */
export function clearSearchCache(baseName?: string): void {
  cacheGeneration++;
  for (const [key, buf] of dictionaryPages) {
    if (!baseName || belongsToSource(key, baseName)) {
      dictionaryBytes -= buf.byteLength;
      dictionaryPages.delete(key);
    }
  }
  if (baseName) {
    for (const key of searchIndexCache.keys()) if (belongsToSource(key, baseName)) searchIndexCache.delete(key);
    for (const key of postingCache.keys()) {
      if (belongsToSource(key, baseName)) postingCache.delete(key);
    }
  } else {
    searchIndexCache.clear();
    postingCache.clear();
  }
}

function readTerm(view: DataView, offset: number): string {
  let end = TERM_LEN;
  const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, TERM_LEN);
  for (let i = 0; i < TERM_LEN; i++) {
    if (bytes[i] === 0) { end = i; break; }
  }
  return new TextDecoder().decode(bytes.subarray(0, end));
}

async function readEntryAt(storage: Storage, index: SearchIndexCache, position: number): Promise<TermEntry> {
  const buf = await readDictionaryPage(storage, index, Math.floor(position / TERMS_PER_PAGE));
  const view = new DataView(buf);
  const entryOff = (position % TERMS_PER_PAGE) * ENTRY_SIZE;
  return {
    term: readTerm(view, entryOff),
    shard: view.getUint8(entryOff + TERM_LEN),
    offset: view.getUint32(entryOff + TERM_LEN + 2, true),
    count: view.getUint32(entryOff + TERM_LEN + 6, true),
  };
}

async function lowerBound(storage: Storage, index: SearchIndexCache, term: string): Promise<number> {
  let lo = 0, hi = index.termCount;
  if (index.fences?.byteLength) {
    const fences = new DataView(index.fences);
    let left = 0, right = index.fences.byteLength / TERM_LEN;
    // Upper bound of first-term fences, then binary search only that page.
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (readTerm(fences, mid * TERM_LEN) <= term) left = mid + 1;
      else right = mid;
    }
    lo = Math.max(0, left - 1) * TERMS_PER_PAGE;
    hi = Math.min(index.termCount, lo + TERMS_PER_PAGE);
  }
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const entry = await readEntryAt(storage, index, mid);
    if (entry.term < term) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function resolveToken(storage: Storage, index: SearchIndexCache, token: string, isLastToken: boolean): Promise<ResolvedToken> {
  const start = await lowerBound(storage, index, token);
  async function* ordered() {
    for (let i = start; i < index.termCount && i < start + MAX_PREFIX_SCAN; i++) {
      const entry = await readEntryAt(storage, index, i);
      yield entry;
      if (!entry.term.startsWith(token)) return;
    }
  }
  return resolveSearchToken(ordered(), token, isLastToken);
}

// Large multi-token drivers are decoded one at a time per isolate. The gate
// shares only scheduling promises, never storage I/O or request-owned buffers.
let largeDriverTail: Promise<void> = Promise.resolve();
async function withLargeDriver<T>(work: () => Promise<T>): Promise<T> {
  const previous = largeDriverTail;
  let release!: () => void;
  largeDriverTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { release(); }
}

// --- V2 posting list fetch + intersection ---

function unionV2(lists: PostingEntryV2[][]): PostingEntryV2[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) return lists[0];

  const indices = new Int32Array(lists.length);
  const result: PostingEntryV2[] = [];

  while (result.length < MAX_POSTINGS) {
    let minId: string | null = null;
    for (let k = 0; k < lists.length; k++) {
      if (indices[k] < lists[k].length) {
        const id = lists[k][indices[k]].id;
        if (minId === null || id < minId) minId = id;
      }
    }
    if (minId === null) break;

    let entry: PostingEntryV2 | null = null;
    for (let k = 0; k < lists.length; k++) {
      if (indices[k] < lists[k].length && lists[k][indices[k]].id === minId) {
        if (!entry) entry = lists[k][indices[k]];
        indices[k]++;
      }
    }

    if (entry && (result.length === 0 || result[result.length - 1].id !== minId)) {
      result.push(entry);
    }
  }

  return result;
}

function intersectV2(lists: PostingEntryV2[][], limit: number): PostingEntryV2[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) return lists[0].slice(0, limit);

  lists.sort((a, b) => a.length - b.length);
  let current = lists[0];

  for (let li = 1; li < lists.length; li++) {
    const other = lists[li];
    const next: PostingEntryV2[] = [];
    let oi = 0;
    for (let ci = 0; ci < current.length && next.length < limit; ci++) {
      while (oi < other.length && other[oi].id < current[ci].id) oi++;
      if (oi < other.length && other[oi].id === current[ci].id) next.push(current[ci]);
    }
    current = next;
    if (current.length === 0) break;
  }

  return current.slice(0, limit);
}

async function fetchPostingListV2(
  storage: Storage,
  source: SourceConfig,
  entry: TermEntry,
  version: 2 | 3,
  maxEntries = MAX_POSTINGS,
): Promise<PostingEntryV2[]> {
  const entrySize = version === 3 ? ENTRY_SIZE_V3 : ENTRY_SIZE_V2;
  // A single-token search only ranks the first CANDIDATE_POOL entries. Keep
  // partial lists separate so a later multi-token search can read its full driver.
  const namespace = sourceCacheKey(source), generation = cacheGeneration;
  const cacheKey = `${namespace}/v2/${entry.shard}/${entry.offset}/${maxEntries}`;
  const hit = namespace === null ? undefined : postingCache.get(cacheKey);
  if (hit?.v2) { hit.ts = Date.now(); return hit.v2; }

  const cappedCount = Math.min(entry.count, maxEntries);
  const shardKey = `${source.baseName}-search-${entry.shard}.dat`;
  const byteLen = cappedCount * entrySize;

  const obj = await storage.get(shardKey, { range: { offset: entry.offset, length: byteLen } });
  if (!obj) return [];

  const buf = await obj.arrayBuffer();
  const raw = new Uint8Array(buf);
  const decoder = new TextDecoder();
  const result: PostingEntryV2[] = [];

  // Format-defined caps. Mismatched lengths indicate corrupt/malicious data;
  // skip the entry instead of letting reads spill into the next one.
  const V3_ID_MAX = 25, V3_NAME_MAX = 80, V3_STATUS_MAX = 20;
  const V2_NAME_MAX = 80, V2_STATUS_MAX = 20;

  for (let i = 0; i < Math.min(cappedCount, Math.floor(buf.byteLength / entrySize)); i++) {
    const base = i * entrySize;
    if (version === 3) {
      const idLen = raw[base];
      const nameLen = raw[base + 26];
      const statusLen = raw[base + 107];
      if (idLen > V3_ID_MAX || nameLen > V3_NAME_MAX || statusLen > V3_STATUS_MAX) continue;
      const id = decoder.decode(raw.subarray(base + 1, base + 1 + idLen));
      const name = decoder.decode(raw.subarray(base + 27, base + 27 + nameLen));
      const status = decoder.decode(raw.subarray(base + 108, base + 108 + statusLen));
      result.push({ id, name, status });
    } else {
      const view = new DataView(buf, base, ENTRY_SIZE_V2);
      const nameLen = raw[base + 8];
      const statusLen = raw[base + 89];
      if (nameLen > V2_NAME_MAX || statusLen > V2_STATUS_MAX) continue;
      const id = view.getBigUint64(0, true).toString();
      const name = decoder.decode(raw.subarray(base + 9, base + 9 + nameLen));
      const status = decoder.decode(raw.subarray(base + 90, base + 90 + statusLen));
      result.push({ id, name, status });
    }
  }

  // Conservative decoded JS memory estimate (UTF-16 strings + object/array overhead).
  const bytes = result.reduce((sum, e) => sum + 160 + 2 * (e.id.length + e.name.length + e.status.length), 0);
  if (namespace !== null && generation === cacheGeneration) cachePosting(cacheKey, { v2: result, ts: Date.now(), bytes });
  return result;
}

// --- V1 posting list fetch + intersection ---

function unionPostingLists(lists: BigUint64Array[]): BigUint64Array {
  if (lists.length === 0) return new BigUint64Array(0);
  if (lists.length === 1) return lists[0];

  const indices = new Int32Array(lists.length);
  const result: bigint[] = [];

  while (result.length < MAX_POSTINGS) {
    let minVal: bigint | null = null;
    for (let k = 0; k < lists.length; k++) {
      if (indices[k] < lists[k].length) {
        const val = lists[k][indices[k]];
        if (minVal === null || val < minVal) minVal = val;
      }
    }
    if (minVal === null) break;
    if (result.length === 0 || result[result.length - 1] !== minVal) result.push(minVal);
    for (let k = 0; k < lists.length; k++) {
      if (indices[k] < lists[k].length && lists[k][indices[k]] === minVal) indices[k]++;
    }
  }

  return new BigUint64Array(result);
}

function intersect(lists: BigUint64Array[], limit: number): bigint[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) {
    const result: bigint[] = [];
    for (let i = 0; i < Math.min(lists[0].length, limit); i++) result.push(lists[0][i]);
    return result;
  }

  lists.sort((a, b) => a.length - b.length);
  let current: bigint[] = [];
  for (let i = 0; i < lists[0].length; i++) current.push(lists[0][i]);

  for (let li = 1; li < lists.length; li++) {
    const other = lists[li];
    const next: bigint[] = [];
    let oi = 0;
    for (let ci = 0; ci < current.length && next.length < limit; ci++) {
      while (oi < other.length && other[oi] < current[ci]) oi++;
      if (oi < other.length && other[oi] === current[ci]) next.push(current[ci]);
    }
    current = next;
    if (current.length === 0) break;
  }

  return current.slice(0, limit);
}

async function fetchPostingListV1(
  storage: Storage,
  source: SourceConfig,
  entry: TermEntry,
): Promise<BigUint64Array> {
  const namespace = sourceCacheKey(source), generation = cacheGeneration;
  const cacheKey = `${namespace}/v1/${entry.shard}/${entry.offset}`;
  const hit = namespace === null ? undefined : postingCache.get(cacheKey);
  if (hit?.v1) { hit.ts = Date.now(); return hit.v1; }

  const cappedCount = Math.min(entry.count, MAX_POSTINGS);
  const shardKey = `${source.baseName}-search-${entry.shard}.dat`;
  const obj = await storage.get(shardKey, { range: { offset: entry.offset, length: cappedCount * 8 } });
  if (!obj) return new BigUint64Array(0);

  const result = new BigUint64Array(await obj.arrayBuffer());
  if (namespace !== null && generation === cacheGeneration) cachePosting(cacheKey, { v1: result, ts: Date.now(), bytes: result.byteLength });
  return result;
}

function cachePosting(key: string, value: CachedPosting): void {
  if (value.bytes > MAX_POSTING_CACHE_BYTES) return;
  let bytes = [...postingCache.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  const entries = [...postingCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
  for (const [oldKey, entry] of entries) {
    if (bytes + value.bytes <= MAX_POSTING_CACHE_BYTES && postingCache.size < MAX_POSTING_CACHE_ENTRIES) break;
    postingCache.delete(oldKey);
    bytes -= entry.bytes;
  }
  postingCache.set(key, value);
}

/** Diagnostics for memory-budget regression tests; does not include in-flight work. */
export function searchCacheUsage(): { dictionaryBytes: number; directoryBytes: number; postingBytes: number; pages: number } {
  return { dictionaryBytes, directoryBytes: [...searchIndexCache.values()].reduce((sum, entry) => sum + (entry.fences?.byteLength ?? 0), 0), postingBytes: [...postingCache.values()].reduce((sum, entry) => sum + entry.bytes, 0), pages: dictionaryPages.size };
}

// --- Scoring ---

function computeIdf(totalDocs: number, df: number): number {
  if (df === 0) return 0;
  return Math.log(totalDocs / df);
}

function scoreRecord(
  record: Record<string, string>,
  queryTokens: string[],
  resolvedTokens: Array<Pick<ResolvedToken, 'isPrefix' | 'totalDf'>>,
  totalDocs: number,
  source: SourceConfig,
): number {
  let score = 0;

  for (const resolved of resolvedTokens) {
    const idf = computeIdf(totalDocs, resolved.totalDf);
    score += resolved.isPrefix ? idf * PREFIX_IDF_WEIGHT : idf;
  }

  const searchField = source.fieldNames[source.searchFieldIndex];
  const razonSocial = record[searchField] || '';
  const recordTokens = tokenize(razonSocial);

  if (queryTokens.length > 1 && recordTokens.length >= queryTokens.length) {
    for (let start = 0; start <= recordTokens.length - queryTokens.length; start++) {
      let match = true;
      for (let q = 0; q < queryTokens.length; q++) {
        const rw = recordTokens[start + q];
        if (q === queryTokens.length - 1) {
          if (!rw.startsWith(queryTokens[q])) { match = false; break; }
        } else {
          if (rw !== queryTokens[q]) { match = false; break; }
        }
      }
      if (match) { score += 10.0; break; }
    }
  }

  if (recordTokens.length > 0) {
    const first = recordTokens[0];
    if (first === queryTokens[0] || first.startsWith(queryTokens[0])) score += 3.0;
  }

  if (razonSocial.length > 0) score += Math.max(0, 2.0 - razonSocial.length / 50);

  return score;
}

/**
 * Verify a candidate record contains every query token except the driver token
 * (which is already guaranteed present via its posting list). Non-last tokens
 * must match exactly; the last token matches by prefix (autocomplete semantics),
 * mirroring scoreRecord's adjacency rules.
 *
 * Used by the driver-based multi-token path: instead of intersecting every
 * token's (possibly truncated) posting list, we scan only the rarest term's
 * complete list and confirm the rest against the inline name. This avoids the
 * MAX_POSTINGS truncation dropping high-ID matches for ultra-common terms.
 */
function recordMatchesTokens(name: string, queryTokens: string[], driverIdx: number): boolean {
  const recordTokens = tokenize(name);
  const recordSet = new Set(recordTokens);
  const lastIdx = queryTokens.length - 1;
  for (let q = 0; q < queryTokens.length; q++) {
    if (q === driverIdx) continue;
    const qt = queryTokens[q];
    if (q === lastIdx) {
      let ok = false;
      for (const rt of recordTokens) { if (rt.startsWith(qt)) { ok = true; break; } }
      if (!ok) return false;
    } else if (!recordSet.has(qt)) {
      return false;
    }
  }
  return true;
}

export type SearchError = { error: string; message: string; status: number };
export type SearchResult = Record<string, string>[];

/** Sorted cursors retain at most one bounded decoded fence per member. Every
 * sibling settles and closes on success, failure and an early result limit. */
async function* combinePagedPostings(inputs: AsyncGenerator<PostingEntryV2>[], mode: 'union' | 'intersection', limit: number): AsyncGenerator<PostingEntryV2> {
  let failure: unknown;
  const heads: IteratorResult<PostingEntryV2>[] = [];
  async function advance(indices: number[]) {
    const results = await Promise.allSettled(indices.map(index => inputs[index].next()));
    const errors: unknown[] = [];
    results.forEach((result, position) => {
      if (result.status === 'rejected') errors.push(result.reason);
      else heads[indices[position]] = result.value;
    });
    if (errors.length) throw new AggregateError(errors, 'Paged search posting reads failed');
  }
  try {
    if (!inputs.length) return;
    await advance(inputs.map((_, index) => index));
    let emitted = 0;
    while (emitted < limit) {
      if (mode === 'union') {
        let selected = -1;
        for (let index = 0; index < heads.length; index++) {
          const head = heads[index];
          if (!head.done && (selected < 0 || head.value.id < heads[selected].value!.id)) selected = index;
        }
        if (selected < 0) return;
        const value = heads[selected].value!;
        emitted++; yield value;
        if (emitted === limit) return;
        await advance(heads.flatMap((head, index) => !head.done && head.value.id === value.id ? [index] : []));
      } else {
        if (heads.some(head => head.done)) return;
        const largest = heads.reduce((id, head) => head.value!.id > id ? head.value!.id : id, '');
        for (let index = 0; index < heads.length; index++) {
          while (!heads[index].done && heads[index].value!.id < largest) await advance([index]);
        }
        if (heads.some(head => head.done)) return;
        if (heads.some(head => head.value!.id !== largest)) continue;
        emitted++; yield heads[0].value!;
        if (emitted === limit) return;
        await advance(inputs.map((_, index) => index));
      }
    }
  } catch (error) { failure = error; throw error; }
  finally {
    const results = await Promise.allSettled(inputs.map(input => input.return(undefined)));
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...errors], 'Paged search cursor cleanup failed');
  }
}

async function searchPaged(storage: Storage, source: SourceConfig, tokens: string[]): Promise<SearchResult> {
  source = { ...source, fieldNames: [...source.fieldNames], primaryId: { ...source.primaryId, regex: new RegExp(source.primaryId.regex) } };
  const reader = await openPagedSearchReader(storage, source.pagedSearch!);
  if (reader.idLength !== source.primaryId.length) throw new Error('Paged search identifier codec differs from its source');
  const resolved: ResolvedToken<SearchTermWeight>[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = await reader.resolve(tokens[index], index === tokens.length - 1);
    if (!token.entries.length) return [];
    resolved.push(token);
  }
  const union = (index: number, limit: number) => combinePagedPostings(
    resolved[index].entries.map(entry => reader.postings(entry.term, limit)), 'union', limit);
  const searchField = source.fieldNames[source.searchFieldIndex], statusField = source.fieldNames[source.statusFieldIndex ?? 1];
  const score = (record: Record<string, string>) => scoreRecord(record, tokens, resolved, reader.totalDocs, source);
  if (!reader.inline) {
    const matches = tokens.length === 1 ? union(0, CANDIDATE_POOL)
      : combinePagedPostings(tokens.map((_, index) => union(index, MAX_POSTINGS)), 'intersection', CANDIDATE_POOL);
    const ids: string[] = [];
    for await (const posting of matches) ids.push(posting.id);
    const records = await Promise.all(ids.map(id => lookupId(storage, source, id)));
    if (records.some(record => !record)) throw new Error('Paged search posting has no canonical record');
    return records.map((record, order) => ({ record: record!, order, score: score(record!) }))
      .sort((a, b) => b.score - a.score || a.order - b.order).slice(0, MAX_RESULTS).map(entry => entry.record);
  }
  let driver = 0;
  for (let index = 1; index < resolved.length; index++) if (resolved[index].totalDf < resolved[driver].totalDf) driver = index;
  const work = async () => {
    const best: Array<{ record: Record<string, string>; score: number; order: number }> = [];
    let order = 0;
    for await (const posting of union(driver, tokens.length === 1 ? CANDIDATE_POOL : MAX_POSTINGS)) {
      source.primaryId.regex.lastIndex = 0;
      if (!source.primaryId.regex.test(posting.id)) throw new Error('Paged search document violates its source identifier');
      if (tokens.length > 1 && !recordMatchesTokens(posting.name, tokens, driver)) continue;
      const record: Record<string, string> = { [source.primaryId.name]: posting.id, [searchField]: posting.name };
      if (statusField && posting.status) record[statusField] = posting.status;
      best.push({ record, score: score(record), order: order++ });
      best.sort((a, b) => b.score - a.score || a.order - b.order);
      if (best.length > MAX_RESULTS) best.pop();
    }
    return best.map(entry => entry.record);
  };
  return resolved[driver].totalDf > 10_000 ? withLargeDriver(work) : work();
}

export async function searchByName(
  storage: Storage,
  source: SourceConfig,
  query: string,
): Promise<SearchResult | SearchError> {
  if (!query || query.length < 3) {
    return { error: 'invalid_query', message: 'Search query must be at least 3 characters', status: 400 };
  }

  if (isAllStopWords(query)) {
    return { error: 'query_too_broad', message: 'Query contains only common words', status: 400 };
  }

  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return { error: 'invalid_query', message: 'No searchable terms in query', status: 400 };
  }

  if (storage.resolveSource) source = await storage.resolveSource(source);
  if (source.pagedSearch) return searchPaged(storage, source, tokens);
  const index = await loadSearchIndex(storage, source);
  const { totalDocs, version } = index;

  const resolvedTokens: ResolvedToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const resolved = await resolveToken(storage, index, tokens[i], i === tokens.length - 1);
    if (resolved.entries.length === 0) return [];
    resolvedTokens.push(resolved);
  }

  const allEntries: { tokenIdx: number; entry: TermEntry }[] = [];
  for (let i = 0; i < resolvedTokens.length; i++) {
    for (const entry of resolvedTokens[i].entries) allEntries.push({ tokenIdx: i, entry });
  }

  if (version >= 2) {
    const v = version as 2 | 3;
    const searchField = source.fieldNames[source.searchFieldIndex];
    const statusFieldIdx = source.statusFieldIndex ?? 1;
    const statusField = source.fieldNames[statusFieldIdx] ?? null;

    const toRecords = (entries: PostingEntryV2[]) => entries.map(e => {
      // V3 stores IDs as strings as-is; V2 (legacy) stores uint64 decimals that may need zero-padding
      const idStr = v === 3 ? e.id : e.id.padStart(source.primaryId.length, '0');
      const r: Record<string, string> = { [source.primaryId.name]: idStr, [searchField]: e.name };
      if (statusField && e.status) r[statusField] = e.status;
      return r;
    });

    const scoreAndRank = (entries: PostingEntryV2[]) => entries
      .map(e => ({ entry: e, score: scoreRecord({ [searchField]: e.name }, tokens, resolvedTokens, totalDocs, source) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_RESULTS)
      .map(s => s.entry);

    // Multi-token: drive the intersection from the rarest term and verify the
    // remaining tokens against each candidate's inline name. Common terms (e.g.
    // "peru") would otherwise be truncated to MAX_POSTINGS lowest-ID entries,
    // dropping high-ID matches and breaking the merge-intersect.
    if (resolvedTokens.length > 1) {
      let driverIdx = 0;
      for (let i = 1; i < resolvedTokens.length; i++) {
        if (resolvedTokens[i].totalDf < resolvedTokens[driverIdx].totalDf) driverIdx = i;
      }
      const work = async () => {
      // Prefix drivers may expand to 20 large lists. Merge one at a time so
      // peak decoded postings are bounded by two lists, rather than twenty.
      let driverPosting: PostingEntryV2[] = [];
      for (const entry of resolvedTokens[driverIdx].entries) {
        const list = await fetchPostingListV2(storage, source, entry, v);
        driverPosting = driverPosting.length ? unionV2([driverPosting, list]) : list;
      }

      const matches: PostingEntryV2[] = [];
      for (const cand of driverPosting) {
        if (recordMatchesTokens(cand.name, tokens, driverIdx)) matches.push(cand);
      }
      if (matches.length === 0) return [];
      return toRecords(scoreAndRank(matches));
      };
      return resolvedTokens[driverIdx].totalDf > 10_000 ? withLargeDriver(work) : work();
    }

    // Single token: only the first CANDIDATE_POOL entries can reach the scorer.
    // This also holds for prefix unions: the first N of a sorted union can only
    // come from the first N of each sorted member list.
    const allPostings = await Promise.all(
      allEntries.map(({ entry }) => fetchPostingListV2(storage, source, entry, v, CANDIDATE_POOL)),
    );
    const single = allPostings.length === 1 ? allPostings[0] : unionV2(allPostings);
    const candidates = single.slice(0, CANDIDATE_POOL);
    if (candidates.length === 0) return [];
    return toRecords(scoreAndRank(candidates));
  }

  // --- V1 path: secondary lookups required ---
  const allPostings = await Promise.all(
    allEntries.map(({ entry }) => fetchPostingListV1(storage, source, entry)),
  );

  const tokenPostings: BigUint64Array[] = [];
  for (let i = 0; i < resolvedTokens.length; i++) {
    const lists = allEntries
      .map((e, idx) => e.tokenIdx === i ? allPostings[idx] : null)
      .filter((l): l is BigUint64Array => l !== null);
    tokenPostings.push(lists.length === 1 ? lists[0] : unionPostingLists(lists));
  }

  const matchedIds = intersect(tokenPostings, CANDIDATE_POOL);
  if (matchedIds.length === 0) return [];

  const idStrings = matchedIds.map(r => r.toString().padStart(source.primaryId.length, '0'));

  const BATCH_SIZE = 50;
  const records: (Record<string, string> | null)[] = [];
  for (let i = 0; i < idStrings.length; i += BATCH_SIZE) {
    const batch = idStrings.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(batch.map(id => lookupId(storage, source, id)));
    records.push(...batchResults);
  }

  const scored: { record: Record<string, string>; score: number }[] = [];
  for (const record of records) {
    if (!record) continue;
    scored.push({ record, score: scoreRecord(record, tokens, resolvedTokens, totalDocs, source) });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, MAX_RESULTS).map(s => s.record);
}

// --- Resolve-only: returns byte range instructions for client-side CDN fetch ---

export interface ResolveInstruction {
  term: string;
  shard: number;
  offset: number;
  length: number;
  count: number;
}

export interface ResolveResponse {
  source: string;
  version: 1 | 2 | 3;
  entrySize: number;
  totalDocs: number;
  tokens: {
    token: string;
    isPrefix: boolean;
    instructions: ResolveInstruction[];
  }[];
}

export async function resolveQuery(
  storage: Storage,
  source: SourceConfig,
  query: string,
): Promise<ResolveResponse | SearchError> {
  if (!query || query.length < 3) {
    return { error: 'invalid_query', message: 'Search query must be at least 3 characters', status: 400 };
  }
  if (isAllStopWords(query)) {
    return { error: 'query_too_broad', message: 'Query contains only common words', status: 400 };
  }
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return { error: 'invalid_query', message: 'No searchable terms in query', status: 400 };
  }

  if (storage.resolveSource) source = await storage.resolveSource(source);
  if (source.pagedSearch) return { error: 'search_mode_unavailable', message: 'This search mode is unavailable. Use ranked search.', status: 503 };
  const index = await loadSearchIndex(storage, source);
  const { totalDocs, version } = index;
  const entrySize = version === 3 ? ENTRY_SIZE_V3 : version === 2 ? ENTRY_SIZE_V2 : 8;

  const result: ResolveResponse = {
    source: source.baseName,
    version,
    entrySize,
    totalDocs,
    tokens: [],
  };

  for (let i = 0; i < tokens.length; i++) {
    const r = await resolveToken(storage, index, tokens[i], i === tokens.length - 1);
    result.tokens.push({
      token: tokens[i],
      isPrefix: r.isPrefix,
      instructions: r.entries.map(e => ({
        term: e.term,
        shard: e.shard,
        offset: e.offset,
        length: Math.min(e.count, MAX_POSTINGS) * entrySize,
        count: e.count,
      })),
    });
  }

  return result;
}

// --- Posting data: returns compact posting lists (uint64 IDs) for client-side search ---

export interface PostingTermData {
  term: string;
  df: number;
  /** Base64-encoded uint64 IDs (8 bytes each) */
  data: string;
  entryCount: number;
}

export interface PostingDataResponse {
  totalDocs: number;
  version: 1 | 2 | 3;
  entrySize: number;
  terms: PostingTermData[];
}

export async function getPostingData(
  storage: Storage,
  source: SourceConfig,
  query: string,
  maxEntries: number = 10_000,
): Promise<PostingDataResponse | SearchError> {
  if (!query || query.length < 3) {
    return { error: 'invalid_query', message: 'Search query must be at least 3 characters', status: 400 };
  }
  if (isAllStopWords(query)) {
    return { error: 'query_too_broad', message: 'Query contains only common words', status: 400 };
  }
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return { error: 'invalid_query', message: 'No searchable terms in query', status: 400 };
  }

  if (storage.resolveSource) source = await storage.resolveSource(source);
  if (source.pagedSearch) return { error: 'search_mode_unavailable', message: 'This search mode is unavailable. Use ranked search.', status: 503 };
  const index = await loadSearchIndex(storage, source);
  const { totalDocs, version } = index;
  const entrySize = version === 3 ? ENTRY_SIZE_V3 : version === 2 ? ENTRY_SIZE_V2 : 8;

  const resolved: { token: string; entries: TermEntry[]; totalDf: number; isPrefix: boolean }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const r = await resolveToken(storage, index, tokens[i], i === tokens.length - 1);
    resolved.push({ token: tokens[i], ...r });
  }

  // Reject single broad term — client should add more words
  const BROAD_THRESHOLD = totalDocs * 0.01;
  const narrowTerms = resolved.filter(r => r.totalDf < BROAD_THRESHOLD);
  if (narrowTerms.length === 0 && tokens.length === 1) {
    return { error: 'query_too_broad', message: 'Too many results. Add more words to narrow your search.', status: 400 };
  }

  const terms: PostingTermData[] = [];

  for (const r of resolved) {
    if (r.entries.length === 0) continue;

    const allIds: bigint[] = [];
    const decoder = new TextDecoder();

    for (const entry of r.entries) {
      const cappedCount = Math.min(entry.count, maxEntries);
      const shardKey = `${source.baseName}-search-${entry.shard}.dat`;
      const byteLen = cappedCount * entrySize;

      const obj = await storage.get(shardKey, { range: { offset: entry.offset, length: byteLen } });
      if (!obj) continue;

      const raw = new Uint8Array(await obj.arrayBuffer());
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

      for (let j = 0; j < cappedCount; j++) {
        if (version === 3) {
          const base = j * ENTRY_SIZE_V3;
          const idLen = raw[base];
          if (idLen > 25) continue; // V3 ID field reserves 25 bytes
          const idStr = decoder.decode(raw.subarray(base + 1, base + 1 + idLen));
          try { allIds.push(BigInt(idStr)); } catch { /* non-numeric, skip for compact format */ }
        } else {
          allIds.push(view.getBigUint64(j * entrySize, true));
        }
      }

      if (allIds.length >= maxEntries) break;
    }

    // Sort + dedupe
    allIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const dedupedIds: bigint[] = [];
    for (const id of allIds) {
      if (dedupedIds.length === 0 || dedupedIds[dedupedIds.length - 1] !== id) dedupedIds.push(id);
    }

    // Encode as compact uint64 array
    const idBuf = new Uint8Array(dedupedIds.length * 8);
    const idView = new DataView(idBuf.buffer);
    for (let j = 0; j < dedupedIds.length; j++) {
      idView.setBigUint64(j * 8, dedupedIds[j], true);
    }

    // Base64 encode (chunked)
    let binary = '';
    const CHUNK = 32768;
    for (let j = 0; j < idBuf.length; j += CHUNK) {
      binary += String.fromCharCode(...idBuf.subarray(j, j + CHUNK));
    }

    terms.push({
      term: r.token,
      df: r.totalDf,
      data: btoa(binary),
      entryCount: dedupedIds.length,
    });
  }

  // Always return version 1 (compact IDs) for the posting endpoint
  return { totalDocs, version: 1, entrySize: 8, terms };
}
