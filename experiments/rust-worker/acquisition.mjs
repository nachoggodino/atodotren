import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { acquireFeed } from '../../packages/gtfs-realtime/dist/acquisition.js';
const output=resolve('rust-http-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
async function ts(f){
 const out=[];
 for(const spec of f.requests){
  const signal=spec.aborted?AbortSignal.abort():undefined;
  try{
   const r=await acquireFeed({kind:'trip_updates',url:spec.url,enabled:true},{timeoutMs:f.timeoutMs,maxResponseBytes:spec.maxBytes,signal,sleep:async()=>{}});
   out.push({ok:true,status:r.status,attempts:r.attempts,responseBytes:r.responseBytes,body:[...r.body]});
  }catch(e){out.push({ok:false,code:e.code,attempts:e.attempts,...(e.status===undefined?{}:{status:e.status})});}
 }
 return out;
}
async function sample(v,file,tag){
 const time=join(output,tag+'.time'),args=v==='rust'||v==='rust-attempts'?[binary,v==='rust-attempts'?'acquire-attempts':'acquire',file,'1']:[process.execPath,process.argv[1],'child',file];
 const r=await new Promise((resolve,reject)=>{
  const child=spawn('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args]);
  const stdout=[],stderr=[];
  child.stdout.on('data',d=>stdout.push(d));child.stderr.on('data',d=>stderr.push(d));child.on('error',reject);
  child.on('close',status=>resolve({status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()}));
 });
 assert.equal(r.status,0,r.stderr);
 const {result,workMs}=JSON.parse(r.stdout),[u,s,rss]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
 return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024};
}
async function report(){
 mkdirSync(output,{recursive:true});
 const counts=new Map();
 const server=createServer((req,res)=>{
  const path=req.url,n=(counts.get(path)??0)+1;counts.set(path,n);
  assert.match(req.headers.accept,/application\/x-protobuf/);
  if(path==='/404'){res.writeHead(404).end();return}
  if(path==='/503'||(path==='/retry'&&n===1)){res.writeHead(503).end();return}
  if(path==='/large-header'){res.writeHead(200,{'Content-Length':4096}).end(Buffer.alloc(4096));return}
  if(path==='/large-stream'){res.writeHead(200);res.write(Buffer.alloc(512));res.end(Buffer.alloc(512));return}
  if(path==='/gzip-large'){res.writeHead(200,{'Content-Encoding':'gzip'}).end(gzipSync(Buffer.alloc(4096)));return}
  if(path==='/gzip'){res.writeHead(200,{'Content-Encoding':'gzip'}).end(gzipSync(Buffer.from([1,2,3,4])));return}
  if(path==='/timeout'){setTimeout(()=>{if(!res.destroyed)res.end('late')},1000);return}
  if(path==='/reset'&&n===1){req.socket.destroy();return}
  res.end(Buffer.from([1,2,3,4]));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const base='http://127.0.0.1:'+server.address().port;
  const requests=['/ok','/404','/503','/retry','/large-header','/large-stream','/gzip-large','/gzip','/timeout','/reset'].map(path=>({url:base+path,maxBytes:256}));
  // Normal throughput sample includes a reused HTTP client, not one client per poll.
  const throughput=Array.from({length:120},()=>({url:base+'/ok',maxBytes:256}));
  const data=[];
  for(const [name,reqs] of [['edge',requests],['throughput',throughput]]){
   const file=join(output,name+'.json');writeFileSync(file,JSON.stringify({timeoutMs:150,requests:reqs}));
   let expected;
   for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
    counts.clear();
    const {result,...m}=await sample(v,file,name+'-'+i+'-'+v);
    if(expected===undefined)expected=result;
    assert.deepEqual(result,expected,name+' acquisition parity '+v);
    if(name==='edge'){
     assert.equal(result[1].code,'http_4xx');assert.equal(result[2].attempts,2);assert.equal(result[3].ok,true);
     assert.equal(result[4].code,'response_too_large');assert.equal(result[5].code,'response_too_large');assert.equal(result[6].code,'response_too_large');
     assert.deepEqual(result[7].body,[1,2,3,4]);assert.equal(result[8].code,'timeout');assert.equal(result[9].ok,true);
    }
    data.push({name,v,...m});
   }
   console.log('HTTP ACQUISITION PARITY OK '+name);
  }
  // This is the native archive observation boundary. Every actual request,
  // including failed retries, is observed once without changing poll outcome.
  counts.clear();
  const file=join(output,'edge.json');
  const {result:observed}=await sample('rust-attempts',file,'archive-attempts');
  const expected=[
   [[200,null,[1,2,3,4]]],[[404,'http_4xx',null]],[[503,'http_5xx',null],[503,'http_5xx',null]],
   [[503,'http_5xx',null],[200,null,[1,2,3,4]]],
   [[200,'response_too_large',null]],[[200,'response_too_large',null]],[[200,'response_too_large',null]],
   [[200,null,[1,2,3,4]]],[[null,'timeout',null],[null,'timeout',null]],
   [[null,'network_error',null],[200,null,[1,2,3,4]]]
  ];
  for(const [i,row] of observed.entries()){
   assert.equal(row.attempts.length,row.outcome.attempts);
   assert.deepEqual(row.attempts.map(a=>[a.httpStatus,a.error,a.body]),expected[i]);
   assert.deepEqual(row.attempts.map(a=>a.attempt),Array.from({length:row.attempts.length},(_,n)=>n+1));
   assert.ok(row.attempts.every(a=>Number.isFinite(Date.parse(a.observedAt))));
   assert.equal(counts.get(new URL(requests[i].url).pathname),row.attempts.length);
  }
  console.log('ARCHIVE HTTP ATTEMPT OBSERVATION OK: success, retry, error, decoded HTTP compression and exact body');
  const lines=['# Native HTTP acquisition (loopback fixture)','','| Scenario | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---|---:|---:|---:|'];
  for(const name of ['edge','throughput'])for(const v of ['ts','rust']){const xs=data.filter(x=>x.name===name&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[name,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
if(process.argv[2]==='child'){
 const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await ts(f);console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else await report();
