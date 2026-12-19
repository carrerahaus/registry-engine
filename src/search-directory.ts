/** Sparse fences for the existing sorted dictionary; no posting data is copied. */
export const SEARCH_PAGE_TERMS = 2048;
export const SEARCH_DIRECTORY_HEADER = 24;
export const SEARCH_TERM_BYTES = 22;
export const MAX_SEARCH_DIRECTORY_BYTES = 128 * 1024;

export function parseSearchDirectory(buffer: ArrayBuffer): { header: ArrayBuffer; fences: ArrayBuffer } {
  const view = new DataView(buffer);
  if (buffer.byteLength < SEARCH_DIRECTORY_HEADER || buffer.byteLength > MAX_SEARCH_DIRECTORY_BYTES
    || view.getUint32(0, false) !== 0x4c534431 || view.getUint32(4, true) !== SEARCH_PAGE_TERMS) {
    throw new Error('Invalid search directory');
  }
  const count = view.getUint32(12, true);
  if (buffer.byteLength !== SEARCH_DIRECTORY_HEADER + Math.ceil(count / SEARCH_PAGE_TERMS) * SEARCH_TERM_BYTES) {
    throw new Error('Truncated search directory');
  }
  // Tokenization yields ASCII a-z/0-9, so string order equals binary sort order.
  const decoder = new TextDecoder();
  let previous = '';
  for (let offset = SEARCH_DIRECTORY_HEADER; offset < buffer.byteLength; offset += SEARCH_TERM_BYTES) {
    const term = decoder.decode(new Uint8Array(buffer, offset, SEARCH_TERM_BYTES)).replace(/\0.*$/, '');
    if (!/^[a-z0-9]+$/.test(term) || term <= previous) throw new Error('Unsorted search directory');
    previous = term;
  }
  return { header: buffer.slice(8, 24), fences: buffer.slice(24) };
}
