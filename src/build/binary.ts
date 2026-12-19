/**
 * Build binary shard files + index from a pre-sorted TSV file.
 *
 * Binary format:
 *   .bin shards — records sorted by primary ID, split at prefix boundaries (~250MB each)
 *     {baseName}-0.bin, {baseName}-1.bin, ...
 *     Each record:
 *       uint16 LE: total record length (including this field)
 *       N bytes ASCII: primary ID (fixed length from config)
 *       fieldCount × (uint8/uint16 LE length + N bytes UTF-8): variable-length fields
 *
 *   .idx — prefix index:
 *     Header (16 bytes): magic "LIDX" + uint32 entry count + uint32 shard count + uint32 field-length width (0 legacy, 2 wide)
 *     Entries (16 bytes each, sorted by encoded prefix):
 *       uint32 LE: backward-compatible prefix code (base36 unchanged; other ID bytes hashed into unused u32 space)
 *       uint32 LE: shard index (0-based)
 *       uint32 LE: byte offset within shard
 *       uint32 LE: byte length of prefix group in shard
 */

import { readUtf8Lines, type BuildInput } from './read-utf8-lines.js';
import { buildProgress, type BuildProgressCallback } from './progress.js';
import { shardWriter } from './shard-writer.js';
import type { BuildShardConsumer } from './shard-delivery.js';
import * as fs from 'fs';
import * as path from 'path';
import { encodeIndexPrefix } from '../prefix.js';
import { parseCanonicalRow, assertCanonicalFieldEncoding, type CanonicalRowOptions } from './canonical-row.js';

const MAGIC = Buffer.from('LIDX');
const HEADER_SIZE = 16;
const ENTRY_SIZE = 16;
const MAX_SHARD_BYTES = 200 * 1024 * 1024; // 200MB per shard

export interface BinaryBuildConfig extends CanonicalRowOptions {
  onProgress?: BuildProgressCallback;
  onShardComplete?: BuildShardConsumer;
  /** Rotation target; a prefix group remains indivisible. */
  maxShardBytes?: number;
  idLength: number;
  idRegex: RegExp;
  prefixLength: number;
  fieldCount: number;
  /** Opt in to full UTF-8 fields up to 65535 bytes; advertised in the index. */
  fieldLengthBytes?: 1 | 2;
}

export function encodeRecord(fields: string[], config: Pick<BinaryBuildConfig, 'idLength' | 'fieldCount' | 'fieldLengthBytes'>): Buffer {
  const id = fields[0];

  const fieldBufs: Buffer[] = [];
  for (let i = 1; i <= config.fieldCount; i++) {
    const val = i < fields.length ? fields[i] : '';
    const encoded = Buffer.from(val, 'utf-8');
    const width = config.fieldLengthBytes ?? 2;
    if (encoded.length > (width === 2 ? 65535 : 255)) throw new Error('Binary field exceeds its declared byte limit; use wide fields or a JSON record layout');
    const len = encoded.length;

    const lenByte = Buffer.alloc(width);
    if (width === 2) lenByte.writeUInt16LE(len);
    else lenByte.writeUInt8(len);
    fieldBufs.push(lenByte, encoded.subarray(0, len));
  }

  const fieldsLen = fieldBufs.reduce((s, b) => s + b.length, 0);
  const recordLen = 2 + config.idLength + fieldsLen;
  if (recordLen > 65535) throw new Error('Binary record exceeds 65535 bytes');

  const header = Buffer.alloc(2 + config.idLength);
  header.writeUInt16LE(recordLen, 0);
  if (id.length !== config.idLength || Array.from(id).some(character => character.charCodeAt(0) > 255)) throw new Error('Identifier exceeds the single-byte binary codec; choose a JSON record layout');
  header.write(id, 2, config.idLength, 'latin1');

  return Buffer.concat([header, ...fieldBufs]);
}

interface PrefixEntry {
  prefix: number;
  rawPrefix: string;
  shard: number;
  offset: number;
  length: number;
}

/**
 * Stream a sorted TSV file and produce sharded .bin files + .idx.
 */
