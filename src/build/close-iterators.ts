/** Close every input even when a sibling throws synchronously on return. */
export async function closeIterators(inputs: readonly AsyncIterator<unknown>[], failure?: unknown): Promise<void> {
  const closed = await Promise.allSettled(inputs.map(input => Promise.resolve().then(() => input.return?.())));
  const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (errors.length) throw new AggregateError(failure === undefined ? errors : [failure, ...errors], 'Build iterator cleanup failed');
}
