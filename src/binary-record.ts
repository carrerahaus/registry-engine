import type { SourceConfig } from './source-config.js';
const decoder = new TextDecoder(), strictDecoder = new TextDecoder('utf8', { fatal: true });

/** The original record codec, shared by prefix and paged indexes. Strict mode
 * additionally requires all declared fields, valid UTF-8 and exact row extent.
 */
export function decodeRecord(data: Uint8Array, offset: number, source: SourceConfig,
  width: 1 | 2, strict = false): { id: string; fields: Record<string, string>; size: number } | null {
  if (offset + 2 > data.length) return null;
  const size = data[offset] | data[offset + 1] << 8, idLength = source.primaryId.length;
  if (size < 2 + idLength || offset + size > data.length) return null;
  const end = offset + size, id = String.fromCharCode(...data.subarray(offset + 2, offset + 2 + idLength));
  const fields: Record<string, string> = {};
  let position = offset + 2 + idLength;
  for (const name of source.fieldNames) {
    if (position >= end) { if (strict) return null; break; }
    if (position + width > end) return null;
    const length = width === 2 ? data[position] | data[position + 1] << 8 : data[position]; position += width;
    if (position + length > end) return null;
    try {
      const value = (strict ? strictDecoder : decoder).decode(data.subarray(position, position + length));
      if (!source.retiredFields?.includes(name)) fields[name] = value;
    }
    catch { return null; }
    position += length;
  }
  return strict && position !== end ? null : { id, fields, size };
}
