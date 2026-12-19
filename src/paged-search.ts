import type { SourceConfig } from './source-config.js';
import type { Storage } from './storage.js';
import { assertContentRef, PagedTreeReader, safeCount, type ContentRef, TREE_PAGE_BYTES } from './paged-tree.js';
import { parsePagedBinaryRoot, readPagedBinary, iteratePagedBinaryRecords } from './paged-binary.js';
import { resolveSearchToken, MAX_PREFIX_SCAN } from './search-terms.js';

export const PAGED_SEARCH_FORMAT = 'search-paged-v1';
export const SEARCH_TERM_LENGTH = 22;
export const SEARCH_POSTING_FIELDS = ['document_id', 'name', 'status'] as const;
export interface PagedSearchOutput {
  format: typeof PAGED_SEARCH_FORMAT;
  binary: ContentRef;
  totalDocs: number;
  postings: number;
  terms: number;
  idLength: number;
  /** False retains the legacy V1 requirement to hydrate canonical records. */
  inline: boolean;
}
export function assertPagedSearchOutput(value: unknown): asserts value is PagedSearchOutput {
  const output = value as PagedSearchOutput;
  if (!output || output.format !== PAGED_SEARCH_FORMAT || typeof output.inline !== 'boolean'
    || !Number.isInteger(output.idLength) || output.idLength < 1 || output.idLength > 128
    || Object.keys(output).some(key => !['format', 'binary', 'totalDocs', 'postings', 'terms', 'idLength', 'inline'].includes(key))) throw new Error('Invalid paged search output');
  assertContentRef(output.binary, TREE_PAGE_BYTES);
  safeCount(output.totalDocs, true); safeCount(output.postings, true); safeCount(output.terms, true);
  if (output.postings < output.terms || (output.terms===0)!==(output.postings===0) || output.postings > 0 && output.totalDocs === 0) throw new Error('Invalid paged search counts');
}
export function searchTermKey(term: string): string {
  if (typeof term !== 'string' || !/^[a-z0-9]{2,22}$/.test(term)) throw new Error('Invalid normalized search term');
  return term.padEnd(SEARCH_TERM_LENGTH, ' ');
}
export function searchTermFromKey(key: string): string {
  if (typeof key !== 'string' || key.length !== SEARCH_TERM_LENGTH || !/^[a-z0-9]{2,22} *$/.test(key)) throw new Error('Invalid paged search term key');
  return key.trimEnd();
}
/** Reuse the existing paged binary codec, graph validator and GC walker. */
export function pagedSearchSource(baseName: string): SourceConfig {
  return {country:'',institution:'',dataset:'',source:baseName,baseName,routePath:'',
    primaryId:{name:'term',length:SEARCH_TERM_LENGTH,regex:/^[a-z0-9]{2,22} *$/,prefixLength:1},
    alternateIds:[],fieldNames:SEARCH_POSTING_FIELDS,searchFieldIndex:1,hasSearch:false};
}

/** Exact normalized-term page only. General ranking/prefix resolution remains
 * a separate consumer; this never materializes a complete posting group.
 */
export async function loadPagedSearchRoot(storage: Storage, output: PagedSearchOutput) {
  assertPagedSearchOutput(output);
  output = {...output,binary:{hash:output.binary.hash,bytes:output.binary.bytes}};
  const object = await storage.get(`shards/${output.binary.hash}`,{range:{offset:0,length:output.binary.bytes}});
  if (!object) throw new Error('Paged search root unavailable');
  const bytes = await object.arrayBuffer();
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  if (bytes.byteLength !== output.binary.bytes || digest !== output.binary.hash) throw new Error('Paged search root checksum or extent mismatch');
  const root = parsePagedBinaryRoot(new Uint8Array(bytes));
  if (root.idLength !== SEARCH_TERM_LENGTH || root.fieldCount !== SEARCH_POSTING_FIELDS.length || root.width !== 2
    || root.records !== output.postings || root.ids !== output.terms) throw new Error('Paged search root codec or count mismatch');
  return root;
}
export async function readPagedSearchPostings(storage: Storage, output: PagedSearchOutput, term: string,
  page: {offset:number;limit:number}) {
  assertPagedSearchOutput(output);
  safeCount(page.offset, true); safeCount(page.limit);
  if (page.limit > 100) throw new Error('Paged search reads require a limit from 1 to 100');
  const key = searchTermKey(term);
  // Snapshot every mutable argument before the first await.
  output = {...output,binary:{hash:output.binary.hash,bytes:output.binary.bytes}}; page = {...page};
  const root = await loadPagedSearchRoot(storage,output);
  const result = await readPagedBinary(storage,pagedSearchSource('paged-search'),root,key,page);
  return {...result,records:result.records.map(record=>searchPosting(record,output.idLength))};
}

