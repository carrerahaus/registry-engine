import { createHash } from 'node:crypto';
import { addCounts, assertContentRef, assertKey, assertTreeRef, compareKeys, encodeTreePage, pageSummary,
  TREE_PAGE_BYTES, TREE_PAGE_ENTRIES, type ContentRef, type TreeEntry, type TreePage, type TreeRef } from '../paged-tree.js';

/** The sink must durably store and verify these exact bytes before resolving.
 * It may not retain a mutable input view after completion. Service owns backend,
 * namespace, retries, independent certification and garbage collection.
 */
export type ImmutableSink = (ref: ContentRef, bytes: Uint8Array, kind: 'index' | 'binary-data' | 'binary-root') => Promise<void>;
export async function putImmutable(sink: ImmutableSink, bytes: Uint8Array,
  kind: Parameters<ImmutableSink>[2]): Promise<ContentRef> {
  const ref = { hash: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength };
  assertContentRef(ref, kind === 'binary-data' ? 256 * 1024 ** 2 : TREE_PAGE_BYTES);
  await sink(ref, bytes, kind); return ref;
}

/** Streaming ordered tree: each level holds at most one metadata page. */
export class PagedTreeBuilder {
  private entries: TreeEntry[] = [];
  private levels: TreeRef[][] = [];
  private readonly leafOverhead = Buffer.byteLength(JSON.stringify({version:1,type:'leaf',entries:[]}));
  private readonly branchOverhead = Buffer.byteLength(JSON.stringify({version:1,type:'branch',children:[]}));
  private entryBytes = this.leafOverhead;
  private levelBytes: number[] = [];
  private previous?: string;
  private ended = false;
  private weight = 0;
  constructor(private sink: ImmutableSink, private options: { pageBytes?: number; pageEntries?: number } = {}) {
    const { pageBytes = TREE_PAGE_BYTES, pageEntries = TREE_PAGE_ENTRIES } = options;
    if (!Number.isSafeInteger(pageBytes) || pageBytes < 1024 || pageBytes > TREE_PAGE_BYTES
      || !Number.isSafeInteger(pageEntries) || pageEntries < 2 || pageEntries > TREE_PAGE_ENTRIES) throw new Error('Invalid page build budget');
    this.options = {pageBytes,pageEntries};
  }
  private async write(page: TreePage): Promise<TreeRef> {
    const bytes = encodeTreePage(page, this.options.pageBytes), ref = await putImmutable(this.sink, bytes, 'index');
    return { ...ref, ...pageSummary(page) };
  }
  private async push(ref: TreeRef): Promise<void> {
    const level = ref.level, pending = this.levels[level] ??= [];
    // A sole reference may already be the final root. Account its bytes
    // without constructing an unnecessary parent (which could exceed the
    // byte/depth budget even though that complete root is valid).
    assertTreeRef(ref);
    const bytes = Buffer.byteLength(JSON.stringify(ref));
    const nextBytes = (this.levelBytes[level] ?? this.branchOverhead) + bytes + (pending.length ? 1 : 0);
    if (pending.length && (pending.length >= (this.options.pageEntries ?? TREE_PAGE_ENTRIES)
      || nextBytes > (this.options.pageBytes ?? TREE_PAGE_BYTES))) {
      this.levelBytes[level] = this.branchOverhead;
      const parent = await this.write({ version: 1, type: 'branch', children: pending.splice(0) });
      await this.push(parent);
    }
    this.levelBytes[level] = (this.levelBytes[level] ?? this.branchOverhead) + bytes + (pending.length ? 1 : 0);
    pending.push(ref);
  }
  private async flush(): Promise<void> {
    if (!this.entries.length) return;
    const entries = this.entries.splice(0); this.entryBytes = this.leafOverhead;
    await this.push(await this.write({ version: 1, type: 'leaf', entries }));
  }
  async append(key: string, value: unknown, weight = 1): Promise<void> {
    if (this.ended) throw new Error('Paged tree already closed');
    assertKey(key);
    if (this.previous !== undefined && compareKeys(this.previous, key) >= 0) throw new Error('Paged input must be strictly ordered');
    const entry = { key, value, weight };
    // Validate a single value before flushing/changing a previously valid page.
    const encoded = encodeTreePage({ version: 1, type: 'leaf', entries: [entry] }, this.options.pageBytes);
    // Own the serialized value once. Incremental byte accounting must not
    // depend on a caller mutating an object retained in a pending page.
    const owned = (JSON.parse(new TextDecoder().decode(encoded)) as {entries:TreeEntry[]}).entries[0];
    const bytes = encoded.length - this.leafOverhead;
    const totalWeight = addCounts(this.weight, weight);
    if (this.entries.length && (this.entries.length >= (this.options.pageEntries ?? TREE_PAGE_ENTRIES)
      || this.entryBytes + bytes + 1 > (this.options.pageBytes ?? TREE_PAGE_BYTES))) await this.flush();
    this.entryBytes += bytes + (this.entries.length ? 1 : 0);
    this.entries.push(owned); this.previous = key; this.weight = totalWeight;
  }
  async finish(): Promise<TreeRef | null> {
    if (this.ended) throw new Error('Paged tree already closed'); this.ended = true;
    await this.flush();
    if (!this.weight) return null;
    // Promote incomplete lower pages in order. A single remaining reference is
    // already a complete root and needs no chain of redundant one-child pages.
    for (let level = 0; level < this.levels.length; level++) {
      const pending = this.levels[level] ?? [];
      if (!pending.length) continue;
      if (pending.length === 1 && this.levels.slice(level + 1).every(values => !values.length)) return pending[0];
      this.levelBytes[level] = this.branchOverhead;
      const parent = await this.write({ version: 1, type: 'branch', children: pending.splice(0) });
      await this.push(parent);
    }
    throw new Error('Incomplete paged tree');
  }
}
