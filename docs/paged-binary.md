# Paged binary format (LBK1)

This opt-in format makes physical object boundaries independent of prefixes and
identifier groups. It does not enable itself for existing sources. Service code
must supply durable delivery, independent certification, paged candidate
inventory, promotion, and garbage collection before activating it in production.

## Build and ownership

`buildPagedBinary(lines, sink, config)` consumes sorted canonical TSV rows as an
async iterable. The same record encoder is used by the legacy binary builder.
The sink receives `{ hash, bytes }`, a bounded byte view and an artifact kind.
It must durably store and verify those exact bytes before resolving; the builder
then reuses its data buffer. The engine never owns storage credentials or deletes
existing content-addressed objects. A failed build emits no final root. Partial
objects remain in the service-owned candidate namespace for recovery/expiry.

Default data objects are at most 64 MiB; configuration can lower this bound or
raise it up to 256 MiB. No record may cross an object boundary. A physical object
holds at most 65,536 rows, which also bounds its pending per-ID metadata. A
segment holds at most 4,096 consecutive rows of one ID. Several segments may
share a data object; one ID can span arbitrarily many segments/objects within
the supported safe-integer counts. There is no uint8 shard number or global
array of prefix, shard or object descriptors.

From 0.6.1, the shared build observer reports accepted records with an unknown
total for streamed input. Completion is emitted only after durable delivery of
the final root; observer exceptions cannot alter output. Legacy `maxShardBytes`
and `onShardComplete` options are rejected instead of being silently ignored.
Use `maxDataBytes` and the mandatory immutable sink for this layout.

The input contract still limits **one original row** to the existing 65,535-byte
record codec, fixed-length single-byte IDs (at most 128 bytes), and declared
fields. Invalid IDs are skipped as in the legacy builder; oversized rows,
undeclared columns and unsorted valid IDs fail instead of truncating data.
Missing declared fields encode as empty strings. Width 1 and width 2 field
lengths remain supported. Files and groups are not subject to the row limit.

## Immutable graph

- `<baseName>.idx` contains a small root, not a complete index. It is `LBK1`
  followed by UTF-8 JSON describing codec, safe-integer row/ID counts and an
  ordered tree reference. Root extent is at most 64 KiB.
- Immutable objects are addressed as `shards/<sha256>`. Every reference carries
  the hash and exact byte extent. Tree references also carry first/last key,
  total row weight, item count, and tree level.
- An ordered tree leaf holds at most 256 strictly ordered UTF-8 keys. Branches
  hold bounded, ordered, nonoverlapping child references at a uniform depth.
  Every serialized page is at most 64 KiB. The builder keeps one pending page
  per level; maximum depth is 32 and all counts are checked safe integers.
  From 0.6.8, default packing uses the existing 256-entry codec bound instead
  of an earlier 128-entry target. The 64 KiB serialized-byte bound still takes
  precedence; larger entries rotate sooner. Explicit smaller targets remain
  supported. Readers and the stored format are unchanged.
- The ID tree maps an ID to its row count and either one inline data segment or
  a weighted tree of data segments keyed by ordered ordinal. The second tree
  supports seeking by row offset without enumerating earlier segments.
- Each segment carries contiguous byte fences containing at most 32 rows.
  Therefore a lookup reads at most 32 * 65,535 data bytes per physical request,
  independently of the complete group size. Metadata SHA-256 is checked before
  parsing, with a 1 MiB per-reader completed-page cache.

`lookupId`, `lookupIds`, and `lookupIdsPage` dispatch by index magic. Old LIDX
sources retain their reader. `loadIndex` explicitly rejects paged roots because
its public legacy return type cannot describe a paged tree. Use paginated
lookups for bounded responses: the explicit `lookupIds` API still returns every
record and therefore materializes the requested result. The completed root/
legacy-index cache is bounded at 16 MiB and shares no in-flight request I/O.
Callers must use immutable generation-specific cache identities.

## Independent validation

`validatePagedBinary(storage, source, indexRef, callbacks)` fetches stored bytes
independently from builder memory. It verifies root/page hashes, tree summaries,
strict record fields, ID/segment/fence counts, and complete continuous coverage
of every logical physical data object. It hashes data incrementally across
bounded fences and checks the full object's SHA-256. Consecutive identical
content-addressed chunks may be reused without losing repeated original rows.
The scanner shares a 1 MiB sequential read buffer across adjacent IDs/fences;
thousands of tiny ID segments do not trigger thousands of data GETs.

Awaited `onRecord` supports comparison with certified canonical input and shared
text controls. Awaited `onReference` streams object occurrences; it is not a
global deduplicated list. Use bounded external sort to construct a unique
serving inventory. All observations remain provisional until validation returns
successfully. The validator is Node-only; runtime lookup remains Worker-safe.

Tests cover repeated IDs across more than 256 objects, many IDs in one prefix,
several segments inside one object, page tails and every physical cut, Unicode
fields, legacy codecs, counts beyond uint32, callback backpressure, failed
uploads, corrupt/truncated metadata/data, omitted rows, and streamed validation.
Component tests do not establish bounded source downloads, joins, search,
candidate promotion or end-to-end publication.

## Cache generations (0.6.3)

`SourceConfig.cacheGeneration` accepts an immutable SHA-256 identity. Lookup
indexes, search dictionaries, directory pages and posting lists use it in their
bounded cache namespaces. Distinct generations cannot replace each other's
completed data when a slow old read finishes after a newer publication.
`null` disables these shared caches for mutable/direct storage. Omitting the
field preserves the legacy static-source contract; it does not prove freshness.

Lookup/search entry points automatically apply an optional request-scoped
`Storage.resolveSource(source)` adapter before cache access. Existing adapters
can supply both manifest codec overrides and generation identity through this
common contract; individual callers do not need per-source cache invalidation.
Explicit cache clearing removes every generation of the selected base name and
prevents an earlier in-flight legacy index load from refilling the cleared slot.
No request-owned I/O promise is shared between Workers requests.

Callers must bind the identity to all relevant immutable storage references and
their storage namespace. A version label or index hash alone does not identify
changed posting/data objects. API adapters own publication snapshots and bucket
isolation. Legacy reference caches have separate contracts and are not
migrated by this SourceConfig-based mechanism.

## Metadata-only reachability

`walkPagedBinaryReferences(storage, rootRef)` streams every root, index and data
reference through the runtime entry point. It verifies root/page hashes, counts,
segment bounds and continuous metadata coverage with bounded depth and no seen
set. It reads metadata pages of at most 64 KiB and never opens record bodies.
Repeated physical chunks remain repeated observations for an external sorter.

This is a retention/retirement graph reader, not an independent record
certificate. Consumers must finish iteration before accepting its totals and
must check payload presence/extents against their object listing. Keep full
stored-byte certification in the trusted publication gate. A partial iterator,
a missing leaf body or matching metadata hashes cannot certify original rows.
