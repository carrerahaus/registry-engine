export interface AlternateId {
  name: string;
  length: number;
  regex: RegExp;
  /** Convert alternate ID to the primary ID for lookup */
  toPrimaryId: (id: string) => string;
}

/**
 * Describes one dataset to the engine. Fields documented as "not read by the
 * engine" are free-form metadata for the host application.
 */
export interface SourceConfig {
  /** Descriptive metadata (not read by the engine). */
  country?: string;
  institution?: string;
  dataset?: string;
  source?: string;
  /** Storage base name for .idx / .bin / search objects */
  baseName: string;
  /** Immutable storage generation (SHA-256). Null disables shared caches for
   * mutable/direct storage; omitted preserves the legacy static-source API. */
  cacheGeneration?: string | null;
  /** Host application route (not read by the engine). */
  routePath?: string;
  primaryId: {
    name: string;
    length: number;
    regex: RegExp;
    prefixLength: number;
    /** Normalize user input before validation+lookup (e.g. zero-pad) */
    normalize?: (id: string) => string;
  };
  /** Host-level alternate identifiers (not read by the engine). */
  alternateIds?: AlternateId[];
  fieldNames: readonly string[];
  /** Historical binary slots that must never be returned. Keep their positions. */
  retiredFields?: readonly string[];
  /** Index in fieldNames used for search display */
  searchFieldIndex: number;
  /** Index in fieldNames used as the status field stored inline in V2/V3 .dat files. Defaults to 1 when absent. */
  statusFieldIndex?: number;
  /** Host hint: false means searchFieldIndex is only a fallback (field 0) and name search should not be exposed. */
  hasSearch?: boolean;
  /** Immutable search graph supplied by the same storage snapshot as the
   * canonical binary. Absent preserves the legacy search codecs. */
  pagedSearch?: import('./paged-search.js').PagedSearchOutput;
  /** If true, one ID maps to multiple records (e.g. branches per company ID). Routes should use lookupIds. */
  multiRecord?: boolean;
}

/** Public field contract; binary slots remain unchanged for historical artifacts. */
export function publicFieldNames(source: Pick<SourceConfig, 'fieldNames' | 'retiredFields'>): readonly string[] {
  return source.fieldNames.filter(name => !source.retiredFields?.includes(name));
}

/** Apply the same retirement policy to already decoded source evidence. */
export function projectSourceRecord<T>(source: Pick<SourceConfig, 'retiredFields'>, record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => !source.retiredFields?.includes(name)));
}
