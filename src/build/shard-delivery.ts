/** A closed data shard. The awaited consumer may upload and remove this file.
 * Indexes retain its ordinal and offsets; subsequent build steps never reread it.
 * Throwing aborts the build before its final index is published.
 */
export interface CompletedBuildShard {
  kind: 'binary' | 'search';
  path: string;
  index: number;
  bytes: number;
  ranges: Array<{ prefix: number; shard: number; offset: number; length: number }>;
}
export type BuildShardConsumer = (shard: CompletedBuildShard) => Promise<void>;
