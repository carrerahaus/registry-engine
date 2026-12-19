import type { SourceConfig } from '../source-config.js';
import type { Storage } from '../storage.js';
import { assertPagedSearchOutput, loadPagedSearchRoot, pagedSearchSource, searchTermFromKey, type PagedSearchOutput } from '../paged-search.js';
import { compareKeys } from '../paged-tree.js';
import { validatePagedBinary, type PagedBinaryValidationOptions } from './validate-paged-binary.js';

/** Independent complete stored-byte scan, not a producer receipt. Canonical
 * token/field fidelity and the total document count still require the service's
 * independently certified input; empty/all-stopword documents have no posting.
 */
export async function validatePagedSearch(storage: Storage, output: PagedSearchOutput,
  source: Pick<SourceConfig,'baseName'|'primaryId'>, options: Omit<PagedBinaryValidationOptions,'onRecord'> & {
    onPosting?: (posting:{term:string;id:string;name:string;status:string})=>Promise<void>;
  }={}){
  assertPagedSearchOutput(output);
  if(output.idLength!==source.primaryId.length)throw new Error('Paged search source identifier codec mismatch');
  output={...output,binary:{...output.binary}};
  const regex=new RegExp(source.primaryId.regex),name=source.baseName;
  const onPosting=options.onPosting,onReference=options.onReference;
  await loadPagedSearchRoot(storage,output);
  let previousTerm:string|undefined,previousId:string|undefined;
  const result=await validatePagedBinary(storage,pagedSearchSource(name),output.binary,{onReference,
    onRecord:async record=>{
      const term=searchTermFromKey(record.term),id=record.document_id;
      regex.lastIndex=0;
      if(id.length!==output.idLength||Buffer.byteLength(id)!==id.length||!regex.test(id)
        ||Buffer.byteLength(record.name)>80||Buffer.byteLength(record.status)>20
        ||!output.inline&&record.status!=='')throw new Error('Stored search posting violates its source codec');
      if(term===previousTerm&&compareKeys(previousId!,id)>=0)throw new Error('Stored search document IDs are unordered or duplicated');
      previousTerm=term;previousId=id;
      await onPosting?.({term,id,name:record.name,status:record.status});
    }});
  if(result.records!==output.postings||result.ids!==output.terms)throw new Error('Stored search totals differ from its output');
  return result;
}
