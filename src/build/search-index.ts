/**
 * Build inverted search index from a pre-sorted TSV file.
 *
 * V1 (default): posting lists store uint64 IDs only (8 bytes/entry).
 * V3 (postingFormat=v3 or statusFieldIndex provided): string ID + name + status
 *   inline (128 bytes/entry, magic "LSR3"). Supports alphanumeric IDs.
 *
 * 3-pass streaming pipeline:
 *   1. Tokenize — stream sorted.tsv, emit pairs to temp file
 *      V1: `term\tID`
 *      V3: `term\tID\tname\tstatus`
 *   2. Sort — LC_ALL=C sort pairs by term+ID
 *   3. Build — stream sorted pairs, group by term, write .idx + posting .dat shards
 *
 * Search index format:
 *   .idx — term index
 *     Header (16 bytes): magic (4) + uint32 term_count + uint32 shard_count + uint32 total_docs
 *     Entry (32 bytes each, sorted by term):
 *       22 bytes: term (UTF-8, null-padded)
 *        1 byte:  shard index (uint8)
 *        1 byte:  reserved
 *        4 bytes: byte offset in posting shard (uint32 LE)
 *        4 bytes: posting count (uint32 LE)
 *
 *   .dat — posting shards
 *     V1: count × uint64 LE IDs (8 bytes each)
 *     V3: count × 128-byte entries:
 *       0:      uint8 id_len
 *       1–25:   id UTF-8 zero-padded (25 bytes)
 *       26:     uint8 name_len
 *       27–106: name UTF-8 zero-padded (80 bytes)
 *       107:    uint8 status_len
 *       108–127: status UTF-8 zero-padded (20 bytes)
 */

import { createReadStream, createWriteStream, WriteStream } from 'fs';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'child_process';
import { once } from 'events';
import { tokenize } from '../tokenize.js';
import { readUtf8Lines as readLines, type BuildInput } from './read-utf8-lines.js';
import { utf8Prefix } from './utf8-prefix.js';
import { buildProgress, type BuildProgressCallback } from './progress.js';
import type { BuildShardConsumer } from './shard-delivery.js';
import { shardWriter } from './shard-writer.js';
import { parseCanonicalRow, formatCanonicalRow, assertCanonicalFieldEncoding, type CanonicalRowOptions, type CanonicalFieldEncoding } from './canonical-row.js';

const MAGIC_V1 = Buffer.from('LSRX');
const MAGIC_V3 = Buffer.from('LSR3');
const HEADER_SIZE = 16;
const ENTRY_SIZE = 32;
const TERM_LEN = 22;
const MAX_SHARD_BYTES = 250 * 1024 * 1024;

const ENTRY_SIZE_V3 = 128;
const ID_MAX = 25;
const NAME_MAX = 80;
const STATUS_MAX = 20;

function validateLegacyLimits(maxShardBytes: number, totalDocs: number): void {
  if (!Number.isSafeInteger(maxShardBytes) || maxShardBytes < 1 || maxShardBytes > 0xffffffff) throw new Error('Invalid legacy search shard target');
  if (!Number.isSafeInteger(totalDocs) || totalDocs < 0 || totalDocs > 0xffffffff) throw new Error('Document count exceeds the legacy search codec');
}

export interface SearchBuildConfig extends CanonicalRowOptions {
  onProgress?: BuildProgressCallback;
  onShardComplete?: BuildShardConsumer;
  searchFieldIndex: number;
  idRegex: RegExp;
  statusFieldIndex?: number;
  /** Explicit codec choice; V3 supports sources without a status field. Omitted
   * retains historical selection by statusFieldIndex for existing callers. */
  postingFormat?: 'v1' | 'v3';
  /** Builder-only override used by tests and constrained runners. */
  maxShardBytes?: number;
  /** Service-supplied external sort; consumes/emits newline-free pair records.
   * Must match `sort -t TAB -k1,1 -k2,2 -u` with stable key ties. */
  sortPairs?: (pairs: AsyncIterable<string>) => AsyncIterable<string>;
}

