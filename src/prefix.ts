/**
 * Encode a fixed-length ID prefix into the u32 stored in LIDX.
 *
 * Plain base36 prefixes retain their historical numeric value, so every index
 * built before this codec remains readable. Prefixes containing another
 * single-byte identifier character (for example `&` or `Ñ` in Mexican RFCs)
 * are placed deterministically in the unused portion of the u32 range.
 * Builders must sort index entries by this encoded value and reject collisions.
 */
export function encodeIndexPrefix(prefix: string): number {
  if (!prefix) throw new Error('Index prefix cannot be empty');

  const legacyLimit = 36 ** prefix.length;
  if (!Number.isSafeInteger(legacyLimit) || legacyLimit > 0x1_0000_0000) {
    throw new Error(`Prefix length ${prefix.length} cannot be represented in the LIDX u32 codec`);
  }

  if (/^[0-9A-Z]+$/i.test(prefix)) {
    return Number.parseInt(prefix, 36);
  }

  const available = 0x1_0000_0000 - legacyLimit;
  if (available <= 0) throw new Error(`No LIDX space remains for non-base36 prefix ${prefix}`);

  // FNV-1a over the same low-byte character representation used by binary IDs.
  let hash = 0x811c9dc5;
  for (let index = 0; index < prefix.length; index++) {
    hash ^= prefix.charCodeAt(index) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return legacyLimit + (hash % available);
}
