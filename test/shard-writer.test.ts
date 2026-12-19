import { describe, expect, it } from 'vitest';
import { shardWriter } from '../src/build/shard-writer.js';

describe('shard file errors', () => {
  it.skipIf(process.platform !== 'linux')('rejects ENOSPC without an unhandled event or waiting forever for drain', async () => {
    const writer = shardWriter('/dev/full');
    try {
      await expect((async () => { await writer.write(Buffer.alloc(64 * 1024)); await writer.finish(); })()).rejects.toMatchObject({ code: 'ENOSPC' });
    } finally { await writer.close(); }
  });
  it('rejects failed opens even if the stream error arrives before the first write', async () => {
    const writer = shardWriter('/this-directory-does-not-exist/data.bin');
    try {
      await new Promise(resolve => setTimeout(resolve, 5));
      await expect(writer.write(Buffer.from('data'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await writer.close(); }
  });
});
