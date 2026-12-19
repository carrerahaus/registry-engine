import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';

/** Observe errors from open through close, including failures between writes.
 * Preserve the affected file for diagnosis/rebuild; never advance on ENOSPC.
 */
export function shardWriter(file: string) {
  const stream = createWriteStream(file);
  const completion = finished(stream);
  void completion.catch(() => {});
  return {
    async write(bytes: Uint8Array) {
      if (stream.errored) throw stream.errored;
      if (!stream.write(bytes)) await once(stream, 'drain');
    },
    async finish() { stream.end(); await completion; },
    async close() { stream.destroy(); await completion.catch(() => {}); },
  };
}
