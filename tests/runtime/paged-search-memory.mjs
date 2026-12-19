import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {getHeapStatistics} from 'node:v8';
import {buildPagedSearchIndex} from '../../dist/build/paged-search.js';
import {decodeRecord} from '../../dist/binary-record.js';
import {pagedSearchSource,searchTermKey} from '../../dist/paged-search.js';

const reports=[];
for(const mode of ['distinct','common']){
  const started=performance.now();
  const count=mode==='distinct'?2_200_000:100_000;
  const source=pagedSearchSource('synthetic'),objects={},dataHash=createHash('sha256');
  let inputBytes=0,received=0,maximumDataBytes=0,maximumMetadataBytes=0;
  const token=n=>mode==='distinct'?`term${String(n).padStart(7,'0')}`:'common';
  const padding='x'.repeat(mode==='distinct'?512:16384);
  async function* rows(){for(let n=0;n<count;n++){
    const row=`${20000000000+n}\t${token(n)}\tACTIVO\t${padding}`;
    inputBytes+=Buffer.byteLength(row)+1;yield row;
  }}
  const output=await buildPagedSearchIndex(rows(),async(ref,bytes,kind)=>{
    assert.equal(bytes.length,ref.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),ref.hash);
    objects[kind]=(objects[kind]??0)+1;
    if(kind!=='binary-data'){
      maximumMetadataBytes=Math.max(maximumMetadataBytes,bytes.length);assert(bytes.length<=65536);return;
    }
    maximumDataBytes=Math.max(maximumDataBytes,bytes.length);assert(bytes.length<=1024**2);dataHash.update(ref.hash);
    let offset=0;
    while(offset<bytes.length){
      const record=decodeRecord(bytes,offset,source,2,true);assert(record);
      assert.equal(record.id,searchTermKey(token(received)));
      assert.equal(record.fields.document_id,String(20000000000+received));
      assert.equal(record.fields.name,token(received));assert.equal(record.fields.status,'ACTIVO');
      offset+=record.size;received++;
    }
    assert.equal(offset,bytes.length);
    // The sink has consumed/verified this view and keeps no payload or key list.
    await Promise.resolve();
  },{idLength:11,idRegex:/^\d{11}$/,searchFieldIndex:0,statusFieldIndex:1,
    sortPairs:async function*(pairs){yield*pairs;},
    binary:{maxDataBytes:1024**2,maxRecordsPerObject:mode==='common'?256:4096}},count);
  assert.equal(received,count);assert.equal(output.postings,count);assert.equal(output.terms,mode==='distinct'?count:1);
  if(mode==='common')assert(objects['binary-data']>256);
  reports.push({mode,inputBytes,received,objects,maximumDataBytes,maximumMetadataBytes,dataDigest:dataHash.digest('hex'),output,elapsedMs:Math.round(performance.now()-started)});
}
const heapLimitBytes=getHeapStatistics().heap_size_limit,maxRssBytes=process.resourceUsage().maxRSS*1024;
assert(heapLimitBytes<64*1024**2);
assert(maxRssBytes<192*1024**2,`Paged search RSS exceeds allowance: ${maxRssBytes}`);
for(const report of reports)assert(report.inputBytes>4*maxRssBytes);
console.log(JSON.stringify({verified:true,heapLimitBytes,maxRssBytes,reports,
  scope:'native emitted-byte/row verification with bounded synthetic sink and known sorted pair input; no complete local input, dictionary, MPHF or output files; not remote stored-graph, external sort, ranking or source/publication acceptance'}));
