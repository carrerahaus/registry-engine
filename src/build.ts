/**
 * Node-only build tools. NOT safe to import from Cloudflare Workers or browsers
 * because they use `fs`, `readline`, `path`, `child_process`.
 *
 * Imports use this entry:
 *   import { buildBinaryFiles, buildSearchIndex } from '@carrerahaus/registry-engine/build';
 */

export { buildBinaryFiles } from './build/binary.js';
export type { BinaryBuildConfig } from './build/binary.js';
export { buildSearchIndex } from './build/search-index.js';
export type { SearchBuildConfig } from './build/search-index.js';
export { buildSearchDirectory } from './build/search-directory.js';
export { buildLookupDirectory } from './build/lookup-directory.js';
export { buildReferenceObject } from './build/reference.js';
export type { ReferenceBuildConfig, ReferenceBuildResult } from './build/reference.js';
export type { BuildProgress, BuildProgressCallback } from './build/progress.js';
export type { BuildInput, Utf8BuildInput } from './build/read-utf8-lines.js';
export { parseCanonicalRow, formatCanonicalRow, canonicalTransportBudget, assertCanonicalFieldEncoding } from './build/canonical-row.js';
export type { CanonicalFieldEncoding, CanonicalRowOptions } from './build/canonical-row.js';
export type { CompletedBuildShard, BuildShardConsumer } from './build/shard-delivery.js';
export { boundedSort } from './build/bounded-sort.js';
export type { SortRunStore, BoundedSortOptions } from './build/bounded-sort.js';
export { countSortedMatches } from './build/sorted-matches.js';
export type { SortedMatchOptions } from './build/sorted-matches.js';
export { buildPagedBinary } from './build/paged-binary.js';
export type { PagedBinaryBuildConfig } from './build/paged-binary.js';
export { PagedTreeBuilder, putImmutable } from './build/paged-tree.js';
export type { ImmutableSink } from './build/paged-tree.js';
export { validatePagedBinary } from './build/validate-paged-binary.js';
export type { PagedBinaryValidationOptions } from './build/validate-paged-binary.js';
export { buildPagedSearchIndex } from './build/paged-search.js';
export type { PagedSearchBuildConfig } from './build/paged-search.js';
export { validatePagedSearch } from './build/validate-paged-search.js';
