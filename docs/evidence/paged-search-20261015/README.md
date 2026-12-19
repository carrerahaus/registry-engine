# Paged search component evidence

All generation, builds and checks ran on one Linux x86-64 machine with Node 22.
This component is opt-in; existing search consumers keep the legacy format.

249 engine tests across 30 files pass. Cases include exact-first prefix
resolution, bounded offset reads, stable term/ID ties, Unicode preview byte
cuts, original-document coverage, repeated IDs across >256 objects, corrupt
stored payloads and independent duplicate-ID rejection. Mutable read arguments,
tree values and constructor budgets are covered. The tree packs by exact
serialized UTF-8 bytes, retaining the same entry/byte codec bounds.

The native Node 22 probe enforces an actual 62,914,560-byte V8 heap and a
192 MiB RSS allowance. It uses a bounded synthetic sink that independently
checks every emitted data row, extent and SHA, retaining no complete output,
dictionary, MPHF or source file. The external pair stream is already ordered;
this is not a remote external-sort or independently stored-graph acceptance.

- 2,200,000 unique terms: 1,196,800,000 source bytes, 538 data objects,
  8,629 metadata pages and a 309-byte root. Every original document ID/name/
  status and normalized padded term matches. No dictionary or MPHF is built.
- One common term / 100,000 documents: 1,641,100,000 source bytes and 391 data
  objects, with four metadata pages and a 294-byte root. The term is split
  across more than 256 objects rather than treated as an indivisible group.
- Combined process maximum RSS after incremental tree-byte accounting:
  92,028,928 bytes. The measured cases took 50,444 and 3,035 ms respectively.
- `native.json` and `before-accounting.json` have identical object counts,
  data digests and final root hashes for both cases. Incremental byte accounting
  changes construction work, not the emitted graph. The earlier run used the
  same developing search builder with the prior common page-sizing algorithm;
  this is not a byte comparison against a published paged-search format.

`npm run test:memory` runs the native memory proof. General ranking, offload
instructions, canonical-to-posting independent fidelity, paged service manifest/
certification and source production acceptance remain to be integrated. Safe
integer accounting and individual row/term/object codec limits still apply;
these generated cases do not prove arbitrary total size or complete source scale.

`workerd.json` records 13 native runtime cases with synthetic local R2 bindings:
posting-page boundaries/tails across physical objects, prefix lookup, missing
terms, excessive page rejection, forged root counts and corrupt-root rejection.
It reuses esbuild/Miniflare already installed in another local project through
an explicit package.json argument; no credentials or tools are downloaded.

```
node tests/runtime/paged-search-worker.mjs /absolute/path/to/project/package.json
```

There is no general ranking/offload integration or cold-latency acceptance here.
The bounded exact-term helper is not an efficient complete driver scan by
repeating 100-row requests; the service/engine ranking integration must provide
an appropriately bounded request context and data-range reuse before activation.
