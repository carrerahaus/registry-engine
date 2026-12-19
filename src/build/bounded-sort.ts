/** External sort with bounded chunks and online binary compaction. A store
 * owns durable runs and must stream them without materializing a complete run.
 * At most log2(chunks)+2 handles and two input rows are live during merging.
 */
import { closeIterators } from './close-iterators.js';
export interface SortRunStore<Run> {
  write(lines: AsyncIterable<string>): Promise<Run>;
  read(run: Run): AsyncIterable<string>;
  remove(run: Run): Promise<void>;
}
export interface BoundedSortOptions {
  /** Approximate decoded chunk budget, including string/Buffer/array overhead. */
  memoryBytes?: number;
  maxLineBytes?: number;
  /** Must be a total ordering; equal keys retain input order. */
  compare?: (a: string, b: string) => number;
  unique?: boolean;
}
const utf8Compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
async function* rows(values: string[]) { yield* values; }

async function* merge<Run>(store: SortRunStore<Run>, left: Run, right: Run,
  compare: (a: string, b: string) => number): AsyncGenerator<string> {
  const a = store.read(left)[Symbol.asyncIterator](), b = store.read(right)[Symbol.asyncIterator]();
  let failure: unknown;
  try {
    let x = await a.next(), y = await b.next();
    while (!x.done || !y.done) {
      if (y.done || !x.done && compare(x.value, y.value) <= 0) { yield x.value!; x = await a.next(); }
      else { yield y.value; y = await b.next(); }
    }
  } catch (error) { failure = error; throw error; }
  finally { await closeIterators([a, b], failure); }
}

export async function* boundedSort<Run>(input: AsyncIterable<string>, store: SortRunStore<Run>,
  options: BoundedSortOptions = {}): AsyncGenerator<string> {
  const memoryBytes = options.memoryBytes ?? 32 * 1024 ** 2;
  const maxLineBytes = options.maxLineBytes ?? Math.min(1024 ** 2, Math.floor((memoryBytes - 128) / 3));
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 512 || !Number.isSafeInteger(maxLineBytes)
    || maxLineBytes < 1 || maxLineBytes * 3 + 128 > memoryBytes) throw new Error('Invalid bounded sort budget');
  const compare = options.compare ?? utf8Compare;
  const live = new Set<Run>(), levels: Array<Run | undefined> = [];
  let primary: unknown;
  const write = async (lines: AsyncIterable<string>): Promise<Run> => {
    const run = await store.write(lines); live.add(run); return run;
  };
  const remove = async (run: Run) => { await store.remove(run); live.delete(run); };
  const combine = async (left: Run, right: Run) => {
    const combined = await write(merge(store, left, right, compare));
    // Only discard inputs after the store has confirmed the complete new run.
    await remove(left); await remove(right); return combined;
  };
  const compact = async (run: Run) => {
    let level = 0;
    while (levels[level] !== undefined) {
      const left = levels[level]!; levels[level] = undefined;
      run = await combine(left, run); level++;
    }
    levels[level] = run;
  };
  try {
    let chunk: string[] = [], used = 0;
    for await (const line of input) {
      if (typeof line !== 'string' || line.includes('\n') || line.includes('\r')) throw new Error('Sort records must be single lines');
      const bytes = Buffer.byteLength(line);
      if (bytes > maxLineBytes) throw new Error('Sort record exceeds maxLineBytes');
      const cost = bytes * 3 + 128;
      if (chunk.length && used + cost > memoryBytes) {
        chunk.sort(compare); await compact(await write(rows(chunk))); chunk = []; used = 0;
      }
      // A short substring/rope may retain a much larger producer allocation.
      // Own the bytes being charged to this bounded chunk instead.
      const owned = Buffer.from(line).toString('utf8');
      if (owned !== line) throw new Error('Sort record contains invalid Unicode');
      chunk.push(owned); used += cost;
    }
    if (chunk.length) { chunk.sort(compare); await compact(await write(rows(chunk))); chunk = []; }
    // Higher levels contain older input. Preserve stable ties across all runs.
    let result: Run | undefined;
    for (let i = levels.length - 1; i >= 0; i--) {
      const run = levels[i];
      if (run !== undefined) result = result === undefined ? run : await combine(result, run);
    }
    if (result === undefined) return;
    let previous: string | undefined;
    for await (const line of store.read(result)) {
      if (!options.unique || previous === undefined || compare(previous, line) !== 0) yield line;
      previous = line;
    }
  } catch (error) { primary = error; throw error; }
  finally {
    const cleanup = await Promise.allSettled([...live].map(run => store.remove(run)));
    const errors = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(primary === undefined ? errors : [primary, ...errors], 'Sort cleanup failed');
  }
}
