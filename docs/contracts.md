# Engine contracts and format notes

Detailed behavioural contracts for builders, readers and storage adapters.
See also [paged binary (LBK1)](paged-binary.md) and [paged search](paged-search.md).

## Build inputs (Node only)

`buildBinaryFiles`, `buildSearchIndex` and `buildReferenceObject` accept the
existing sorted TSV path, a `BuildInput` async iterable of sorted newline-free
Unicode records, or a `Utf8BuildInput` with a reopenable `read()` byte stream.
Each builder consumes its input once. Open a fresh iterator for
independent validation or another builder; the engine does not cache or spool
the complete input. Stream records have the same byte budget as file records,
reject lone UTF-16 surrogates and embedded CR/LF, and follow the file reader's
optional initial BOM behavior. Stream progress reports measured logical UTF-8
bytes, including one LF per record for record iterators, with an unknown total.
Byte inputs use the same strict UTF-8/LF parser as files and admit at most 8 MiB
per producer chunk; complete malformed/truncated UTF-8 fails before successful EOF.

Build configs optionally select `inputFieldEncoding: 'json-string-v1'` (0.6.13).
Use `formatCanonicalRow([id, ...fields], 'json-string-v1')` to keep the first
identifier literal and encode each subsequent field as a JSON string. Physical
records remain sortable TSV, while literal TAB/CR/LF, quotes, backslashes and
Unicode survive decoding. `parseCanonicalRow` is shared by binary, search,
paged and reference builders; search also protects its temporary posting pairs.
Decoded UTF-8 fields and binary records retain their existing size limits.
Malformed/non-string JSON, lone surrogates, unsupported codecs and declared
field-count mismatches are rejected. Plain TSV remains the default and does not
interpret backslashes. Reference JSON-string input preserves complete field
strings; its legacy plain input still trims boundaries. Reference duplicate
reconciliation compares unambiguous encoded tuples in the selected mode.

The transport does not certify source fidelity or approve control characters.
Import preflight, independent original-input comparison and sitemap readers must
decode this same transport before inspecting field values. Runtime binary formats
and response fields are unchanged; input encoding is a build-only choice.

`sortPairs` can connect streamed tokenization to an external sorter without a
canonical or pair file. Without that callback, search retains its legacy pair
file/sort path. Existing shard delivery callbacks remain awaited. These input
contracts do not change the legacy binary/search format limits, binary index
arrays, reference-table budgets or publication requirements. `buildPagedBinary`
continues to accept streamed records through its separate immutable sink.

From 0.6.8, the legacy search builder writes dictionary entries incrementally
under stream backpressure instead of retaining all terms and allocating the
complete dictionary in RAM. It publishes the index header through an atomic
rename only after all posting deliveries succeed, removing its pending index
on failure. This still creates a complete local dictionary file; it does not
provide a paged search format. Its uint8 shard and uint32 offset/count limits
remain explicit. Invalid count/budget settings fail before consuming input.

The opt-in `buildPagedSearchIndex` instead emits posting records through the
existing immutable LBK1 graph: no local dictionary, MPHF or output path. It
requires an external pair sorter and exact canonical-document coverage.
`validatePagedSearch` independently scans stored graph bytes and document IDs;
`readPagedSearchPostings` reads 1–100 records for an exact normalized term.
`resolvePagedSearchTerm` preserves exact-first final-token autocomplete through
bounded metadata key ranges. See [paged search](paged-search.md) for the
contract and remaining activation requirements. These APIs do
not automatically switch existing search, offload or publication consumers.

Version 0.6.11 lets `searchByName` consume an approved `SourceConfig.pagedSearch`
descriptor supplied by the same storage snapshot as the canonical binary. It
shares legacy token selection and ranking, streams and coalesces bounded posting
reads, retains the 50,000-row driver budget and hydrates canonical records for
non-inline indexes. Legacy client byte-range instructions do not describe this
graph and fail explicitly; use ranked search. See the activation limits below.

Small reference builds may set `duplicatePolicy: 'max-values'` to reconcile an
unsorted projected input without an external sort. It keeps the greatest trimmed
value row in UTF-8 byte order per code, then writes code keys in byte order.
This matches canonical code/full-row presorting followed by last wins; default
`last` retains existing behavior. Winner state still has the existing 8 MiB,
100,000-code and 64-field budgets. It is not a paged large-reference format.

## Paged binary builds (opt in)

`buildPagedBinary` and `validatePagedBinary` in the `/build` entry support strict
physical object limits even when one prefix or ID exceeds that limit. The
service supplies a durable immutable sink; indexes and record lists are paged.
The ordinary lookup APIs read both old LIDX and new LBK1 indexes. See
[format, bounds and activation requirements](paged-binary.md). Source
downloads, joins, search and publication gates require separate integration.

