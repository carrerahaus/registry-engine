# Paged search posting graphs

This opt-in component reuses the LBK1 codec, immutable sink, stored-byte scanner
and graph traversal. Existing search consumers retain their old format until
the service wires the complete new producer, ranking/offload, certification,
manifest, retention and serving contracts. It is not source/publication approval.

## Build

`buildPagedSearchIndex(input, sink, config, totalDocs)` consumes the same sorted
canonical input contract as existing builders. A mandatory external sorter
consumes generated pairs and emits stable UTF-8 term/ID order. No local input,
dictionary, MPHF, pair or output file is created by this builder. The service
owns remote sort spill, immutable delivery and input retention/recovery.

The engine independently checks sorted order, retains the first term/ID tie
and verifies complete original-document consumption against `totalDocs` before
emitting a final root. It closes producer and sorter iterators on success and
failure, propagating cleanup failures. Invalid IDs are skipped as in legacy
tokenization; every accepted document must match the fixed single-byte ID
length (1–128). Canonical records retain the existing 65,535-byte-plus-ID bound.

Normalization, stopwords, the 22-byte term cap and Unicode-safe 80/20-byte
inline name/status previews preserve legacy pair semantics. A normalized ASCII
term is right-padded with spaces to a collision-free 22-byte ordered key.
Posting fields are `document_id`, `name`, `status`. The shared paged binary
builder splits repeated terms across any number of data objects and paged
record lists. Tiny-ID/term metadata is also paged; no complete key list is kept.

The bounded descriptor has `format: search-paged-v1`, LBK1 `binary` reference,
exact safe-integer document/posting/term counts, original ID length and an
`inline` flag. Absent status configuration preserves the V1 requirement to
hydrate canonical records; a posting preview must not replace that result.
The new graph has no uint8 shard or uint32 dictionary/posting-offset fields.
Safe-integer row/byte accounting and individual row/object bounds still apply.

## Independent reads and validation

`validatePagedSearch` verifies the stored root codec/counts, complete immutable
metadata/data graph, exact physical SHA/coverage, strict text decoding, original
document ID contract, per-term strictly ordered unique IDs and preview bounds.
Its callbacks are awaited and provisional. Canonical token/field fidelity and
the original document total additionally require the service's retained input;
all-stopword documents intentionally emit no posting. The graph alone cannot
prove that independent source relationship.

`readPagedSearchPostings` requires an explicit page of 1–100 records, snapshots
all admitted mutable arguments before asynchronous reads and seeks to offset
by metadata weights. An absent/out-of-range term reads no record bodies.
It never materializes the complete term group. Immutable root identity must
come from the service's approved, generation-pinned manifest.

`resolvePagedSearchTerm` returns an exact match first. Only an absent final
token of at least three characters expands to at most 20 prefix terms.
`PagedTreeReader.range` seeks ordered key ranges while skipping unrelated
subtrees, returns at most 256 entries and retains the existing bounded cache
and metadata depth. Prefix resolution reads no record bodies or dictionary.

Version 0.6.11 adds `searchByName` support when the storage adapter resolves an
approved, generation-pinned `SourceConfig.pagedSearch` descriptor. Its autocomplete
policy is shared with legacy search: inspect at most 5,000 matching dictionary
terms, retain the 20 greatest document frequencies, and preserve the legacy
exact-term shortcut. This is the ranked query policy; the smaller exact-first
`resolvePagedSearchTerm` component API above retains its original contract.

One query loads one immutable search root. Dictionary scans continue in pages
of at most 256 entries. Posting cursors coalesce adjacent fences into at most
1 MiB per read (an individual generic binary fence retains its existing
32-row/2,097,120-byte bound); one shared metadata reader avoids one cache per
prefix expansion. No complete dictionary or posting-group array is loaded.
Inline multi-token searches stream at most 50,000 driver rows, check remaining
tokens against inline names and retain only the best 20 matches. Single-token
queries retain the legacy first-30-candidate policy. Non-inline searches use
sorted streamed intersection and hydrate up to 30 canonical records before
ranking, preserving complete fields. Failure and early stop close every cursor.

Legacy `resolveQuery`/`getPostingData` byte-range instruction protocols cannot
describe this graph. They return an explicit unavailable-mode error rather than
interpreting a paged root as an old dictionary. The service's ranked search
offload adapter, approved API source resolution and source publication gates
still require integration and acceptance.
Do not activate a source until all those consumers and independent fidelity
controls are integrated and verified.

## Common metadata packing

`PagedTreeBuilder` accounts serialized bytes incrementally instead of serializing
the entire growing page for every appended value. It serializes/owns each value
once for admission, then serializes each complete page for delivery. The exact
256-entry/64 KiB codec limits and stored bytes are preserved. Copying admitted
budgets and normalized values prevents later caller mutations from invalidating
the byte accounting. This mechanism is shared by binary/search/control trees.
Version 0.6.10 accounts a pending child summary without constructing a parent
that may never be needed. A complete leaf/tree root remains valid even when
its hypothetical parent would exceed the configured byte/depth cap. Actual
emitted parents still pass the same strict codec and byte checks. Regressions
cover both a valid escaped-key root and an unrepresentable actual parent.

Regressions cover prefix/exact lookup, Unicode cuts, stable duplicates,
empty/all-stopword inputs, mutable arguments, group cuts beyond 256 objects,
malformed/reordered/partial input, failed delivery, stored corruption and strict
independent duplicate-ID rejection. The native probe checks every emitted data
row for 2.2 million distinct terms and 100,000 postings of one common term under
an actual 60 MiB V8 heap. Its bounded synthetic sink retains no objects; it is
not a real remote stored-graph or complete-source acceptance proof.
