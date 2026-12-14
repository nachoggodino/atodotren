import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
const output=resolve('rust-http-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
async function sample(v,file,tag){
 const time=join(output,tag+'.time'),args=[binary,v==='rust-attempts'?'acquire-attempts':'acquire',file,'1'];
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
  const ok=attempts=>({ok:true,status:200,attempts,responseBytes:4,body:[1,2,3,4]});
  const fail=(code,attempts,status)=>({ok:false,code,attempts,...(status===undefined?{}:{status})});
  const edge=[ok(1),fail('http_4xx',1,404),fail('http_5xx',2,503),ok(2),
   ...Array.from({length:3},()=>fail('response_too_large',1,200)),ok(1),fail('timeout',2),ok(2)];
  const data=[];
  for(const [name,reqs] of [['edge',requests],['throughput',throughput]]){
   const file=join(output,name+'.json');writeFileSync(file,JSON.stringify({timeoutMs:150,requests:reqs}));
   const expected=name==='edge'?edge:Array.from({length:reqs.length},()=>ok(1));
   for(let i=0;i<3;i++){
    counts.clear();
    const {result,...m}=await sample('rust',file,name+'-'+i+'-rust');
    assert.deepEqual(result,expected,name+' acquisition contract');
    if(name==='throughput')assert.equal(counts.get('/ok'),reqs.length);
    else for(const [index,request] of reqs.entries())assert.equal(counts.get(new URL(request.url).pathname),expected[index].attempts);
    data.push({name,v:'rust',...m});
   }
   console.log('HTTP ACQUISITION CONTRACT OK '+name);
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
  assert.equal(observed.length,edge.length);
  for(const [i,row] of observed.entries()){
   assert.deepEqual(row.outcome,edge[i]);
   assert.equal(row.attempts.length,row.outcome.attempts);
   assert.deepEqual(row.attempts.map(a=>[a.httpStatus,a.error,a.body]),expected[i]);
   assert.deepEqual(row.attempts.map(a=>a.attempt),Array.from({length:row.attempts.length},(_,n)=>n+1));
   assert.ok(row.attempts.every(a=>Number.isFinite(Date.parse(a.observedAt))));
   assert.equal(counts.get(new URL(requests[i].url).pathname),row.attempts.length);
  }
  console.log('ARCHIVE HTTP ATTEMPT OBSERVATION OK: success, retry, error, decoded HTTP compression and exact body');
  const lines=['# Native HTTP acquisition (loopback fixture)','','| Scenario | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---|---:|---:|---:|'];
  for(const name of ['edge','throughput'])for(const v of ['rust']){const xs=data.filter(x=>x.name===name&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[name,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
await report();
