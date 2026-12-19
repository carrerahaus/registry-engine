/**
 * Build a compact reference-table object from a sorted TSV.
 *
 * Input TSV: `code\tval1\tval2\t...` (one row per code). Output: a single JSON
 * object { fields, rows: { code: [val1, val2, ...] } } written to outPath, the
 * exact shape loadReference() parses. Node-only (fs). Reference tables are small
 * (~thousands of rows) so the whole thing is held in memory and serialized once.
 */

import * as fs from 'fs';
import { buildProgress, type BuildProgressCallback } from './progress.js';
import { readUtf8Lines, type BuildInput } from './read-utf8-lines.js';
import { MAX_REFERENCE_BYTES, MAX_REFERENCE_ROWS, assertReferenceFields } from '../reference-format.js';
import { parseCanonicalRow, formatCanonicalRow, assertCanonicalFieldEncoding, type CanonicalRowOptions } from './canonical-row.js';

export interface ReferenceBuildConfig extends CanonicalRowOptions {
  onProgress?: BuildProgressCallback;
  /** Field names in column order (excludes the code itself). */
  fields: string[];
  /** Regex the code must match; non-matching rows are skipped + counted. */
  codeRegex: RegExp;
  /** Input-independent reconciliation of projected values (plain input trims;
   * json-string-v1 preserves complete strings). Select the
   * greatest canonical value row in UTF-8 byte order, then serialize code keys
   * in that same order. Matches presort-by-code/full-row followed by last wins.
   * The existing byte/row budgets still bound all retained winners.
   */
  duplicatePolicy?: 'last' | 'max-values';
}

export interface ReferenceBuildResult {
  outPath: string;
  /** Distinct codes written. */
  rowCount: number;
  /** Rows skipped (code failed codeRegex). */
  skipped: number;
  /** Codes seen more than once (later row wins; flagged for the verify gate). */
  duplicates: number;
  /** Serialized object size in bytes (for logging). */
  bytes: number;
}

export async function buildReferenceObject(
  sortedTsvPath: BuildInput,
  outPath: string,
  config: ReferenceBuildConfig,
): Promise<ReferenceBuildResult> {
  assertReferenceFields(config.fields);
  assertCanonicalFieldEncoding(config.inputFieldEncoding);
  if (config.duplicatePolicy !== undefined && !['last', 'max-values'].includes(config.duplicatePolicy)) throw new Error('Unsupported reference duplicate policy');
  const fields = [...config.fields];
  const rows: Record<string, string[]> = Object.create(null);
  let payloadBytes = Buffer.byteLength(JSON.stringify({ fields, rows: {} }));
  let rowCount = 0;
  let skipped = 0;
  let duplicates = 0;

  const progress = buildProgress('reference', typeof sortedTsvPath === 'string' ? sortedTsvPath : null, config.onProgress);
  for await (const line of readUtf8Lines(sortedTsvPath, progress.update, MAX_REFERENCE_BYTES)) {
    if (!line) continue;
    const cols = parseCanonicalRow(line, config.inputFieldEncoding);
    if (config.inputFieldEncoding === 'json-string-v1' && cols.length !== fields.length + 1) throw new Error('Canonical encoded field count differs from the reference contract');
    const code = (cols[0] || '').trim();
    if (!config.codeRegex.test(code)) { skipped++; continue; }
    const exists = Object.prototype.hasOwnProperty.call(rows, code);
    if (!exists && rowCount >= MAX_REFERENCE_ROWS) throw new Error('Reference table exceeds its row budget');
    let values = fields.map((_, i) => config.inputFieldEncoding === 'json-string-v1' ? cols[i + 1] : (cols[i + 1] || '').trim());
    const comparison = (values: string[]) => config.inputFieldEncoding === 'json-string-v1'
      ? formatCanonicalRow([code, ...values], config.inputFieldEncoding) : values.join('\t');
    if (exists && config.duplicatePolicy === 'max-values'
      && Buffer.compare(Buffer.from(comparison(values)), Buffer.from(comparison(rows[code]))) < 0) values = rows[code];
    const entry = (value: string[]) => Buffer.byteLength(JSON.stringify(code)) + 1 + Buffer.byteLength(JSON.stringify(value));
    const nextBytes = payloadBytes + entry(values) - (exists ? entry(rows[code]) : 0) + (!exists && rowCount > 0 ? 1 : 0);
    if (nextBytes > MAX_REFERENCE_BYTES) throw new Error('Reference table exceeds its byte budget');
    payloadBytes = nextBytes;
    if (exists) duplicates++; else rowCount++;
    // Default preserves last-write compatibility; max-values keeps its winner.
    rows[code] = values;
  }

  const ordered: typeof rows = Object.create(null);
  if (config.duplicatePolicy === 'max-values') {
    for (const code of Object.keys(rows).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) ordered[code] = rows[code];
  }
  const payload = { fields, rows: config.duplicatePolicy === 'max-values' ? ordered : rows };
  const json = JSON.stringify(payload);
  fs.writeFileSync(outPath, json, 'utf-8');
  progress.finish();

  return { outPath, rowCount, skipped, duplicates, bytes: Buffer.byteLength(json) };
}
