/**
 * Abstract storage interface — bring your own backend.
 * Compatible with Cloudflare R2, S3, local filesystem, or in-memory.
 */
export interface StorageObject {
  /** Optional admitted complete extent, before arrayBuffer allocates. */
  byteLength?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface Storage {
  /** Immutable complete-source generation including backend identity. Null or
   * an absent capability disables shared caching of mutable named objects. */
  getSourceCacheGeneration?(name: string): Promise<string | null>;
  /** Resolve immutable generation/codec metadata within the current request.
   * The engine applies this existing adapter capability before cache access. */
  resolveSource?(source: import('./source-config.js').SourceConfig): Promise<import('./source-config.js').SourceConfig>;
  /** Exact-ID sidecar bound to BOTH immutable index and binary shard hashes. */
  getLookupDirectory?(key: string, range: import('./lookup-directory.js').LookupPrefixRange): Promise<StorageObject | null>;
  /** Optional immutable, hash-bound sparse dictionary sidecar. */
  getSearchDirectory?(key: string): Promise<StorageObject | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<StorageObject | null>;
}
