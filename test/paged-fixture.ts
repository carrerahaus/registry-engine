import { createHash } from 'node:crypto';
import type { ImmutableSink } from '../src/build/paged-tree.js';
import type { Storage } from '../src/storage.js';

/** Test backend deliberately copies every accepted view: builders may reuse it. */
export class MemoryObjects implements Storage {
  objects = new Map<string, Uint8Array>();
  kinds = new Map<string, string>();
  reads: Array<{ key: string; range?: { offset: number; length: number } }> = [];
  writes: Array<{ hash: string; bytes: number; kind: string }> = [];
  root?: string;
  sink: ImmutableSink = async (ref, bytes, kind) => {
    if (createHash('sha256').update(bytes).digest('hex') !== ref.hash || bytes.length !== ref.bytes) throw new Error('Invalid sink bytes');
    this.objects.set(`shards/${ref.hash}`, bytes.slice());
    this.kinds.set(`shards/${ref.hash}`, kind); this.writes.push({ ...ref, kind });
    if (kind === 'binary-root') this.root = ref.hash;
  };
  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    this.reads.push({ key, range: options?.range });
    const bytes = this.objects.get(key.endsWith('.idx') && this.root ? `shards/${this.root}` : key);
    if (!bytes) return null;
    const selected = options?.range ? bytes.slice(options.range.offset, options.range.offset + options.range.length) : bytes.slice();
    return { arrayBuffer: async () => Uint8Array.from(selected).buffer };
  }
}

export async function* rows(lines: Iterable<string>) { yield* lines; }
