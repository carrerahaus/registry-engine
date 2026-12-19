import { encodeRecord, type BinaryBuildConfig } from './binary.js';
import { parseCanonicalRow, canonicalTransportBudget } from './canonical-row.js';
import { buildProgress } from './progress.js';
import { PagedTreeBuilder, putImmutable, type ImmutableSink } from './paged-tree.js';
import { addCounts, compareKeys, safeCount, type ContentRef } from '../paged-tree.js';
import { MAX_BINARY_OBJECT_BYTES, PAGED_BINARY_MAGIC, RECORD_FENCE_COUNT, assertRecordSegment,
  type PagedBinaryRoot, type RecordList, type RecordSegment } from '../paged-binary.js';

export interface PagedBinaryBuildConfig extends Pick<BinaryBuildConfig, 'idLength' | 'idRegex' | 'fieldCount' | 'fieldLengthBytes' | 'onProgress' | 'inputFieldEncoding'> {
  /** Accepted when forwarding common codecs; this layout never groups by it. */
  prefixLength?: number;
  /** Legacy file delivery/rotation options cannot control an immutable sink. */
  maxShardBytes?: never;
  onShardComplete?: never;
  /** Strict physical object bound; rotation may split a prefix or the same ID. */
  maxDataBytes?: number;
  /** Bound pending per-ID metadata even when rows are extremely small. */
  maxRecordsPerObject?: number;
  pageBytes?: number;
  pageEntries?: number;
}
interface DraftSegment extends Omit<RecordSegment, 'ref'> { id: string }

/** No complete input or global prefix/shard/object inventory is materialized.
 * A repeated ID has its own weighted, paged record list, so it is never an
 * indivisible group. The service exposes the returned root only after gates.
 */
export async function buildPagedBinary(lines: AsyncIterable<string>, sink: ImmutableSink, config: PagedBinaryBuildConfig) {
  if (config.maxShardBytes !== undefined || config.onShardComplete !== undefined) throw new Error('Paged binary builds require maxDataBytes and immutable sink delivery');
  const maximum = config.maxDataBytes ?? 64 * 1024 ** 2, recordLimit = config.maxRecordsPerObject ?? 65536;
  if (!Number.isSafeInteger(maximum) || maximum < 16 || maximum > MAX_BINARY_OBJECT_BYTES
    || !Number.isSafeInteger(recordLimit) || recordLimit < 1 || recordLimit > 65536
    || !Number.isSafeInteger(config.idLength) || config.idLength < 1 || config.idLength > 128
    || !Number.isSafeInteger(config.fieldCount) || config.fieldCount < 0 || config.fieldCount > 65535
    || config.fieldLengthBytes !== undefined && ![1, 2].includes(config.fieldLengthBytes)) throw new Error('Invalid paged binary build budget or codec');
  const pageOptions = { pageBytes: config.pageBytes, pageEntries: config.pageEntries };
  const progress = buildProgress('binary', null, config.onProgress, 'records');
  const inputLimit = canonicalTransportBudget(65535 + config.idLength, config.inputFieldEncoding);
  const ids = new PagedTreeBuilder(sink, pageOptions), bytes = new Uint8Array(maximum);
  let used = 0, blockRecords = 0, records = 0, identifiers = 0, dataObjects = 0;
  let drafts: DraftSegment[] = [], previousId: string | undefined;
  let activeId: string | undefined, firstSegment: RecordSegment | undefined;
  let segments: PagedTreeBuilder | undefined, segmentCount = 0, idRecords = 0;
  const sequenceKey = (ordinal: number) => { safeCount(ordinal, true); return ordinal.toString(16).padStart(16, '0'); };
  const finishId = async () => {
    if (activeId === undefined) return;
    const list: RecordList = segments ? { count: idRecords, tree: (await segments.finish())! }
      : { count: idRecords, inline: firstSegment! };
    await ids.append(activeId, list, idRecords); identifiers = addCounts(identifiers, 1);
    activeId = undefined; firstSegment = undefined; segments = undefined; segmentCount = 0; idRecords = 0;
  };
  const appendSegment = async (id: string, segment: RecordSegment) => {
    assertRecordSegment(segment);
    if (activeId !== id) { await finishId(); activeId = id; }
    if (!segmentCount) firstSegment = segment;
    else {
      if (!segments) {
        segments = new PagedTreeBuilder(sink, pageOptions);
        await segments.append(sequenceKey(0), firstSegment!, firstSegment!.count); firstSegment = undefined;
      }
      await segments.append(sequenceKey(segmentCount), segment, segment.count);
    }
    segmentCount = addCounts(segmentCount, 1); idRecords = addCounts(idRecords, segment.count);
  };
  const flush = async () => {
    if (!used) return;
    const ref: ContentRef = await putImmutable(sink, bytes.subarray(0, used), 'binary-data');
    dataObjects = addCounts(dataObjects, 1);
    for (const { id, ...segment } of drafts) await appendSegment(id, { ...segment, ref });
    drafts = []; used = 0; blockRecords = 0;
  };
  for await (const line of lines) {
    // Reject before ID extraction/regex or splitting can allocate from an
    // oversized line. The upstream reader must also bound its own line buffer.
    if (line.length > inputLimit || Buffer.byteLength(line) > inputLimit) throw new Error('Canonical record exceeds the binary row codec');
    const fields = parseCanonicalRow(line, config.inputFieldEncoding);
    if (config.inputFieldEncoding === 'json-string-v1' && fields.length !== config.fieldCount + 1) throw new Error('Canonical encoded field count differs from the binary contract');
    const tab = line.indexOf('\t'), id = tab === -1 ? line : line.slice(0, tab);
    config.idRegex.lastIndex = 0;
    if (!config.idRegex.test(id)) continue;
    if (fields.length > config.fieldCount + 1) throw new Error('Canonical row has undeclared fields');
    if (previousId !== undefined && compareKeys(previousId, id) > 0) throw new Error('Paged binary input is not sorted');
    const record = encodeRecord(fields, config);
    if (record.length > maximum) throw new Error('Binary row exceeds maxDataBytes');
    if (used && (used + record.length > maximum || blockRecords >= recordLimit)) await flush();
    let draft = drafts.at(-1);
    if (!draft || draft.id !== id || draft.count >= 4096) {
      draft = { id, offset: used, length: 0, count: 0, fences: [] }; drafts.push(draft);
    }
    let fence = draft.fences.at(-1);
    if (!fence || fence[2] >= RECORD_FENCE_COUNT) { fence = [used, 0, 0]; draft.fences.push(fence); }
    bytes.set(record, used); used += record.length; draft.length += record.length; draft.count++;
    fence[1] += record.length; fence[2]++; records = addCounts(records, 1); blockRecords++; previousId = id;
    progress.update(records);
  }
  await flush(); await finishId();
  const root: PagedBinaryRoot = { format: PAGED_BINARY_MAGIC, version: 1, idLength: config.idLength,
    fieldCount: config.fieldCount, width: config.fieldLengthBytes ?? 2, records, ids: identifiers, index: await ids.finish() };
  const indexBytes = new TextEncoder().encode(PAGED_BINARY_MAGIC + JSON.stringify(root));
  const idx = await putImmutable(sink, indexBytes, 'binary-root');
  progress.finish();
  return { idx, root, recordCount: records, dataObjects };
}
