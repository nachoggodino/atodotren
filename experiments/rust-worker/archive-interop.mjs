// Cross-runtime contract against the pinned PR #40 implementation.
// Only temporary paths and an in-memory object store; no R2/Neon credentials.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp,mkdir,readFile,readdir,rename,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const reference=resolve(process.argv[2]);
const load=name=>import(pathToFileURL(join(reference,'apps/worker/dist',name+'.js')));
const {ArchiveSpool}=await load('archive-spool');
const {ArchiveUploader}=await load('archive-uploader');
const {collectArchiveObservations}=await load('archive-monitor');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
const root=await mkdtemp(join(tmpdir(),'native-archive-interop-'));
const fixture=join(root,'fixture.json');
const observedAt='2026-12-11T14:01:00.000Z';
const now=Date.parse('2026-12-11T15:05:00Z');
const bytes=Buffer.from([8,127,255]);
const digest=b=>createHash('sha256').update(b).digest('hex');
const url='https://gtfsrt.renfe.com/trip_updates.pb?secret=fixture#fragment';
const capture={op:'capture',kind:'trip_updates',url,observedAt,attempt:2,httpStatus:200,body:[...bytes]};
const failure={op:'capture',kind:'trip_updates',url,observedAt:'2026-12-11T14:02:00.000Z',attempt:1,httpStatus:503,error:'http_5xx'};
async function native(path,commands,maxBytes=64*1024,minFreeBytes=0){
 await writeFile(fixture,JSON.stringify({maxBytes,minFreeBytes,commands}));
 const r=spawnSync(binary,['archive-spool',fixture,'1',path],{
   env:{PATH:process.env.PATH,ATODOTREN_ARCHIVE_AUDIT:'true'},encoding:'utf8',timeout:30000,
 });
 assert.equal(r.status,0,r.error?.message??r.stderr);
 return JSON.parse(r.stdout).result;
}
const tsEvent={source:'gtfs-static',outcome:'success',observedAt:new Date(observedAt),url,httpStatus:200,payload:bytes};
async function metadata(path,id){return JSON.parse(await readFile(join(path,'ready',id,'metadata.json'),'utf8'));}
function untar(bundle){
 const tar=zstdDecompressSync(bundle),members=new Map();
 let offset=0;
 while(offset+512<=tar.length&&tar[offset]){
   const h=tar.subarray(offset,offset+512),name=h.toString('ascii',0,100).replace(/\0.*$/,'');
   const size=parseInt(h.toString('ascii',124,135),8);
   assert.ok(Number.isSafeInteger(size)&&size>=0);
   members.set(name,tar.subarray(offset+512,offset+512+size));
   offset+=512+512*Math.ceil(size/512);
 }
 assert.equal(tar.length-offset,1024);
 return members;
}
try{
 // Shared quota includes allocations by the unchanged TS static producer.
 const shared=join(root,'shared');
 const ts=await ArchiveSpool.open({path:shared,maxBytes:20*1024,minFreeBytes:0});
 try{
   await ts.capture(tsEvent);
   const [id]=await readdir(join(shared,'ready'));
   const [rejected]=await native(shared,[{...capture,expectError:true}],20*1024);
   assert.match(rejected.error,/byte limit/);
   assert.deepEqual(await readdir(join(shared,'ready')),[id]);
   await rename(join(shared,'ready',id),join(shared,'staging',id));
   assert.deepEqual(await native(shared,[{op:'recover',futureMs:180000}],20*1024),[0]);
   assert.deepEqual(await readdir(join(shared,'ready')),[id]);
   assert.equal((await metadata(shared,id)).source,'gtfs-static');
 }finally{ts.close();}
 // Native-written records must also survive the original TS recovery code.
 const reverse=join(root,'reverse');
 const [{id}]=await native(reverse,[capture],20*1024);
 const other=await ArchiveSpool.open({path:reverse,maxBytes:20*1024,minFreeBytes:0});
 try{
   await assert.rejects(other.capture(tsEvent),/byte limit/);
   await rename(join(reverse,'ready',id),join(reverse,'staging',id));
   assert.equal(await other.recover(Date.now()+180000),0);
   assert.deepEqual(await readFile(join(reverse,'ready',id,'payload.bin')),bytes);
   await rename(join(reverse,'ready',id),join(reverse,'staging',id));
   await rm(join(reverse,'staging',id,'metadata.json'));
   assert.deepEqual(await native(reverse,[{op:'recover',futureMs:180000}],20*1024),[1]);
   assert.deepEqual(await readFile(join(reverse,'quarantine',id,'payload.bin')),bytes);
   await other.capture(tsEvent);
 }finally{other.close();}
 // Original TS uploader reads native captures, writes a real tar.zst,
 // verifies the stored object via GET, then acknowledges the original files.
 const shipping=join(root,'shipping');
 const [{id:good},{id:bad}]=await native(shipping,[capture,failure,
   {op:'status',startedAtMs:now-60000,intervals:{trip_updates:30000},committed:{trip_updates:now-1000}}]);
 const m=await metadata(shipping,good);
 assert.deepEqual(m,{schemaVersion:1,source:'trip-updates',observedAt,url:'https://gtfsrt.renfe.com/trip_updates.pb',outcome:'success',httpStatus:200,payloadBytes:3,sha256:digest(bytes),attempt:2});
 assert.deepEqual(await readFile(join(shipping,'ready',good,'payload.bin')),bytes);
 const objects=new Map();
 const store={
   async putIfAbsent(key,path,descriptor){
     const body=await readFile(path);
     assert.equal(body.length,descriptor.size);assert.equal(digest(body),descriptor.sha256);
     if(!objects.has(key))objects.set(key,body);
   },
   async get(key){assert.ok(objects.has(key));return (async function*(){yield objects.get(key);})();}
 };
 const uploader=new ArchiveUploader({spool:shipping,store,settleMs:90000,now:()=>now});
 const uploaded=await uploader.processOne();
 assert.ok(uploaded);assert.match(uploaded.key,/^raw\/renfe\/trip-updates\/2026\/12\/11\/14\//);
 const members=untar(objects.get(uploaded.key));
 assert.deepEqual(members.get(good+'.bin'),bytes);
 const records=members.get('metadata.jsonl').toString().trim().split('\n').map(JSON.parse);
 assert.equal(records.length,2);
 assert.equal(records.find(x=>x.id===good).sha256,digest(bytes));
 assert.deepEqual(records.find(x=>x.id===bad),{...await (async()=>({schemaVersion:1,source:'trip-updates',observedAt:failure.observedAt,url:m.url,outcome:'http-error',httpStatus:503,payloadBytes:0,sha256:null,error:'http_5xx',attempt:1}))(),id:bad,object:null});
 assert.deepEqual(await readdir(join(shipping,'ready')),[]);
 const observations=await collectArchiveObservations(shipping,new Date(now));
 assert.equal(observations.find(x=>x.key==='archive.producer')?.active,false);
 await native(shipping,[{op:'reject',atMs:now}]);
 const rejected=await collectArchiveObservations(shipping,new Date(now));
 assert.equal(rejected.find(x=>x.key==='archive.capture_rejected')?.active,true);
 console.log('NATIVE ARCHIVE ↔ PR #40 QUOTA, RECOVERY, QUARANTINE, STATUS, TAR.ZST AND VERIFIED ACK PARITY OK');
}finally{await rm(root,{recursive:true,force:true});}
