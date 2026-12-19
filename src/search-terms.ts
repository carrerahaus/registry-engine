/** Shared legacy/paged autocomplete admission and selection. Dictionary
 * transports supply ordered entries, never an entire dictionary array. */
export const MAX_PREFIX_TERMS = 20;
export const MAX_PREFIX_SCAN = 5000;
export interface SearchTermWeight { term: string; count: number }
export async function resolveSearchToken<T extends SearchTermWeight>(ordered: AsyncIterable<T>, token: string, isLast: boolean) {
  const candidates: T[] = [];
  for await (const entry of ordered) {
    if (!entry.term.startsWith(token)) break;
    if (!candidates.length && entry.term === token && (!isLast || token.length >= 4 && entry.count >= 100)) {
      return { entries: [entry], isPrefix: false, totalDf: entry.count };
    }
    candidates.push(entry);
    if (candidates.length === MAX_PREFIX_SCAN) break;
  }
  if (candidates.length > MAX_PREFIX_TERMS) {
    candidates.sort((a, b) => b.count - a.count); candidates.length = MAX_PREFIX_TERMS;
  }
  return { entries: candidates,
    isPrefix: candidates.length > 1 || candidates.length === 1 && candidates[0].term !== token,
    totalDf: candidates.reduce((sum, entry) => sum + entry.count, 0) };
}