interface PairEntry {
  id: string;
  name: string;
  status: string;
}

function usesInlinePostings(config: SearchBuildConfig): boolean {
  if (config.postingFormat !== undefined && config.postingFormat !== 'v1' && config.postingFormat !== 'v3') {
    throw new Error('Unsupported search posting format');
  }
  return config.postingFormat === 'v3'
    || (config.postingFormat === undefined && config.statusFieldIndex !== undefined);
}

export async function* generateSearchPairs(
  sortedTsvPath: BuildInput,
  config: SearchBuildConfig,
  onDocument?: (id: string) => void,
  maximumLineBytes = 32 * 1024 ** 2,
): AsyncGenerator<string> {
  const isV3 = usesInlinePostings(config);
  assertCanonicalFieldEncoding(config.inputFieldEncoding);
  const progress = buildProgress('search-tokenize', typeof sortedTsvPath === 'string' ? sortedTsvPath : null, config.onProgress);

  for await (const line of readLines(sortedTsvPath, progress.update, maximumLineBytes)) {
    const decoded = config.inputFieldEncoding === 'json-string-v1' ? parseCanonicalRow(line, config.inputFieldEncoding) : undefined;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;

    const id = line.substring(0, tab);
    config.idRegex.lastIndex = 0;
    if (!config.idRegex.test(id)) continue;
    onDocument?.(id);

    const rest = line.substring(tab + 1);
    let cols: string[] | null = decoded ? decoded.slice(1) : null;

    let searchText: string;
    if (cols) searchText = cols[config.searchFieldIndex] || '';
    else if (config.searchFieldIndex === 0) {
      const nextTab = rest.indexOf('\t');
      searchText = nextTab === -1 ? rest : rest.substring(0, nextTab);
    } else {
      cols = rest.split('\t');
      searchText = cols[config.searchFieldIndex] || '';
    }

    let inlineName = '';
    let inlineStatus = '';
    if (isV3) {
      if (!cols) cols = rest.split('\t');
      inlineName = utf8Prefix(cols[config.searchFieldIndex] ?? searchText, NAME_MAX).toString('utf8');
      inlineStatus = config.statusFieldIndex === undefined ? ''
        : utf8Prefix(cols[config.statusFieldIndex] || '', STATUS_MAX).toString('utf8');
    }

    const tokens = tokenize(searchText);
    for (const token of tokens) {
      if (Buffer.byteLength(token, 'utf8') > TERM_LEN) continue;
      const pair = isV3
        ? `${token}\t${config.inputFieldEncoding === 'json-string-v1' ? formatCanonicalRow([id, inlineName, inlineStatus], config.inputFieldEncoding) : `${id}\t${inlineName}\t${inlineStatus}`}`
        : `${token}\t${id}`;
      yield pair;
    }
  }

  progress.finish();
}

async function emitPairs(sortedTsvPath: BuildInput, pairsPath: string, config: SearchBuildConfig): Promise<void> {
  const out = createWriteStream(pairsPath, { encoding: 'utf-8' });
  // Attach before the first write so ENOSPC cannot become an unhandled event.
  const finished = new Promise<void>((resolve, reject) => { out.on('error', reject); out.on('finish', resolve); });
  // Consumption may fail before the completion promise is awaited.
  void finished.catch(() => {});
  try {
    for await (const pair of generateSearchPairs(sortedTsvPath, config)) {
      if (!out.write(pair + '\n')) await once(out, 'drain');
    }
    out.end(); await finished;
  } finally { out.destroy(); }
}

export function searchSortArgs(
  pairsPath: string,
  sortedPairsPath: string,
  compressedTemps: boolean,
): string[] {
  return [
    '-t', '\t', '-k1,1', '-k2,2', '-u',
    ...(compressedTemps ? ['--compress-program=gzip'] : []),
    pairsPath, '-o', sortedPairsPath,
  ];
}

