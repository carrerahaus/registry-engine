/** Transport only: decoded fields retain their original Unicode and controls.
 * The first column stays literal so existing identifier sort keys still work.
 */
export type CanonicalFieldEncoding = 'plain' | 'json-string-v1';
export interface CanonicalRowOptions { inputFieldEncoding?: CanonicalFieldEncoding }

export function assertCanonicalFieldEncoding(encoding: CanonicalFieldEncoding = 'plain'): void {
  if (encoding !== 'plain' && encoding !== 'json-string-v1') throw new Error('Unsupported canonical field encoding');
}

export function parseCanonicalRow(line: string, encoding: CanonicalFieldEncoding = 'plain'): string[] {
  assertCanonicalFieldEncoding(encoding);
  const columns = line.split('\t');
  if (encoding === 'plain') return columns;
  if (!columns[0] || /[\r\n]/.test(line) || !line.isWellFormed()) throw new Error('Invalid canonical encoded row');
  return columns.map((column, index) => {
    if (!index) return column;
    let value: unknown;
    try { value = JSON.parse(column); }
    catch { throw new Error('Invalid canonical JSON string field'); }
    if (typeof value !== 'string' || !value.isWellFormed()) throw new Error('Canonical fields must be well-formed Unicode strings');
    return value;
  });
}

export function formatCanonicalRow(columns: readonly string[], encoding: CanonicalFieldEncoding = 'plain'): string {
  assertCanonicalFieldEncoding(encoding);
  if (!columns.length || !columns[0]) throw new Error('Canonical identifier is empty');
  return columns.map((value, index) => {
    if (typeof value !== 'string' || !value.isWellFormed()) throw new Error('Canonical fields must be well-formed Unicode strings');
    if (!index || encoding === 'plain') {
      if (/[\t\r\n]/.test(value)) throw new Error('Canonical literal columns cannot contain TAB, CR or LF; select json-string-v1');
      return value;
    }
    return JSON.stringify(value);
  }).join('\t');
}

/** JSON control escapes occupy at most six bytes per original byte. The
 * decoded binary budget includes lengths, which also covers field quotes.
 */
export function canonicalTransportBudget(decodedBytes: number, encoding: CanonicalFieldEncoding = 'plain'): number {
  assertCanonicalFieldEncoding(encoding);
  const factor = encoding === 'json-string-v1' ? 6 : 1;
  if (!Number.isSafeInteger(decodedBytes) || decodedBytes < 1 || decodedBytes > Math.floor(32 * 1024 ** 2 / factor)) throw new Error('Invalid canonical transport budget');
  return decodedBytes * factor;
}
