import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPagedSearchIndex} from '../../dist/build.js';

// Reuses esbuild + Miniflare installed in another local project instead of adding
// them as dependencies. Pass that project's package.json path as the argument.
assert.equal(process.platform,'linux');assert(process.argv[2]);
const require=createRequire(path.resolve(process.argv[2]));
const {build}=require('esbuild'),{Miniflare,Log,LogLevel}=require('miniflare');
const objects=new Map(),rows=Array.from({length:800},(_,n)=>`${String(n).padStart(8,'0')}\tCOMMON NIÑO 😀 ${n}\tACTÍVO`);
const output=await buildPagedSearchIndex((async function*(){yield*rows;})(),async(ref,bytes)=>{
  objects.set(`shards/${ref.hash}`,bytes.slice());
},{idLength:8,idRegex:/^\d{8}$/,searchFieldIndex:0,statusFieldIndex:1,
  binary:{maxDataBytes:256,maxRecordsPerObject:2,pageEntries:4},
  sortPairs:async function*(pairs){const values=[];for await(const value of pairs)values.push(value);yield*values.sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));},
},rows.length);
const entry=fileURLToPath(new URL('../../dist/index.js',import.meta.url));
const bundled=await build({stdin:{loader:'js',sourcefile:'paged-search-worker.js',resolveDir:process.cwd(),contents:`
  import {readPagedSearchPostings,resolvePagedSearchTerm,searchByName} from ${JSON.stringify(entry)};
  const output=${JSON.stringify(output)};
  export default {async fetch(request,env){
    const url=new URL(request.url);let reads=0,dataReads=0,maximumRead=0;
    const storage={async get(key,options){reads++;maximumRead=Math.max(maximumRead,options?.range?.length??0);
      if(options?.range?.length>65536)throw new Error('Read bound exceeded');return env.R2_DATA.get(key,options);}};
    try{
      if(url.searchParams.has('rank')) {
        const source={country:'xx',institution:'fixture',dataset:'entities',source:'official',baseName:'native-ranked',cacheGeneration:null,routePath:'',
          primaryId:{name:'id',length:8,regex:/^\\d{8}$/,prefixLength:1},alternateIds:[],fieldNames:['name','status'],searchFieldIndex:0,statusFieldIndex:1,pagedSearch:output};
        return Response.json({results:await searchByName(storage,source,url.searchParams.get('rank')),reads,maximumRead});
      }
      if(url.searchParams.has('prefix'))return Response.json({resolved:await resolvePagedSearchTerm(storage,output,'nin',true),reads,maximumRead});
      const selected=url.searchParams.has('tamper')?{...output,postings:output.postings+1}:output;
      const page=await readPagedSearchPostings(storage,selected,url.searchParams.get('term')??'common',{
        offset:Number(url.searchParams.get('offset')??0),limit:Number(url.searchParams.get('limit')??3)});
      return Response.json({page,reads,maximumRead});
    }catch(error){return Response.json({error:error.message},{status:500});}
  }};
`},bundle:true,platform:'browser',format:'esm',write:false});
let runtime;
try{
  runtime=new Miniflare({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-10-14',log:new Log(LogLevel.ERROR),r2Buckets:['R2_DATA']});
  const bucket=await runtime.getR2Bucket('R2_DATA');for(const[key,bytes]of objects)await bucket.put(key,Uint8Array.from(bytes).buffer);
  let cases=0;
  for(const offset of [0,31,32,255,256,797,799,800]){
    const response=await runtime.dispatchFetch(`http://proof.test/?offset=${offset}`);assert.equal(response.status,200);
    const result=await response.json();assert.equal(result.page.total,rows.length);assert(result.maximumRead<=65536);
    assert.deepEqual(result.page.records,rows.slice(offset,offset+3).map(row=>{const[id,name,status]=row.split('\t');return{id,name,status};}));cases++;
  }
  const prefix=await runtime.dispatchFetch('http://proof.test/?prefix=1');assert.equal(prefix.status,200);
  assert.deepEqual((await prefix.json()).resolved,{terms:[{term:'nino',count:800}],isPrefix:true,totalDf:800});cases++;
  const absent=await runtime.dispatchFetch('http://proof.test/?term=absent');assert.equal(absent.status,200);assert.equal((await absent.json()).page.total,0);cases++;
  for(const query of ['common nino','nin']) {
    const response=await runtime.dispatchFetch('http://proof.test/?rank='+encodeURIComponent(query));assert.equal(response.status,200);
    const result=await response.json();assert.equal(result.results.length,20);assert(result.maximumRead<=65536);
    assert.equal(result.results[0].id,'00000000');assert.equal(result.results[0].name,'COMMON NIÑO 😀 0');cases++;
  }
  for(const query of ['limit=101','tamper=1']){const response=await runtime.dispatchFetch(`http://proof.test/?${query}`);assert.equal(response.status,500);cases++;}
  await bucket.put(`shards/${output.binary.hash}`,'corrupt');
  const corrupt=await runtime.dispatchFetch('http://proof.test/');assert.equal(corrupt.status,500);assert.match((await corrupt.json()).error,/checksum|extent/);cases++;
  console.log(JSON.stringify({verified:true,runtime:'workerd',cases,pagedPostingCuts:true,prefixResolution:true,corruptRootRejected:true,
    ranking:true,scope:'native local R2 bindings and synthetic ranking fixture; no service manifest/offload/promotion integration or remote acceptance'}));
}finally{await runtime?.dispose();}