function supportsCompressedSortTemps(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const help = execFileSync('sort', ['--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    execFileSync('gzip', ['--version'], { stdio: 'ignore' });
    return help.includes('--compress-program');
  } catch {
    return false;
  }
}

function sortPairs(pairsPath: string, sortedPairsPath: string, tempDir: string): void {
  const compressedTemps = supportsCompressedSortTemps();
  execFileSync('sort', searchSortArgs(pairsPath, sortedPairsPath, compressedTemps), {
    stdio: 'inherit',
    env: { ...process.env, LC_ALL: 'C', TMPDIR: tempDir },
  });
}

async function buildIndex(
  sortedPairsPath: string | AsyncIterable<string>,
  outDir: string,
  baseName: string,
  totalDocs: number = 0,
  isV3: boolean = false,
  maxShardBytes: number = MAX_SHARD_BYTES,
  onProgress?: BuildProgressCallback,
  onShardComplete?: BuildShardConsumer,
  inputFieldEncoding?: CanonicalFieldEncoding,
): Promise<{ idxPath: string; shardPaths: string[] }> {
  const ENTRY_BYTES = isV3 ? ENTRY_SIZE_V3 : 8;
  const idxPath = path.join(outDir, `${baseName}-search.idx`);
  const pendingIndex = idxPath + '.pending-' + randomUUID();
  const dictionary = shardWriter(pendingIndex);
  let termCount = 0;
  const shardPaths: string[] = [];

  let currentShard = 0;
  let shardPath = path.join(outDir, `${baseName}-search-${currentShard}.dat`);
  let writer = shardWriter(shardPath);
  shardPaths.push(shardPath);
  let shardOffset = 0;

  let currentTerm = '';
  let currentTermShard = 0;
  let currentTermOffset = 0;
  let currentTermCount = 0;

  const finishShard = async (): Promise<void> => {
    await writer.finish();
    await onShardComplete?.({ kind: 'search', path: shardPath,
      index: currentShard, bytes: shardOffset, ranges: [] });
  };

  const flushTerm = async () => {
    if (!currentTerm || currentTermCount === 0) return;
    if (termCount >= 0xffffffff) throw new Error('Term count exceeds the legacy search codec');
    const entry = Buffer.alloc(ENTRY_SIZE);
    entry.write(currentTerm, 0, TERM_LEN, 'utf-8');
    entry.writeUInt8(currentTermShard, TERM_LEN);
    entry.writeUInt32LE(currentTermOffset, TERM_LEN + 2);
    entry.writeUInt32LE(currentTermCount, TERM_LEN + 6);
    await dictionary.write(entry); termCount++;
  };

  const writeEntry = async (entry: PairEntry): Promise<void> => {
    if (shardOffset + ENTRY_BYTES > 0x100000000) throw new Error('Posting list exceeds the legacy search byte-offset codec');
    const buf = Buffer.alloc(ENTRY_BYTES);
    if (isV3) {
      const idBytes = Buffer.from(entry.id, 'utf-8');
      if (idBytes.length > ID_MAX) throw new Error('Search identifier exceeds its byte limit');
      buf.writeUInt8(idBytes.length, 0);
      idBytes.copy(buf, 1);
      const nameBytes = utf8Prefix(entry.name, NAME_MAX);
      buf.writeUInt8(nameBytes.length, 26);
      nameBytes.copy(buf, 27);
      const statusBytes = utf8Prefix(entry.status, STATUS_MAX);
      buf.writeUInt8(statusBytes.length, 107);
      statusBytes.copy(buf, 108);
    } else {
      buf.writeBigUInt64LE(BigInt(entry.id), 0);
    }
    await writer.write(buf);
    shardOffset += ENTRY_BYTES;
    currentTermCount++;
  };

  let progress: ReturnType<typeof buildProgress> | undefined, processed = 0;
  const lines = readLines(sortedPairsPath);
  try {
  // Keep a deliberately invalid header until every dictionary/posting write
  // and delivery callback completes. Terms are emitted under stream
  // backpressure, never retained as a collection or one complete index Buffer.
  await dictionary.write(Buffer.alloc(HEADER_SIZE));
  for await (const line of lines) {
    progress ??= buildProgress('search-postings', typeof sortedPairsPath === 'string' ? sortedPairsPath : null, onProgress);
    processed += Buffer.byteLength(line) + 1; progress.update(processed);
    const tab = line.indexOf('\t');
    if (tab === -1) continue;

    const term = line.substring(0, tab);
    const rest = line.substring(tab + 1);

    let id: string;
    let name = '';
    let status = '';

    if (isV3) {
      const parts = parseCanonicalRow(rest, inputFieldEncoding);
      if (inputFieldEncoding === 'json-string-v1' && parts.length !== 3) throw new Error('Invalid encoded search pair');
      id = parts[0];
      name = parts[1] || '';
      status = parts[2] || '';
    } else {
      id = rest;
    }

    if (term !== currentTerm) {
      await flushTerm();

      if (shardOffset >= maxShardBytes) {
        if (currentShard >= 255) throw new Error('Shard count exceeds the legacy search codec');
        await finishShard();
        currentShard++;
        shardPath = path.join(outDir, `${baseName}-search-${currentShard}.dat`);
        writer = shardWriter(shardPath);
        shardPaths.push(shardPath);
        shardOffset = 0;
      }

      currentTerm = term;
      currentTermShard = currentShard;
      currentTermOffset = shardOffset;
      currentTermCount = 0;
    }

    await writeEntry({ id, name, status });
  }

  await flushTerm();
  await finishShard();
  await dictionary.finish();
  const header = Buffer.alloc(HEADER_SIZE);
  (isV3 ? MAGIC_V3 : MAGIC_V1).copy(header, 0);
  header.writeUInt32LE(termCount, 4);
  header.writeUInt32LE(currentShard + 1, 8);
  header.writeUInt32LE(totalDocs, 12);
  const indexFd = fs.openSync(pendingIndex, 'r+');
  try { fs.writeFileSync(indexFd, header); fs.fsyncSync(indexFd); }
  finally { fs.closeSync(indexFd); }
  fs.renameSync(pendingIndex, idxPath);
  } finally {
    await Promise.all([writer.close(), dictionary.close()]);
    fs.rmSync(pendingIndex, { force: true });
  }

  (progress ?? buildProgress('search-postings', typeof sortedPairsPath === 'string' ? sortedPairsPath : null, onProgress)).finish();

  return { idxPath, shardPaths };
}

export async function buildSearchIndex(
  sortedTsvPath: BuildInput,
  outDir: string,
  baseName: string,
  config: SearchBuildConfig,
  totalDocs: number = 0,
): Promise<{ idxPath: string; shardPaths: string[] }> {
  validateLegacyLimits(config.maxShardBytes ?? MAX_SHARD_BYTES, totalDocs);
  assertCanonicalFieldEncoding(config.inputFieldEncoding);
  const isV3 = usesInlinePostings(config);

  if (config.sortPairs) {
    return buildIndex(config.sortPairs(generateSearchPairs(sortedTsvPath, config)), outDir, baseName,
      totalDocs, isV3, config.maxShardBytes, config.onProgress, config.onShardComplete, config.inputFieldEncoding);
  }

  const pairsPath = path.join(outDir, 'search-pairs.tsv');
  const sortedPairsPath = path.join(outDir, 'search-pairs-sorted.tsv');

  await emitPairs(sortedTsvPath, pairsPath, config);
  const sorting = buildProgress('search-sort', pairsPath, config.onProgress);
  sortPairs(pairsPath, sortedPairsPath, outDir);
  sorting.finish();
  fs.unlinkSync(pairsPath);

  const result = await buildIndex(
    sortedPairsPath,
    outDir,
    baseName,
    totalDocs,
    isV3,
    config.maxShardBytes,
    config.onProgress,
    config.onShardComplete,
    config.inputFieldEncoding,
  );
  fs.unlinkSync(sortedPairsPath);

  return result;
}
