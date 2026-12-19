/** Small reference codebooks. Immutable completed tables may be cached across
 * requests only when the adapter binds a complete generation and backend.
 * In-flight I/O and unversioned mutable tables remain request-owned.
 */
import type { Storage } from './storage.js';
import { MAX_REFERENCE_BYTES, MAX_REFERENCE_ROWS, assertReferenceFields } from './reference-format.js';
export { MAX_REFERENCE_BYTES } from './reference-format.js';

const SAFE_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_CACHE_BYTES = 16 * 1024 ** 2, MAX_CACHE_ENTRIES = 128;
export interface ReferenceTable {
  readonly fields: string[];
  readonly size: number;
  get(code: string): Record<string, string> | null;
}
interface ReferencePayload { fields: string[]; rows: Record<string, string[]> }
class MapReferenceTable implements ReferenceTable {
  private readonly fieldNames: readonly string[];
  constructor(private readonly rows: ReferencePayload['rows'], fields: string[], readonly size: number) {
    this.fieldNames = Object.freeze([...fields]);
  }
  get fields() { return [...this.fieldNames]; }
  get(code: string): Record<string, string> | null {
    if (!Object.hasOwn(this.rows, code)) return null;
    return Object.fromEntries(this.fieldNames.map((field, i) => [field, this.rows[code][i]]));
  }
}
interface CachedReference { source: string; table: ReferenceTable; bytes: number }
const referenceCache = new Map<string, CachedReference>();
let cachedBytes = 0, cacheEpoch = 0;

export function referenceKey(name: string): string { return `reference/${name}.json`; }
export function referenceCacheUsage() { return { entries: referenceCache.size, bytes: cachedBytes, maxBytes: MAX_CACHE_BYTES }; }

export async function loadReference(storage: Storage, name: string): Promise<ReferenceTable> {
  if (!SAFE_NAME_RE.test(name)) throw new Error(`Invalid reference name: ${name}`);
  const epoch = cacheEpoch;
  const generation = await storage.getSourceCacheGeneration?.(name) ?? null;
  if (generation !== null && !/^[a-f0-9]{64}$/.test(generation)) throw new Error('Invalid reference cache generation');
  const key = generation === null ? null : `${name}@${generation}`;
  const cached = key === null ? undefined : referenceCache.get(key);
  if (cached && key) { referenceCache.delete(key); referenceCache.set(key, cached); return cached.table; }
  const object = await storage.get(referenceKey(name));
  if (!object) throw new Error(`Reference table not found: ${referenceKey(name)}`);
  const extent = object.byteLength;
  if (extent !== undefined && (!Number.isSafeInteger(extent) || extent < 1 || extent > MAX_REFERENCE_BYTES)) throw new Error('Reference table exceeds its byte budget');
  const bytes = await object.arrayBuffer();
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_REFERENCE_BYTES || extent !== undefined && extent !== bytes.byteLength) throw new Error('Reference table extent differs or exceeds its byte budget');
  const payload = JSON.parse(new TextDecoder('utf8', { fatal: true, ignoreBOM: false }).decode(bytes)) as ReferencePayload;
  if (!payload || !payload.rows || typeof payload.rows !== 'object' || Array.isArray(payload.rows)) throw new Error('Invalid reference table shape');
  assertReferenceFields(payload.fields);
  let count = 0;
  for (const code in payload.rows) {
    if (!Object.hasOwn(payload.rows, code)) continue;
    if (++count > MAX_REFERENCE_ROWS) throw new Error('Reference table exceeds its row budget');
    const row = payload.rows[code];
    if (!Array.isArray(row) || row.length !== payload.fields.length || row.some(value => typeof value !== 'string')) throw new Error('Invalid reference row shape');
  }
  const table = new MapReferenceTable(payload.rows, payload.fields, count);
  // Conservatively charge completed bytes, decoded strings and row/array slots.
  const charge = bytes.byteLength * 4 + count * (64 + payload.fields.length * 8) + 256;
  if (key !== null && epoch === cacheEpoch && charge <= MAX_CACHE_BYTES) {
    const previous = referenceCache.get(key);
    if (previous) { cachedBytes -= previous.bytes; referenceCache.delete(key); }
    while (referenceCache.size && (referenceCache.size >= MAX_CACHE_ENTRIES || cachedBytes + charge > MAX_CACHE_BYTES)) {
      const oldest = referenceCache.keys().next().value!;
      cachedBytes -= referenceCache.get(oldest)!.bytes; referenceCache.delete(oldest);
    }
    referenceCache.set(key, { source: name, table, bytes: charge }); cachedBytes += charge;
  }
  return table;
}

/** Invalidate completed tables and prevent an older in-flight read refilling them. */
export function clearReferenceCache(name?: string): void {
  cacheEpoch++;
  for (const [key, entry] of referenceCache) if (name === undefined || entry.source === name) {
    referenceCache.delete(key); cachedBytes -= entry.bytes;
  }
}
