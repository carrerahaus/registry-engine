import type { SourceConfig } from './source-config.js';

export function sourceCacheKey(source: SourceConfig): string | null {
  if (source.cacheGeneration === null) return null;
  if (source.cacheGeneration === undefined) return source.baseName;
  if (typeof source.cacheGeneration !== 'string' || !/^[a-f0-9]{64}$/.test(source.cacheGeneration)) throw new Error('Invalid source cache generation');
  return `${source.baseName}@${source.cacheGeneration}`;
}
export function belongsToSource(key: string, baseName: string): boolean {
  return key === baseName || key.startsWith(baseName + '@') || key.startsWith(baseName + '/') || key.startsWith(baseName + '-search.idx/');
}
