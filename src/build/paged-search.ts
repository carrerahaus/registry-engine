import { buildPagedBinary, type PagedBinaryBuildConfig } from './paged-binary.js';
import { generateSearchPairs, type SearchBuildConfig } from './search-index.js';
import { readUtf8Lines, type BuildInput } from './read-utf8-lines.js';
import type { ImmutableSink } from './paged-tree.js';
import { addCounts, compareKeys, safeCount } from '../paged-tree.js';
import { assertPagedSearchOutput, PAGED_SEARCH_FORMAT, searchTermKey, SEARCH_TERM_LENGTH, type PagedSearchOutput } from '../paged-search.js';
import { parseCanonicalRow, formatCanonicalRow, canonicalTransportBudget } from './canonical-row.js';

export interface PagedSearchBuildConfig extends Pick<SearchBuildConfig,'searchFieldIndex'|'statusFieldIndex'|'idRegex'|'onProgress'|'inputFieldEncoding'> {
  idLength: number;
  /** Mandatory bounded external sorter. Stable term/ID ties retain the first
   * input row; the builder independently checks order and deduplicates ties. */
  sortPairs: NonNullable<SearchBuildConfig['sortPairs']>;
  binary?: Pick<PagedBinaryBuildConfig,'maxDataBytes'|'maxRecordsPerObject'|'pageBytes'|'pageEntries'>;
}

/** No dictionary, MPHF, per-term array or local output file. The service owns
 * the external sorter, immutable sink, retained inputs and final publication.
 */
export async function buildPagedSearchIndex(input: BuildInput, sink: ImmutableSink, config: PagedSearchBuildConfig,
  totalDocs: number): Promise<PagedSearchOutput> {
  safeCount(totalDocs,true);
  if (!Number.isInteger(config.idLength) || config.idLength<1 || config.idLength>128
    || !Number.isInteger(config.searchFieldIndex) || config.searchFieldIndex<0
    || config.statusFieldIndex!==undefined && (!Number.isInteger(config.statusFieldIndex)||config.statusFieldIndex<0)
    || typeof config.sortPairs!=='function' || !(config.idRegex instanceof RegExp)) throw new Error('Invalid paged search build contract');
  config={...config,idRegex:new RegExp(config.idRegex),binary:{...config.binary}};
  const inline=config.statusFieldIndex!==undefined;
  const inputLimit=canonicalTransportBudget(65535+128,config.inputFieldEncoding);
  let documents=0, complete=false;
  async function* pairs(){
    yield* generateSearchPairs(input,{...config,statusFieldIndex:config.statusFieldIndex??-1},id=>{
      if(id.length!==config.idLength||Buffer.byteLength(id)!==id.length)throw new Error('Paged search document violates its identifier codec');
      documents=addCounts(documents,1);
    },inputLimit);
    complete=true;
  }
  const produced=pairs(), ordered=config.sortPairs(produced)[Symbol.asyncIterator]();
  const sorted={ [Symbol.asyncIterator]:()=>ordered };
  async function* postings(){
    let previousTerm:string|undefined,previousId:string|undefined;
    for await(const line of readUtf8Lines(sorted,undefined,1024)){
      const tab=line.indexOf('\t');
      const fields=tab<0?[]:[line.slice(0,tab),...parseCanonicalRow(line.slice(tab+1),config.inputFieldEncoding)];
      if(fields.length!==4)throw new Error('Invalid paged search pair');
      const [term,id,name,status]=fields;
      const key=searchTermKey(term);
      config.idRegex.lastIndex=0;
      if(id.length!==config.idLength||!config.idRegex.test(id)||Buffer.byteLength(id)!==id.length
        ||Buffer.byteLength(name)>80||Buffer.byteLength(status)>20)throw new Error('Paged search pair violates its codec');
      if(previousTerm!==undefined){
        const order=compareKeys(previousTerm,term),idOrder=compareKeys(previousId!,id);
        if(order>0||order===0&&idOrder>0)throw new Error('Paged search pairs are not ordered');
        if(order===0&&idOrder===0)continue;
      }
      previousTerm=term;previousId=id;
      yield config.inputFieldEncoding==='json-string-v1'?formatCanonicalRow([key,id,name,status],config.inputFieldEncoding):[key,id,name,status].join('\t');
    }
    if(!complete||documents!==totalDocs)throw new Error('Paged search document coverage mismatch');
  }
  let failure:unknown;
  try {
    const result=await buildPagedBinary(postings(),sink,{...config.binary,idLength:SEARCH_TERM_LENGTH,
      idRegex:/^[a-z0-9]{2,22} *$/,fieldCount:3,fieldLengthBytes:2,onProgress:config.onProgress,inputFieldEncoding:config.inputFieldEncoding});
    const output:PagedSearchOutput={format:PAGED_SEARCH_FORMAT,binary:result.idx,totalDocs,postings:result.recordCount,
      terms:result.root.ids,idLength:config.idLength,inline};
    assertPagedSearchOutput(output);return output;
  } catch(error){failure=error;throw error;}
  finally{
    const results=await Promise.allSettled([ordered.return?.(),produced.return(undefined)]);
    const failures=results.filter((result):result is PromiseRejectedResult=>result.status==='rejected').map(result=>result.reason);
    if(failures.length)throw new AggregateError([...(failure===undefined?[]:[failure]),...failures],'Paged search input cleanup failed');
  }
}