## Sparse search directories (0.5.17)

`buildSearchDirectory(indexPath)` (`/build` entry, Node only) derives a
`LSD1` sidecar: 4-byte magic, uint32 stride (2048), the original 16-byte search
header, then one 22-byte first-term fence per dictionary page. Postings and the
original V1/V2/V3 dictionary remain unchanged. Adapters can implement optional
`Storage.getSearchDirectory(key)` and bind the sidecar to the immutable dictionary
hash. Without it, the engine keeps its existing paged binary search. With it, a
cold token resolves via one small directory read and one 64 KiB page read, plus
posting reads. Retained fences are capped at 1 MiB; dictionary pages at 8 MiB.
## Exact identifier ranges and history pages

An optional `Storage.getLookupDirectory(indexKey, prefixRange)` returns an LIP1
sidecar for oversized binary prefix groups. Storage must bind its key to both
the immutable LIDX hash and the referenced binary shard hash. Readers validate
the original shard/offset/length, field codec, sorted identifiers and continuous
coverage before selecting a range; they also verify returned record IDs and
complete range lengths. Missing sidecars retain the legacy prefix scan.

`lookupIds()` still returns all original records. `lookupIdsPage(storage, source,
id, { offset, limit })` returns `{ records, total, offset, nextOffset }`. A sidecar
lets pages read only the intersecting 64-record blocks; without one, correctness
is preserved by scanning the original prefix. The Node-only
`buildLookupDirectory()` derives these boundaries without decoding fields, with
a 64 KiB read window and a 2 MiB output limit. A too-large directory is omitted.
The host application owns sidecar publication, immutable keys and bounded byte caching.

## Bounded external sorting (0.5.32)

`boundedSort(lines, store, options)` sorts newline-free records using bounded
memory chunks and binary compaction of durable runs. `SortRunStore` implements
streaming `write`, `read` and `remove`; the host application owns storage credentials, checksum
verification, chunk size, leases and cleanup. Store writes must confirm the
complete replacement before returning. Only then can input runs be removed.
Run handles must stay constant in size; the sort retains logarithmically many
handles, never one descriptor per row or physical object. Input failures,
consumer cancellation and storage failures clean up owned completed runs.

The optional `SearchBuildConfig.sortPairs` streams token pairs through this
service-supplied sorter into the existing V1/V3 posting builder. It must preserve
GNU sort's stable term/identifier uniqueness contract. Without the callback,
the existing GNU sort path remains available. Progress from streams uses
`total: null` when the total is unknown; no percentage is fabricated.

This does not remove the binary prefix/search term boundary restriction,
32-bit format counters, complete dictionary/prefix metadata, or upstream local
TSVs and joins. A bounded sorter alone does not certify a multi-terabyte import.
Shard writes now observe open/write/close errors continuously, including ENOSPC,
and stop without opening another shard or creating the final index.

## Reference snapshot contract (0.6.5)

`loadReference` caches completed tables only when the storage adapter supplies
`getSourceCacheGeneration(name)`: a SHA-256-shaped token binding the complete
immutable manifest and backend. Missing/null generation reads the mutable legacy
object anew. In-flight I/O is never shared between requests. Completed tables use
an LRU with a 16 MiB accounting budget and at most 128 entries; clearing prevents
older in-flight work from repopulating it. Callers cannot mutate cached fields or
rows through the returned table.

The existing small-codebook format admits at most 8 MiB of JSON, 100,000 rows and
64 distinct fields. Writer and reader reject overflow or malformed rows rather
than truncate. The writer consumes bounded fatal UTF-8 lines and admits each row
before growing its retained dictionary; duplicates still use the last row.
`StorageObject.byteLength` optionally permits reader admission before allocation.
Larger reference datasets require a paged layout; this release does not add one
or establish full-source production acceptance.

## Retiring fields

`SourceConfig.retiredFields` names historical field slots to omit from lookup
results. Keep `fieldNames` in physical order: deleting a middle slot would
misinterpret historical artifacts. `publicFieldNames(source)` derives the public
contract and `projectSourceRecord(source, record)` applies the same policy to
already decoded evidence. Both prefix and paged record readers enforce retirement.
This does not erase stored bytes. Ingestion must write empty retired slots and
reject nonempty ones before publication. Search display/status fields require
rebuilding their derived indexes before retirement; callers must disallow that
configuration until those indexes are migrated.

Search caches use the `Storage.getSourceCacheGeneration` capability, whose identity
must include the backing store and complete manifest. Missing identity disables
shared mutable caching. Source-specific cache clearing also removes its keyed
generations.
