import { createHash, type Hash } from 'node:crypto';
import { decodeRecord } from '../binary-record.js';
import { assertRecordSegment, parsePagedBinaryRoot, parseRecordList } from '../paged-binary.js';
import { addCounts, assertContentRef, PagedTreeReader, type ContentRef, type TreeRef } from '../paged-tree.js';
import type { Storage } from '../storage.js';
import type { SourceConfig } from '../source-config.js';
import type { ImmutableSink } from './paged-tree.js';

export interface PagedBinaryValidationOptions {
  /** Provisional observations only: nothing is certified until validation
   * resolves successfully. Awaited callbacks provide backpressure. */
  onRecord?: (record: Record<string, string>) => Promise<void>;
  /** Occurrences in the graph, not a deduplicated global inventory. Stream
   * them through boundedSort when a unique serving inventory is needed. */
  onReference?: (ref: ContentRef, kind: Parameters<ImmutableSink>[2]) => Promise<void>;
}

/** Independent stored-byte scan. It does not trust a builder receipt or
 * materialize a complete index/object inventory. Full data SHA-256 is computed
 * incrementally over continuous fences; strict decoding and all counts are
 * checked independently. Local state is bounded by metadata depth/cache and
 * one fence (at most 32 * 65535 bytes) plus a 1 MiB sequential read buffer,
 * independent of collection size. Many tiny IDs do not require one GET per ID.
 */
export async function validatePagedBinary(storage: Storage, source: SourceConfig, idx: ContentRef,
  options: PagedBinaryValidationOptions = {}) {
  assertContentRef(idx);
  const indexObject = await storage.get(`shards/${idx.hash}`, { range: { offset: 0, length: idx.bytes } });
  if (!indexObject) throw new Error('Paged binary root unavailable');
  const indexBytes = new Uint8Array(await indexObject.arrayBuffer());
  if (indexBytes.length !== idx.bytes || createHash('sha256').update(indexBytes).digest('hex') !== idx.hash) throw new Error('Paged binary root checksum or extent mismatch');
  const root = parsePagedBinaryRoot(indexBytes);
  if (source.primaryId.length !== root.idLength || source.fieldNames.length !== root.fieldCount) throw new Error('Paged source codec mismatch');
  await options.onReference?.(idx, 'binary-root');
  const reader = new PagedTreeReader(storage, 0);
  const idRegex = new RegExp(source.primaryId.regex);
  let records = 0, ids = 0, dataObjects = 0, indexPages = 0, dataReads = 0, peakReadBytes = indexBytes.length;
  let active: { ref: ContentRef; offset: number; hash: Hash; buffered: Uint8Array; bufferedOffset: number } | undefined;
  const finishObject = async () => {
    if (!active) return;
    if (active.offset !== active.ref.bytes || active.hash.digest('hex') !== active.ref.hash) throw new Error('Paged data checksum or coverage mismatch');
    await options.onReference?.(active.ref, 'binary-data'); dataObjects = addCounts(dataObjects, 1); active = undefined;
  };
  async function* entries(ref: TreeRef | null) {
    for await (const item of reader.walk(ref)) {
      await options.onReference?.(item.ref, 'index'); indexPages = addCounts(indexPages, 1);
      peakReadBytes = Math.max(peakReadBytes, item.ref.bytes);
      if (item.page.type === 'leaf') yield* item.page.entries;
    }
  }
  for await (const entry of entries(root.index)) {
    const id = entry.key;
    idRegex.lastIndex = 0;
    if (id.length !== root.idLength || !idRegex.test(id)) throw new Error('Paged identifier violates the source contract');
    const list = parseRecordList(entry.value, entry.weight);
    async function* segments() {
      if (list.inline) yield list.inline;
      else for await (const segment of entries(list.tree)) {
        assertRecordSegment(segment.value);
        if (segment.weight !== segment.value.count) throw new Error('Binary segment weight mismatch');
        yield segment.value;
      }
    }
    let idRecords = 0;
    for await (const segment of segments()) {
      assertRecordSegment(segment);
      if (active && active.offset === active.ref.bytes) await finishObject();
      if (!active) {
        if (segment.offset !== 0) throw new Error('Paged data coverage must start at zero');
        active = { ref: segment.ref, offset: 0, hash: createHash('sha256'), buffered: new Uint8Array(0), bufferedOffset: 0 };
      }
      if (active.ref.hash !== segment.ref.hash || active.ref.bytes !== segment.ref.bytes || active.offset !== segment.offset) throw new Error('Paged data segments overlap or omit bytes');
      let segmentRecords = 0;
      for (const [offset, length, count] of segment.fences) {
        const bytes = new Uint8Array(length);
        let copied = 0;
        while (copied < length) {
          const position = offset + copied;
          if (position < active.bufferedOffset || position >= active.bufferedOffset + active.buffered.length) {
            const readLength = Math.min(1024 ** 2, active.ref.bytes - position);
            const object = await storage.get(`shards/${segment.ref.hash}`, { range: { offset: position, length: readLength } });
            if (!object) throw new Error('Paged record object unavailable');
            active.buffered = new Uint8Array(await object.arrayBuffer()); active.bufferedOffset = position;
            if (active.buffered.length !== readLength) throw new Error('Truncated paged records');
            peakReadBytes = Math.max(peakReadBytes, readLength); dataReads = addCounts(dataReads, 1);
          }
          const start = position - active.bufferedOffset, take = Math.min(length - copied, active.buffered.length - start);
          bytes.set(active.buffered.subarray(start, start + take), copied); copied += take;
        }
        active.hash.update(bytes); active.offset += length; peakReadBytes = Math.max(peakReadBytes, length);
        let position = 0, decoded = 0;
        while (position < bytes.length) {
          const record = decodeRecord(bytes, position, source, root.width, true);
          if (!record || record.id !== id) throw new Error('Paged record identifier or fields mismatch');
          await options.onRecord?.({ [source.primaryId.name]: record.id, ...record.fields });
          position += record.size; decoded++;
        }
        if (decoded !== count) throw new Error('Paged fence record count mismatch');
        segmentRecords = addCounts(segmentRecords, decoded);
      }
      if (segmentRecords !== segment.count) throw new Error('Binary segment count mismatch');
      idRecords = addCounts(idRecords, segmentRecords);
    }
    if (idRecords !== entry.weight) throw new Error('Identifier record count mismatch');
    records = addCounts(records, idRecords); ids = addCounts(ids, 1);
  }
  await finishObject();
  if (records !== root.records || ids !== root.ids) throw new Error('Paged binary collection count mismatch');
  return { records, ids, dataObjects, indexPages, dataReads, peakReadBytes };
}
