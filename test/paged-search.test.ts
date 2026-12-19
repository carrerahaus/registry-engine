import { describe, expect, it } from 'vitest';
import { buildPagedSearchIndex, validatePagedSearch } from '../src/build.js';
import { readPagedSearchPostings, resolvePagedSearchTerm, searchTermKey, searchTermFromKey, type PagedSearchOutput } from '../src/paged-search.js';
import { buildPagedBinary } from '../src/build/paged-binary.js';
import { MemoryObjects, rows } from './paged-fixture.js';

// Only tiny correctness fixtures collect pairs; production supplies boundedSort.
const sortPairs=async function*(pairs:AsyncIterable<string>){const all=[];for await(const pair of pairs)all.push(pair);
  yield* all.map((line,index)=>({line,index})).sort((a,b)=>{
    const x=a.line.split('\t'),y=b.line.split('\t');return Buffer.compare(Buffer.from(x[0]),Buffer.from(y[0]))||Buffer.compare(Buffer.from(x[1]),Buffer.from(y[1]))||a.index-b.index;
  }).map(item=>item.line);};
const config={searchFieldIndex:0,statusFieldIndex:1,idRegex:/^\d{8}$/,idLength:8,sortPairs,
  binary:{maxDataBytes:256,maxRecordsPerObject:3,pageEntries:3,pageBytes:4096}};
const source={baseName:'synthetic',primaryId:{name:'id',length:8,regex:/^\d{8}$/,prefixLength:1}};

