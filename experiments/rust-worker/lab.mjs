import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client } from 'pg';
import { decodeFeed, normalizeFeed, protobufTypes, OutageSpool } from '../../packages/gtfs-realtime/dist/index.js';
import { serviceInstantSeconds } from '../../packages/gtfs-realtime/dist/service-date.js';
import { emptyStop, applyStopEvidence, applyCancellation } from '../../packages/canonical-journeys/dist/reducer.js';
const output=resolve('rust-lab-report'), binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const [mode,phase,path,repeatArg,variant,dbPath]=process.argv.slice(2);
const date='2026-12-10', epoch=Date.parse(date+'T09:00:00Z');
function stable(v){
  if(v===null||typeof v!=='object')return JSON.stringify(v);
  if(Array.isArray(v))return '['+v.map(stable).join(',')+']';
  return '{'+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';
}
const hash=v=>createHash('sha256').update(stable(v)).digest('hex');
function pipelineFixture(dir,n){
  const candidates=Array.from({length:n},(_,i)=>({feedVersionId:'1',versionPosition:'active',tripId:'10TRIP-'+i,routeId:'10R-'+i%12,serviceId:'svc',firstTimeSeconds:36000+(i%4)*60,lineId:'1',branchId:'1',servicePatternId:'1',serviceDates:['2026-12-09',date,'2026-12-11'],stops:[1,2,3].map(seq=>({stopSequence:seq,stopId:'10STOP-'+seq,stationId:String(seq),arrivalSeconds:36000+(i%4)*60+seq*60}))}));
  const feeds=[];
  for(let cycle=0;cycle<6;cycle++){
    const timestamp=epoch/1000+cycle*30;
    const entity=candidates.map((c,i)=>({id:'entity-'+i,tripUpdate:{trip:{tripId:c.tripId,routeId:c.routeId,...(i%7===0?{}:{startDate:'20261210'}),...(i%17===0?{scheduleRelationship:3}:{})},timestamp,stopTimeUpdate:[1,2,3].map(seq=>({stopSequence:seq,stopId:'10STOP-'+seq,...(seq===2&&i%13===0?{scheduleRelationship:1}:{arrival:{delay:(i+cycle)%120-20}})}))}}));
    const file='feed-'+cycle+'.pb';
    writeFileSync(join(dir,file),protobufTypes.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0',timestamp},entity}).finish());
    feeds.push({file,capturedAt:new Date(timestamp*1000).toISOString()});
  }
  return {candidates,feeds,instants:[['2026-03-29',9000],['2026-10-25',9000],['2026-12-10',93600],['2026-03-28',97200],['2026-10-24',97200]]};
}
function reduceFixture(n){
  const journeys=[];
  for(let i=0;i<n;i++){
    const stops=Array.from({length:6},(_,j)=>[j+1,epoch+j*60000]),evidence=[];
    function add(seq,classification,t,arrivalTime,arrivalDelay,stopRelationship='SCHEDULED',sourceTimestamp=t/1000){evidence.push({stopSequence:seq,classification,capturedAt:t,sourceTimestamp,idempotencyKey:'e-'+i+'-'+evidence.length,arrivalTime,arrivalDelay,stopRelationship});}
    for(let seq=1;seq<=6;seq++){
      const scheduled=stops[seq-1][1]/1000;
      if(seq===4&&i%3===0)continue;
      add(seq,'reported_prediction',epoch+1000,scheduled+30,35);
      add(seq,'reported_prediction',epoch+2000,scheduled+30,35);
      add(seq,'reported_prediction',epoch+3000,scheduled+40,40,'SCHEDULED',(epoch-1000)/1000);
      add(seq,'reported_prediction',epoch+4000,null,-12,'SCHEDULED',null);
      if(seq<=2&&i%2===0){add(seq,'observed_presence',epoch+5000,null,null,'STOPPED_AT');add(seq,'observed_presence',epoch+6000,null,null,'STOPPED_AT',(epoch+4500)/1000|0);}
      if(seq===3&&i%5===0)add(seq,'stop_skipped',epoch+7000,null,null,'SKIPPED');
    }
    add(99,'reported_prediction',epoch+8000,null,0);
    if(i%3===0)add(null,'trip_cancellation',epoch+9000,null,null,'NOT_APPLICABLE');
    evidence.sort((a,b)=>a.capturedAt-b.capturedAt);journeys.push({stops,evidence});
  }
  return {journeys};
}
function durableFixture(n){
  const now=Date.now();
  return {envelopes:Array.from({length:n},(_,i)=>{
    const capturedAt=new Date(now+i).toISOString(),idempotencyKey='poll-'+String(i).padStart(6,'0');
    return {poll:{idempotencyKey,capturedAt,feedKind:'trip_updates',startedAt:capturedAt,completedAt:capturedAt,resultClass:'success',responseBytes:100,entityTotal:3,matchedMadridCount:3,nonMadridCount:0,unmatchedCount:0,invalidCount:0,responseDurationMs:1,persistenceDurationMs:0},batch:{feedKind:'trip_updates',capturedAt,headerTimestamp:Math.floor(now/1000),operations:Array.from({length:3},(_,j)=>({kind:'stop_evidence',idempotencyKey:idempotencyKey+'-'+j,arrivalDelay:j-1})),filteredEntities:[],matchedMadridCount:3,nonMadridCount:0,unmatchedCount:0,invalidCount:0}};
  })};
}
function cachedFormatters(){
  const original=Intl.DateTimeFormat,cache=new Map();
  Intl.DateTimeFormat=function(locale,options){
    const key=JSON.stringify([locale,options]);
    if(!cache.has(key))cache.set(key,new original(locale,options));
    return cache.get(key);
  };
}
function runPipeline(f,p){
  const index={candidates:f.candidates.map(c=>({...c,serviceDates:new Set(c.serviceDates)}))};
  return {batches:f.feeds.map(spec=>hash(normalizeFeed(decodeFeed(readFileSync(join(dirname(p),spec.file)),'trip_updates'),new Date(spec.capturedAt),index))),instants:f.instants.map(([d,s])=>serviceInstantSeconds(d,s))};
}
function runReduce(f){
  return f.journeys.map(j=>{
    const states=new Map(j.stops.map(([seq,at])=>[seq,emptyStop(seq,new Date(at))])),counts={stale:0,duplicate:0};
    let unresolved=0,canceled=false;
    for(const e of j.evidence){
      if(e.classification==='trip_cancellation'){canceled=true;continue;}
      if(e.stopSequence===null)continue;
      const s=states.get(e.stopSequence);
      if(!s){unresolved++;continue;}
      applyStopEvidence(s,{...e,capturedAt:new Date(e.capturedAt)},counts);
    }
    const values=[...states.values()],lifecycle=canceled?applyCancellation(values):null;
    return {states:values.map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,v instanceof Date?v.getTime():v]))),counts,unresolved,lifecycle};
  });
}
async function runDurable(f,p){
  const url=process.env.RUST_LAB_DATABASE_URL;
  assert.equal(url,'postgresql://rust_lab:rust_lab@127.0.0.1:5432/rust_lab');
  let spool=new OutageSpool(p,64*1024*1024);
  for(const envelope of f.envelopes){assert.equal(spool.enqueue(envelope).stored,true);assert.equal(spool.enqueue(envelope).duplicate,true);}
  spool.close();spool=new OutageSpool(p,64*1024*1024);
  const queued=spool.stats().pendingCount,pg=new Client({connectionString:url});
  await pg.connect();let replayed=0;
  try{
    await pg.query('CREATE TEMP TABLE rust_lab_evidence(id text PRIMARY KEY,payload jsonb NOT NULL)');
    const insert='INSERT INTO rust_lab_evidence VALUES($1,$2::text::jsonb) ON CONFLICT DO NOTHING';
    for(let item=spool.peek();item!==undefined;item=spool.peek()){
      const values=[item.envelope.poll.idempotencyKey,JSON.stringify(item.envelope)];
      if(replayed===0){await pg.query('BEGIN');await pg.query(insert,values);await pg.query('ROLLBACK');assert.equal(Number((await pg.query('SELECT count(*) FROM rust_lab_evidence')).rows[0].count),0);}
      await pg.query('BEGIN');await pg.query(insert,values);await pg.query('COMMIT');
      if(replayed===0){await pg.query('BEGIN');await pg.query(insert,values);await pg.query('COMMIT');}
      spool.acknowledge(item.sequence);replayed++;
    }
    return {queued,replayed,pending:spool.stats().pendingCount,rows:(await pg.query('SELECT payload FROM rust_lab_evidence ORDER BY id')).rows.map(r=>r.payload)};
  }finally{spool.close();await pg.end();}
}
async function child(){
  const init=performance.now(),f=JSON.parse(readFileSync(path,'utf8')),setupMs=performance.now()-init;
  if(variant==='ts-cached')cachedFormatters();
  const rssStartMib=process.memoryUsage().rss/1048576;
  const started=performance.now();let result;
  for(let i=0;i<Number(repeatArg);i++)result=phase==='pipeline'?runPipeline(f,path):phase==='reduce'?runReduce(f):await runDurable(f,dbPath);
  console.log(JSON.stringify({setupMs,workMs:performance.now()-started,rssStartMib,rssEndMib:process.memoryUsage().rss/1048576,result}));
}
function median(a){const s=[...a].sort((a,b)=>a-b);return s[Math.floor(s.length/2)];}
function sample(p,fixture,repeat,v,tag){
  const db=join(output,tag+'.sqlite'),timeFile=join(output,tag+'.time');
  for(const suffix of ['','-wal','-shm'])rmSync(db+suffix,{force:true});
  const args=v.startsWith('rust')?[binary,v==='rust-typed'?'reduce-typed':p,fixture,String(repeat),db]:[process.execPath,process.argv[1],'child',p,fixture,String(repeat),v,db];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',timeFile,...args],{encoding:'utf8',maxBuffer:64*1024*1024,timeout:240000});
  assert.equal(r.status,0,tag+' '+(r.error?.message??r.stderr));
  const {result,...m}=JSON.parse(r.stdout),[user,system,rssKiB,wall]=readFileSync(timeFile,'utf8').trim().split(/\s+/).map(Number);
  for(const suffix of ['','-wal','-shm'])rmSync(db+suffix,{force:true});
  return {result,metrics:{...m,cpuMs:(user+system)*1000,rssMiB:rssKiB/1024,wallSeconds:wall}};
}
function report(){
  mkdirSync(output,{recursive:true});const data=[];
  for(const [p,n,repeat,rounds] of [['pipeline',120,2,3],['pipeline',600,2,3],['pipeline',1200,2,3],['pipeline',120,20,3],['durable',120,1,3],['durable',600,1,3],['reduce',120,4,3],['reduce',600,4,3],['reduce',1200,4,3]]){
    const dir=join(output,p+'-'+n+'-'+repeat);mkdirSync(dir,{recursive:true});
    const fixture=join(dir,'fixture.json');
    writeFileSync(fixture,JSON.stringify(p==='pipeline'?pipelineFixture(dir,n):p==='reduce'?reduceFixture(n):durableFixture(n)));
    const variants=p==='pipeline'?['ts','ts-cached','rust']:p==='reduce'?['ts','rust','rust-typed']:['ts','rust'],samples=Object.fromEntries(variants.map(v=>[v,[]]));
    let expected;
    for(let round=0;round<rounds;round++)for(let j=0;j<variants.length;j++){
      const v=variants[(round+j)%variants.length],tag=p+'-'+n+'-'+repeat+'-'+round+'-'+v;
      const {result,metrics}=sample(p,fixture,repeat,v,tag);
      if(expected===undefined)expected=result;
      assert.deepEqual(result,expected,tag+' parity');
      if(p==='durable'){assert.equal(result.queued,n);assert.equal(result.replayed,n);assert.equal(result.pending,0);assert.equal(result.rows.length,n);}
      samples[v].push(metrics);
    }
    for(const v of variants){const s=samples[v],m=Object.fromEntries(Object.keys(s[0]).map(k=>[k,median(s.map(x=>x[k]))]));data.push({phase:p,n,repeat,variant:v,median:m,samples:s});}
    console.log('PARITY OK '+p+' '+n+' repeat='+repeat);
    writeFileSync(join(output,'report.json'),JSON.stringify({arch:process.arch,node:process.version,data},null,2)+'\n');
  }
  const lines=['# Rust worker laboratory phases 2–4','','All outputs match the TypeScript oracle for the supported fixtures.','', '| Phase | Load | Repeat | Variant | Work ms | CPU ms | Peak RSS MiB | End RSS MiB | Wall s |','|---|---:|---:|---|---:|---:|---:|---:|---:|'];
  for(const r of data){const m=r.median;lines.push('| '+[r.phase,r.n,r.repeat,r.variant,m.workMs.toFixed(2),m.cpuMs.toFixed(0),m.rssMiB.toFixed(2),m.rssEndMib.toFixed(2),m.wallSeconds.toFixed(2)].join(' | ')+' |');}
  lines.push('','Scope: pipeline = supported trip updates only; durable = production TS spool versus subset Rust spool, disposable PostgreSQL JSON ledger, not production persistBatch; reduce = canonical reducer only, not maintenance DB service. RSS/CPU are process-level; PostgreSQL server excluded. No production connections. CPU resolution is 10ms.');
  const markdown=lines.join('\n')+'\n';
  writeFileSync(join(output,'report.md'),markdown);if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,markdown);console.log(markdown);
}
if(mode==='child')await child();else report();