function searchPosting(record: Record<string, string>, idLength: number) {
  if(record.document_id.length!==idLength||!/^[\x00-\x7f]+$/.test(record.document_id)
    ||new TextEncoder().encode(record.name).length>80||new TextEncoder().encode(record.status).length>20)throw new Error('Paged search posting violates its codec');
  return {id:record.document_id,name:record.name,status:record.status};
}

/** One query pins one root. Dictionary selection uses the same autocomplete
 * policy as legacy search; posting cursors do not restart 100-row lookups. */
export async function openPagedSearchReader(storage: Storage, input: PagedSearchOutput) {
  assertPagedSearchOutput(input);
  const output = { ...input, binary: { ...input.binary } }, root = await loadPagedSearchRoot(storage, input);
  const dictionary = new PagedTreeReader(storage);
  async function* terms(token: string) {
    if (token.length > SEARCH_TERM_LENGTH) return;
    let lower = searchTermKey(token), remaining = MAX_PREFIX_SCAN;
    while (remaining) {
      const limit = Math.min(256, remaining);
      let count = 0, last: string | undefined;
      for await (const entry of dictionary.range(root.index, { gte: lower, lt: token + '{', limit })) {
        count++; remaining--; last = entry.key;
        yield { term: searchTermFromKey(entry.key), count: entry.weight };
      }
      if (count < limit || !last) return;
      lower = last + '\0';
    }
  }
  return {
    inline: output.inline, totalDocs: output.totalDocs, idLength: output.idLength,
    resolve: (token: string, isLast: boolean) => resolveSearchToken(terms(token), token, isLast),
    postings(term: string, limit: number) {
      const records = iteratePagedBinaryRecords(storage, pagedSearchSource('paged-search'), root, searchTermKey(term), limit, dictionary);
      return (async function* () {
        let previous: string | undefined;
        for await (const record of records) {
          const posting = searchPosting(record, output.idLength);
          if (previous !== undefined && posting.id <= previous) throw new Error('Paged search postings are not unique and ordered');
          previous = posting.id; yield posting;
        }
      })();
    },
  };
}

/** Preserve legacy exact-first autocomplete: expand only an absent final
 * token of at least three characters, and retain at most 20 matching terms.
 */
export async function resolvePagedSearchTerm(storage:Storage,output:PagedSearchOutput,token:string,isLastToken:boolean){
  const key=searchTermKey(token);
  const root=await loadPagedSearchRoot(storage,output),reader=new PagedTreeReader(storage);
  const exact=await reader.find(root.index,key);
  if(exact)return {terms:[{term:token,count:exact.weight}],isPrefix:false,totalDf:exact.weight};
  const terms:Array<{term:string;count:number}>=[];
  let totalDf=0;
  if(isLastToken&&token.length>=3){
    for await(const entry of reader.range(root.index,{gte:key,lt:token+'{',limit:20})){
      const term=searchTermFromKey(entry.key);
      if(!term.startsWith(token))throw new Error('Paged search prefix range mismatch');
      totalDf+=entry.weight;safeCount(totalDf);terms.push({term,count:entry.weight});
    }
  }
  return {terms,isPrefix:terms.length>0,totalDf};
}
