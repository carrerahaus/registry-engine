/** Immutable ordered pages. No Node APIs and no request-owned global promises.
 * References carry subtree counts; readers fetch only a bounded path/page.
 */
import type { Storage } from './storage.js';

export const TREE_PAGE_BYTES = 64 * 1024;
export const TREE_PAGE_ENTRIES = 256;
export const TREE_MAX_LEVEL = 32;
export interface ContentRef { hash: string; bytes: number }
export interface TreeRef extends ContentRef { first: string; last: string; weight: number; items: number; level: number }
export interface TreeEntry<T = unknown> { key: string; weight: number; value: T }
export type TreePage = { version: 1; type: 'leaf'; entries: TreeEntry[] }
  | { version: 1; type: 'branch'; children: TreeRef[] };
const encoder = new TextEncoder(), decoder = new TextDecoder('utf8', { fatal: true });

export function compareKeys(a: string, b: string): number {
  const x = encoder.encode(a), y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}
export function safeCount(value: unknown, zero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (zero ? 0 : 1)) throw new Error('Invalid paged count');
  return value;
}
export function addCounts(a: number, b: number): number { return safeCount(a + b, true); }
export function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || encoder.encode(key).length > 256) throw new Error('Invalid paged key');
}
export function assertContentRef(value: unknown, maximum = TREE_PAGE_BYTES): asserts value is ContentRef {
  const v = value as Partial<ContentRef> | null;
  if (!v || typeof v.hash !== 'string' || !/^[a-f0-9]{64}$/.test(v.hash)
    || !Number.isSafeInteger(v.bytes) || v.bytes! < 1 || v.bytes! > maximum) throw new Error('Invalid immutable reference');
}
export function assertTreeRef(value: unknown): asserts value is TreeRef {
  assertContentRef(value);
  const v = value as TreeRef; assertKey(v.first); assertKey(v.last);
  safeCount(v.weight); safeCount(v.items);
  if (!Number.isInteger(v.level) || v.level < 0 || v.level > TREE_MAX_LEVEL
    || v.weight < v.items || compareKeys(v.first, v.last) > 0) throw new Error('Invalid paged subtree');
}
export function pageSummary(page: TreePage): Omit<TreeRef, 'hash' | 'bytes'> {
  const values = page.type === 'leaf' ? page.entries : page.children;
  if (!values.length || values.length > TREE_PAGE_ENTRIES) throw new Error('Invalid page extent');
  let weight = 0, items = 0, previous: string | undefined, level = 0;
  for (const value of values) {
    let first: string, last: string;
    if (page.type === 'leaf') {
      const entry = value as TreeEntry; assertKey(entry.key); safeCount(entry.weight);
      first = last = entry.key; weight = addCounts(weight, entry.weight); items = addCounts(items, 1);
    } else {
      const child = value as TreeRef; assertTreeRef(child);
      first = child.first; last = child.last; weight = addCounts(weight, child.weight); items = addCounts(items, child.items);
      if (level && level !== child.level + 1) throw new Error('Inconsistent page depth');
      level = child.level + 1;
    }
    if (previous !== undefined && compareKeys(previous, first) >= 0) throw new Error('Unordered or duplicate page keys');
    previous = last;
  }
  const first = page.type === 'leaf' ? page.entries[0].key : page.children[0].first;
  const last = page.type === 'leaf' ? page.entries.at(-1)!.key : page.children.at(-1)!.last;
  if (level > TREE_MAX_LEVEL) throw new Error('Paged tree depth exceeded');
  return { first, last, weight, items, level };
}
export function encodeTreePage(page: TreePage, maximum = TREE_PAGE_BYTES): Uint8Array {
  pageSummary(page);
  const bytes = encoder.encode(JSON.stringify(page));
  if (bytes.length > maximum || bytes.length > TREE_PAGE_BYTES) throw new Error('Paged metadata exceeds byte limit');
  return bytes;
}
function parsePage(bytes: Uint8Array, ref: TreeRef): TreePage {
  const page = JSON.parse(decoder.decode(bytes)) as TreePage;
  if (!page || page.version !== 1 || !['leaf', 'branch'].includes(page.type)
    || !Array.isArray(page.type === 'leaf' ? page.entries : page.children)) throw new Error('Invalid page format');
  const summary = pageSummary(page);
  for (const key of ['first', 'last', 'weight', 'items', 'level'] as const) {
    if (summary[key] !== ref[key]) throw new Error('Paged subtree summary mismatch');
  }
  return page;
}

/** Read-only cache belongs to this reader/request and contains completed pages.
 * Raw bytes are hash-checked before any parsed page can enter it.
 */
