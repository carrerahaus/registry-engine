import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSearchIndex, type SearchBuildConfig } from '../src/build/search-index';

async function build(rows: string[], config: SearchBuildConfig) {
  const root=mkdtempSync(join(tmpdir(),'search-posting-format-'));
  try {
    const input=join(root,'input.tsv');writeFileSync(input,rows.join('\n')+'\n');
    const result=await buildSearchIndex(input,root,'synthetic',config,rows.length);
    return {magic:readFileSync(result.idxPath).toString('ascii',0,4),data:readFileSync(result.shardPaths[0])};
  } finally {rmSync(root,{recursive:true,force:true});}
}
it.each([false,true])('preserves alphanumeric IDs and names with empty status through V3 (external sort=%s)',async external=>{
  const config:SearchBuildConfig={searchFieldIndex:0,idRegex:/^[A-Z]\d{3}$/,postingFormat:'v3'};
  if(external)config.sortPairs=async function*(pairs){const rows=[];for await(const row of pairs)rows.push(row);yield* rows.sort();};
  const result=await build(['A001\tCafé','B002\tCafé'],config);
  expect(result.magic).toBe('LSR3');expect(result.data.length).toBe(256);
  for(const [index,id]of ['A001','B002'].entries()){
    const entry=result.data.subarray(index*128,(index+1)*128);
    expect(entry.subarray(1,1+entry[0]).toString('utf8')).toBe(id);
    expect(entry.subarray(27,27+entry[26]).toString('utf8')).toBe('Café');
    expect(entry[107]).toBe(0);
  }
});
it('preserves historical default selection and actual status values',async()=>{
  const base={searchFieldIndex:0,idRegex:/^\d+$/};
  expect((await build(['1\tAlpha'],base)).magic).toBe('LSRX');
  const inline=await build(['1\tAlpha\tACTIVE'],{...base,statusFieldIndex:1});
  expect(inline.magic).toBe('LSR3');expect(inline.data.subarray(108,114).toString()).toBe('ACTIVE');
  expect((await build(['1\tAlpha\tACTIVE'],{...base,statusFieldIndex:1,postingFormat:'v1'})).magic).toBe('LSRX');
});
it('rejects unsupported runtime codec choices before publishing artifacts',async()=>{
  await expect(build(['1\tAlpha'],{searchFieldIndex:0,idRegex:/^\d+$/,postingFormat:'v2' as 'v3'})).rejects.toThrow('Unsupported search posting format');
});
