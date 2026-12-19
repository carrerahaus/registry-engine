/** Preserve complete code points when building bounded search previews. */
export function utf8Prefix(value: string, maximumBytes: number): Buffer {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) throw new Error('Invalid UTF-8 byte limit');
  // Encoding an unpaired surrogate silently replaces it. Reject that loss first.
  for (const point of value) {
    const code = point.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) throw new Error('Unpaired Unicode surrogate');
  }
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maximumBytes) return bytes;
  let end = maximumBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}