export class PagedTreeReader {
  private cache = new Map<string, { page: TreePage; bytes: number }>();
  private cachedBytes = 0;
  constructor(private storage: Storage, private cacheLimit = 1024 * 1024) {
    if (!Number.isSafeInteger(cacheLimit) || cacheLimit < 0 || cacheLimit > 8 * 1024 ** 2) throw new Error('Invalid paged cache budget');
  }
  async page(ref: TreeRef): Promise<TreePage> {
    assertTreeRef(ref);
    const hit = this.cache.get(ref.hash);
    if (hit) {
      if (hit.bytes !== ref.bytes) throw new Error('Paged index extent mismatch');
      // A different parent must not reinterpret cached bytes with false counts.
      const summary = pageSummary(hit.page);
      for (const key of ['first', 'last', 'weight', 'items', 'level'] as const) if (summary[key] !== ref[key]) throw new Error('Paged subtree summary mismatch');
      this.cache.delete(ref.hash); this.cache.set(ref.hash, hit); return hit.page;
    }
    const object = await this.storage.get(`shards/${ref.hash}`, { range: { offset: 0, length: ref.bytes } });
    if (!object) throw new Error('Paged index object unavailable');
    const bytes = await object.arrayBuffer();
    if (bytes.byteLength !== ref.bytes) throw new Error('Truncated paged index');
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== ref.hash) throw new Error('Paged index checksum mismatch');
    const page = parsePage(new Uint8Array(bytes), ref);
    if (ref.bytes <= this.cacheLimit) {
      while (this.cache.size && this.cachedBytes + ref.bytes > this.cacheLimit) {
        const oldest = this.cache.keys().next().value!;
        this.cachedBytes -= this.cache.get(oldest)!.bytes; this.cache.delete(oldest);
      }
      this.cache.set(ref.hash, { page, bytes: ref.bytes }); this.cachedBytes += ref.bytes;
    }
    return page;
  }
  async find(ref: TreeRef | null, key: string): Promise<TreeEntry | null> {
    assertKey(key);
    while (ref) {
      assertTreeRef(ref);
      if (compareKeys(key, ref.first) < 0 || compareKeys(key, ref.last) > 0) return null;
      const page = await this.page(ref);
      if (page.type === 'leaf') return page.entries.find(entry => entry.key === key) ?? null;
      ref = page.children.find(child => compareKeys(key, child.last) <= 0) ?? null;
    }
    return null;
  }
  /** Seek a bounded ordered key range, skipping whole unrelated subtrees.
   * Counts here are entries, not their row weights. Snapshot admission before
   * I/O so an asynchronous caller cannot change the requested range/root.
   */
  async *range(ref: TreeRef | null, bounds:{gte:string;lt?:string;limit:number}):AsyncGenerator<TreeEntry>{
    assertKey(bounds.gte);if(bounds.lt!==undefined)assertKey(bounds.lt);
    safeCount(bounds.limit,true);
    if(bounds.limit>TREE_PAGE_ENTRIES||bounds.lt!==undefined&&compareKeys(bounds.gte,bounds.lt)>=0)throw new Error('Invalid paged key range');
    if(ref)assertTreeRef(ref);
    const lower=bounds.gte,upper=bounds.lt;
    let remaining=bounds.limit;
    const root=ref?{hash:ref.hash,bytes:ref.bytes,first:ref.first,last:ref.last,weight:ref.weight,items:ref.items,level:ref.level}:null;
    const visit=async function*(reader:PagedTreeReader,current:TreeRef|null):AsyncGenerator<TreeEntry>{
      if(!current||!remaining||compareKeys(current.last,lower)<0||upper!==undefined&&compareKeys(current.first,upper)>=0)return;
      const page=await reader.page(current);
      if(page.type==='branch'){
        for(const child of page.children){yield*visit(reader,child);if(!remaining)return;}
      }else for(const entry of page.entries){
        if(compareKeys(entry.key,lower)<0)continue;
        if(upper!==undefined&&compareKeys(entry.key,upper)>=0)return;
        remaining--;yield structuredClone(entry);if(!remaining)return;
      }
    };
    yield*visit(this,root);
  }
  /** Depth-first immutable inventory, retaining at most one bounded page per
   * level. Consumers can stream references to an external sort/certifier. */
  async *walk(ref: TreeRef | null): AsyncGenerator<{ ref: TreeRef; page: TreePage }> {
    if (!ref) return;
    const page = await this.page(ref);
    yield { ref, page };
    if (page.type === 'branch') for (const child of page.children) yield* this.walk(child);
  }
  async *slice(ref: TreeRef | null, offset: number, limit: number): AsyncGenerator<{ entry: TreeEntry; skip: number; take: number }> {
    safeCount(offset, true); safeCount(limit, true);
    if (ref) assertTreeRef(ref);
    if (!ref || !limit || offset >= ref.weight) return;
    const page = await this.page(ref);
    if (page.type === 'leaf') {
      for (const entry of page.entries) {
        if (offset >= entry.weight) { offset -= entry.weight; continue; }
        const take = Math.min(limit, entry.weight - offset);
        yield { entry, skip: offset, take }; offset = 0; limit -= take;
        if (!limit) return;
      }
    } else {
      for (const child of page.children) {
        if (offset >= child.weight) { offset -= child.weight; continue; }
        const take = Math.min(limit, child.weight - offset);
        yield* this.slice(child, offset, take); offset = 0; limit -= take;
        if (!limit) return;
      }
    }
  }
}
