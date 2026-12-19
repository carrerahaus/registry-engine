/** Explicit small-codebook format. Larger references require a paged layout;
 * this format must reject growth rather than silently truncate records. */
export const MAX_REFERENCE_BYTES = 8 * 1024 ** 2;
export const MAX_REFERENCE_FIELDS = 64;
export const MAX_REFERENCE_ROWS = 100_000;
export function assertReferenceFields(fields: unknown): asserts fields is string[] {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > MAX_REFERENCE_FIELDS
    || fields.some(field => typeof field !== 'string' || field.length < 1 || field.length > 128)
    || new Set(fields).size !== fields.length) throw new Error('Invalid reference fields');
}
