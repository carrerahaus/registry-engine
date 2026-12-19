import { closeIterators } from './close-iterators.js';

export interface SortedMatchOptions<T> {
  key: (primary: T) => string;
  /** Called once per matched distinct (key,value), never for unmatched rows.
   * Awaited before reading another value; callers may stream relation output.
   * Repeated primary keys reuse the count without repeating this callback.
   */
  onMatch?: (primary: T, value: string) => void | Promise<void>;
  maxKeyBytes?: number;
  maxValueBytes?: number;
}
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function detached(value: string, maximum: number): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maximum) throw new Error('Sorted match value exceeds its byte budget');
  const copy = Buffer.from(value).toString('utf8');
  if (copy !== value) throw new Error('Sorted match input contains invalid Unicode');
  return copy;
}

/** Left join with exact distinct counts and streaming secondary values. Input
 * keys and secondary (key,value) pairs must be in UTF-8 byte order. No group
 * array/Set or cumulative key list is retained, even for extreme skew.
 */
export async function* countSortedMatches<T>(primary: AsyncIterable<T>, secondary: AsyncIterable<readonly [string, string]>,
  options: SortedMatchOptions<T>): AsyncGenerator<{ primary: T; count: number }> {
  const keyBytes = options.maxKeyBytes ?? 1024, valueBytes = options.maxValueBytes ?? 1024 ** 2;
  if (![keyBytes, valueBytes].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 1024 ** 2)) throw new Error('Invalid sorted match budgets');
  const left = primary[Symbol.asyncIterator](), right = secondary[Symbol.asyncIterator]();
  let previousKey: string | undefined, previousValue: string | undefined, previousLeft: string | undefined;
  let cachedKey: string | undefined, cachedCount = 0, failure: unknown;
  const nextRight = async () => {
    const next = await right.next();
    if (next.done) return null;
    if (!Array.isArray(next.value) || next.value.length !== 2) throw new Error('Invalid sorted match pair');
    const key = detached(next.value[0], keyBytes), value = detached(next.value[1], valueBytes);
    if (previousKey !== undefined && (compare(previousKey, key) > 0 || previousKey === key && compare(previousValue!, value) > 0)) throw new Error('Secondary pairs are not sorted');
    previousKey = key; previousValue = value;
    return { key, value };
  };
  try {
    let current = await nextRight();
    for (let step = await left.next(); !step.done; step = await left.next()) {
      const key = detached(options.key(step.value), keyBytes);
      if (previousLeft !== undefined && compare(previousLeft, key) > 0) throw new Error('Primary rows are not sorted');
      previousLeft = key;
      if (cachedKey === key) { yield { primary: step.value, count: cachedCount }; continue; }
      while (current && compare(current.key, key) < 0) current = await nextRight();
      let count = 0, lastValue: string | undefined;
      while (current && current.key === key) {
        if (lastValue === undefined || current.value !== lastValue) {
          if (!Number.isSafeInteger(++count)) throw new Error('Sorted match count exceeds its representation');
          await options.onMatch?.(step.value, current.value); lastValue = current.value;
        }
        current = await nextRight();
      }
      cachedKey = key; cachedCount = count;
      yield { primary: step.value, count };
    }
    // Validate unused tails too; a late producer/checksum failure must not be
    // mistaken for successful completion of the joined input.
    while (current) current = await nextRight();
  } catch (error) { failure = error; throw error; }
  finally { await closeIterators([left, right], failure); }
}
