import { createReadStream } from 'node:fs';
import { TextDecoder } from 'node:util';

/** One pass of canonical newline-free records. Callers reopen a fresh iterator
 * for independent validation or another builder; no payload spool is implied.
 */
export interface Utf8BuildInput { read(): AsyncIterable<Uint8Array> }
export type BuildInput = string | AsyncIterable<string> | Utf8BuildInput;

/** Never allow a Node stream to replace malformed input bytes silently. */
export async function* readUtf8Lines(file: BuildInput, onProcessed?: (bytes: number) => void, maximumLineBytes = 32 * 1024 ** 2): AsyncGenerator<string> {
  if (!Number.isSafeInteger(maximumLineBytes) || maximumLineBytes < 1 || maximumLineBytes > 32 * 1024 ** 2) throw new Error('Invalid TSV record budget');
  if (typeof file !== 'string' && Symbol.asyncIterator in file) {
    let bytes = 0, first = true;
    for await (const value of file) {
      if (typeof value !== 'string' || value.length > maximumLineBytes || Buffer.byteLength(value) > maximumLineBytes) throw new Error('TSV record exceeds its byte budget');
      if (/[\r\n]/.test(value) || !value.isWellFormed()) throw new Error('Streamed TSV records must be newline-free, well-formed Unicode');
      const next = bytes + Buffer.byteLength(value) + 1;
      if (!Number.isSafeInteger(next)) throw new Error('Partition TSV input before byte counts lose precision');
      // Match the file decoder's optional leading UTF-8 BOM behavior.
      yield first && value.startsWith('\ufeff') ? value.slice(1) : value;
      first = false; bytes = next; onProcessed?.(bytes);
    }
    return;
  }
  const decoder = new TextDecoder('utf8', { fatal: true });
  let pending = '';
  let bytes = 0;
  const input = typeof file === 'string' ? createReadStream(file) : file.read();
  for await (const chunk of input) {
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > 8 * 1024 ** 2) throw new Error('TSV input chunk exceeds its byte budget');
    pending += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end);
      if (Buffer.byteLength(line) > maximumLineBytes) throw new Error('TSV record exceeds its byte budget');
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      pending = pending.slice(end + 1);
    }
    if (Buffer.byteLength(pending) > maximumLineBytes) throw new Error('TSV record exceeds its byte budget');
    bytes += chunk.length;
    if (!Number.isSafeInteger(bytes)) throw new Error('Partition TSV input before byte counts lose precision');
    // Exclude the unfinished record; callbacks follow consumer processing.
    onProcessed?.(Math.max(0, bytes - Buffer.byteLength(pending)));
  }
  pending += decoder.decode();
  if (Buffer.byteLength(pending) > maximumLineBytes) throw new Error('TSV record exceeds its byte budget');
  if (pending) yield pending.endsWith('\r') ? pending.slice(0, -1) : pending;
  onProcessed?.(bytes);
}