describe('paged search postings without dictionaries or MPHFs',()=>{
  it('resolves exact-first prefixes through bounded metadata ranges without reading record bodies',async()=>{
    const store=new MemoryObjects(),input=Array.from({length:40},(_,n)=>`${String(n).padStart(8,'0')}\tABCD${String(n).padStart(2,'0')}\tA`);
    input.push('00000100\tABCD\tA');
    const output=await buildPagedSearchIndex(rows(input),store.sink,config,input.length);
    store.reads=[];
    expect(await resolvePagedSearchTerm(store,output,'abcd',true)).toEqual({terms:[{term:'abcd',count:1}],isPrefix:false,totalDf:1});
    const prefix=await resolvePagedSearchTerm(store,output,'abc',true);
    expect(prefix.terms).toHaveLength(20);expect(prefix.totalDf).toBe(20);expect(prefix.isPrefix).toBe(true);
    expect((await resolvePagedSearchTerm(store,output,'abc',false)).terms).toEqual([]);
    expect((await resolvePagedSearchTerm(store,output,'ab',true)).terms).toEqual([]);
    expect(store.reads.some(read=>store.kinds.get(read.key)==='binary-data')).toBe(false);
  });

  it('preserves exact tokenization, stable pair dedup, Unicode byte cuts and complete stored-byte checks',async()=>{
    const store=new MemoryObjects();
    const input=['00000002\tMETÁLICAS HOLDING\tACTÍVO','00000001\tMETÁLICAS GRUPO\tBAJA','00000001\tMETÁLICAS SECOND\tCONFLICT','00000003\tDE LA\tACTIVO'];
    const output=await buildPagedSearchIndex(rows(input),store.sink,config,input.length);
    expect(output).toMatchObject({totalDocs:4,postings:5,terms:4,inline:true});
    const seen:unknown[]=[];
    const scan=await validatePagedSearch(store,output,source,{onPosting:async row=>{await Promise.resolve();seen.push(row);}});
    expect(scan.records).toBe(output.postings);
    expect(seen).toContainEqual({term:'metalicas',id:'00000001',name:'METÁLICAS GRUPO',status:'BAJA'});
    const page=await readPagedSearchPostings(store,output,'metalicas',{offset:0,limit:100});
    expect(page.total).toBe(2);expect(page.records.map(row=>row.id)).toEqual(['00000001','00000002']);
    expect(page.records[0].name).toBe('METÁLICAS GRUPO');
    const changed={...output,postings:output.postings+1};
    await expect(validatePagedSearch(store,changed,source)).rejects.toThrow('codec or count');
    const data=store.writes.find(write=>write.kind==='binary-data')!;
    store.objects.get(`shards/${data.hash}`)![data.bytes-1]^=1;
    await expect(validatePagedSearch(store,output,source)).rejects.toThrow();
  });

  it('splits one common term across more than 256 physical objects and seeks page tails',async()=>{
    const store=new MemoryObjects(),count=800;
    const input=Array.from({length:count},(_,n)=>`${String(n).padStart(8,'0')}\tCOMMON\tACTIVO`);
    const output=await buildPagedSearchIndex(rows(input),store.sink,config,count);
    expect(store.writes.filter(write=>write.kind==='binary-data').length).toBeGreaterThan(256);
    expect(await validatePagedSearch(store,output,source)).toMatchObject({records:count,ids:1});
    store.reads=[];
    const tail=await readPagedSearchPostings(store,output,'common',{offset:795,limit:100});
    expect(tail).toMatchObject({total:count,nextOffset:null});
    expect(tail.records.map(row=>row.id)).toEqual(input.slice(795).map(line=>line.split('\t')[0]));
    expect(store.reads.filter(read=>store.kinds.get(read.key)==='binary-data').length).toBe(2);
    store.reads=[];
    expect((await readPagedSearchPostings(store,output,'common',{offset:900,limit:10})).records).toEqual([]);
    expect(store.reads.some(read=>store.kinds.get(read.key)==='binary-data')).toBe(false);
  });

  it.each([{input:[]},{input:['00000001\tDE LA\tACTIVO']}])('supports zero postings with exact input coverage: %j',async({input})=>{
    const store=new MemoryObjects(),output=await buildPagedSearchIndex(rows(input),store.sink,config,input.length);
    expect(output).toMatchObject({postings:0,terms:0,totalDocs:input.length});
    expect(await validatePagedSearch(store,output,source)).toMatchObject({records:0,ids:0});
    expect((await readPagedSearchPostings(store,output,'missing',{offset:0,limit:1})).total).toBe(0);
  });

  it('keeps V1 hydration semantics explicit and resets stateful identifier regexes',async()=>{
    const store=new MemoryObjects(),input=['00000001\tALFA\tA','00000002\tBETA\tB','00000003\tGAMA\tC'];
    const output=await buildPagedSearchIndex(rows(input),store.sink,{...config,statusFieldIndex:undefined,idRegex:/^\d{8}$/g},3);
    expect(output.inline).toBe(false);expect(output.postings).toBe(3);
    const seen:unknown[]=[];await validatePagedSearch(store,output,source,{onPosting:async row=>{seen.push(row);}});
    expect(seen).toContainEqual({term:'beta',id:'00000002',name:'BETA',status:''});
  });

  it.each(['wrong-total','unconsumed','unordered','input-error','sink-error'] as const)('fails closed and closes its original input on %s',async kind=>{
    const store=new MemoryObjects();let closed=false,opened=false;
    const input=async function*(){opened=true;try{yield '00000001\tALFA\tA';yield '00000002\tBETA\tB';if(kind==='input-error')throw new Error('original input error');}finally{closed=true;}};
    const sorter=kind==='unconsumed'?async function*(_pairs:AsyncIterable<string>){yield 'alfa\t00000001\tALFA\tA';}
      :kind==='unordered'?async function*(pairs:AsyncIterable<string>){const list=[];for await(const pair of pairs)list.push(pair);yield*list.reverse();}:sortPairs;
    const sink=kind==='sink-error'?async()=>{throw new Error('original sink error');}:store.sink;
    await expect(buildPagedSearchIndex(input(),sink,{...config,sortPairs:sorter},kind==='wrong-total'?3:2)).rejects.toThrow();
    if(opened)expect(closed).toBe(true);
    expect(store.writes.some(write=>write.kind==='binary-root')).toBe(false);
  });

  it('validates bounds and every mutable read argument before asynchronous storage',async()=>{
    const store=new MemoryObjects(),built=await buildPagedSearchIndex(rows(['00000001\tALFA\tA']),store.sink,config,1);
    store.reads=[];
    await expect(readPagedSearchPostings(store,built,'alfa',{offset:0,limit:101})).rejects.toThrow('1 to 100');expect(store.reads).toEqual([]);
    let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
    const storage={get:async(...args:Parameters<MemoryObjects['get']>)=>{await wait;return store.get(...args);}};
    const output=structuredClone(built),page={offset:0,limit:1};
    const result=readPagedSearchPostings(storage,output,'alfa',page);
    output.binary.hash='f'.repeat(64);output.idLength=128;output.postings=0;page.offset=100;page.limit=100;
    release();expect((await result).records[0].id).toBe('00000001');
  });

  it('rejects stored duplicate document IDs independently of the producer',async()=>{
    const store=new MemoryObjects(),built=await buildPagedBinary(rows([
      `${searchTermKey('alfa')}\t00000001\tALFA\tA`,`${searchTermKey('alfa')}\t00000001\tALFA\tA`,
    ]),store.sink,{...config.binary,idLength:22,idRegex:/^[a-z0-9]{2,22} *$/,fieldCount:3,fieldLengthBytes:2});
    const output:PagedSearchOutput={format:'search-paged-v1',binary:built.idx,totalDocs:2,postings:2,terms:1,idLength:8,inline:true};
    await expect(validatePagedSearch(store,output,source)).rejects.toThrow('unordered or duplicated');
  });

  it('round-trips prefix-related keys without collisions and rejects invalid tokens',()=>{
    for(const term of ['ab','abc','a1','123','abcdefghijklmnopqrstuv'])expect(searchTermFromKey(searchTermKey(term))).toBe(term);
    expect(searchTermKey('ab')<searchTermKey('abc')).toBe(true);
    for(const term of ['a','UPPER','with space','éx','x'.repeat(23)])expect(()=>searchTermKey(term)).toThrow();
  });
});