export async function buildBinaryFiles(
  sortedTsvPath: BuildInput,
  outDir: string,
  baseName: string,
  config: BinaryBuildConfig,
): Promise<{ shardPaths: string[]; idxPath: string; recordCount: number }> {
  const maxShardBytes = config.maxShardBytes ?? MAX_SHARD_BYTES;
  assertCanonicalFieldEncoding(config.inputFieldEncoding);
  if (!Number.isSafeInteger(maxShardBytes) || maxShardBytes < 1) throw new Error('Invalid binary shard target');
  if (config.fieldLengthBytes != null && config.fieldLengthBytes !== 1 && config.fieldLengthBytes !== 2) {
    throw new Error('Unsupported binary field-length width');
  }
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const prefixes: PrefixEntry[] = [];
  const shardPaths: string[] = [];

  let currentShard = 0;
  let shardPath = path.join(outDir, `${baseName}-${currentShard}.bin`);
  let writer = shardWriter(shardPath);
  shardPaths.push(shardPath);

  let shardOffset = 0;
  let currentPrefix = -1;
  let currentRawPrefix = '';
  let prefixStart = 0;
  let recordCount = 0;

  let firstShardPrefix = 0;
  const finishShard = async (): Promise<void> => {
    await writer.finish();
    await config.onShardComplete?.({ kind: 'binary', path: shardPath,
      index: currentShard, bytes: shardOffset,
      ranges: prefixes.slice(firstShardPrefix).map(({ prefix, shard, offset, length }) => ({ prefix, shard, offset, length })),
    });
    firstShardPrefix = prefixes.length;
  };

  const progress = buildProgress('binary', typeof sortedTsvPath === 'string' ? sortedTsvPath : null, config.onProgress);
  try {
  for await (const line of readUtf8Lines(sortedTsvPath, progress.update)) {
    const fields = parseCanonicalRow(line, config.inputFieldEncoding);
    if (config.inputFieldEncoding === 'json-string-v1' && fields.length !== config.fieldCount + 1) throw new Error('Canonical encoded field count differs from the binary contract');
    config.idRegex.lastIndex = 0;
    if (fields.length < 1 || !config.idRegex.test(fields[0])) continue;

    const rawPrefix = fields[0].substring(0, config.prefixLength);
    const prefix = encodeIndexPrefix(rawPrefix);

    // New prefix and shard is over limit → start new shard
    if (rawPrefix !== currentRawPrefix && shardOffset >= maxShardBytes) {
      if (currentPrefix !== -1) {
        prefixes.push({ prefix: currentPrefix, rawPrefix: currentRawPrefix, shard: currentShard, offset: prefixStart, length: shardOffset - prefixStart });
      }

      await finishShard();
      currentShard++;
      shardPath = path.join(outDir, `${baseName}-${currentShard}.bin`);
      writer = shardWriter(shardPath);
      shardPaths.push(shardPath);
      shardOffset = 0;
      currentPrefix = -1;
      currentRawPrefix = '';
    }

    const record = encodeRecord(fields, config);
    await writer.write(record);

    if (rawPrefix !== currentRawPrefix) {
      if (currentPrefix !== -1) {
        prefixes.push({ prefix: currentPrefix, rawPrefix: currentRawPrefix, shard: currentShard, offset: prefixStart, length: shardOffset - prefixStart });
      }
      currentPrefix = prefix;
      currentRawPrefix = rawPrefix;
      prefixStart = shardOffset;
    }

    shardOffset += record.length;
    recordCount++;
  }

  // Flush last prefix + shard
  if (currentPrefix !== -1) {
    prefixes.push({ prefix: currentPrefix, rawPrefix: currentRawPrefix, shard: currentShard, offset: prefixStart, length: shardOffset - prefixStart });
  }
  await finishShard();
  } finally { await writer.close(); }

  // Special-character codes live outside the legacy base36 interval, so their
  // numeric order differs from the lexically sorted TSV. The index may point to
  // arbitrary shard offsets; sort entries here to preserve binary search.
  prefixes.sort((a, b) => a.prefix - b.prefix);
  for (let index = 1; index < prefixes.length; index++) {
    if (prefixes[index - 1].prefix === prefixes[index].prefix) {
      throw new Error(
        `LIDX prefix collision: ${prefixes[index - 1].rawPrefix} and ${prefixes[index].rawPrefix}. ` +
        'Increase the prefix codec capacity before publishing this source.',
      );
    }
  }

  // Write .idx
  const idxPath = path.join(outDir, `${baseName}.idx`);
  const idxBuf = Buffer.alloc(HEADER_SIZE + prefixes.length * ENTRY_SIZE);
  MAGIC.copy(idxBuf, 0);
  idxBuf.writeUInt32LE(prefixes.length, 4);
  idxBuf.writeUInt32LE(currentShard + 1, 8);
  if ((config.fieldLengthBytes ?? 2) === 2) idxBuf.writeUInt32LE(2, 12);

  for (let i = 0; i < prefixes.length; i++) {
    const off = HEADER_SIZE + i * ENTRY_SIZE;
    idxBuf.writeUInt32LE(prefixes[i].prefix, off);
    idxBuf.writeUInt32LE(prefixes[i].shard, off + 4);
    idxBuf.writeUInt32LE(prefixes[i].offset, off + 8);
    idxBuf.writeUInt32LE(prefixes[i].length, off + 12);
  }

  fs.writeFileSync(idxPath, idxBuf);
  progress.finish();

  return { shardPaths, idxPath, recordCount };
}
