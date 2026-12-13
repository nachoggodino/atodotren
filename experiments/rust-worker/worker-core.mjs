import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync,rmSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { importStaticFeed,RENFE_STATIC_URL } from '@atodotren/gtfs-static';
import { tmpdir } from 'node:os';
import { resolve,join,dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { decodeFeed,normalizeFeed,persistBatch,checksum,OutageSpool,inferenceServiceDates } from '../../packages/gtfs-realtime/dist/index.js';
import { canonicalizeJourneys,CanonicalCheckpointCache } from '@atodotren/canonical-journeys';
import { project,snapshot } from './canonical-parity.mjs';
import { StaticMatchCache } from '../../packages/gtfs-realtime/dist/static-cache.js';
import { readStaticMatchVersion,loadStaticMatchIndex } from '../../packages/gtfs-realtime/dist/matcher.js';
const output=resolve('rust-core-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const snapshots={
  evidence:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.stop_evidence e",
  state:"SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY evidence_key),'[]'::jsonb)::text FROM ingest.evidence_state e",
  polls:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id'-'persistence_duration_ms' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.poll_run e",
  vehicles:"SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY state_key),'[]'::jsonb)::text FROM ingest.live_vehicle_state e",
  vehicleBits:"SELECT COALESCE(jsonb_agg(jsonb_build_array(state_key,encode(float8send(latitude),'hex'),encode(float8send(longitude),'hex'),encode(float4send(bearing),'hex'),encode(float4send(speed),'hex'),encode(float4send(projection_confidence),'hex')) ORDER BY state_key),'[]'::jsonb)::text FROM ingest.live_vehicle_state",
  alerts:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'updated_at' ORDER BY source_alert_id),'[]'::jsonb)::text FROM ingest.service_alert e",
  targets:"SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY source_alert_id,target_order),'[]'::jsonb)::text FROM ingest.service_alert_target e",
  quarantine:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.quarantined_entity e",
  payloads:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.filtered_payload e",
};

function stable(v){if(v===null||typeof v!=='object')return JSON.stringify(v);if(Array.isArray(v))return '['+v.map(stable).join(',')+']';return '{'+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';}
const digest=v=>createHash('sha256').update(stable(v)).digest('hex');
async function runTs(f,path,spoolPath,committed=false){
  const pool=workerPool(committed?'atodotren_audit_upgrade':'atodotren_audit'),client=await pool.connect(),spool=new OutageSpool(spoolPath,64*1024*1024);
  let outage=false;
  const cache=new StaticMatchCache(pool,async(...a)=>{if(outage)throw Error('version failure');return readStaticMatchVersion(...a)},async(...a)=>{if(outage)throw Error('load failure');return loadStaticMatchIndex(...a)});
  const proxy={connect:async()=>({release(){},query:async(sql,args)=>{
    if(sql==='BEGIN')return client.query('SAVEPOINT poll_batch');
    if(sql==='COMMIT')return client.query('RELEASE SAVEPOINT poll_batch');
    if(sql==='ROLLBACK'){await client.query('ROLLBACK TO SAVEPOINT poll_batch');return client.query('RELEASE SAVEPOINT poll_batch');}
    return client.query(sql,args);
  }})};
  const totals={polls:0,postgres:0,spooled:0,replayed:0,matchedMadrid:0,nonMadrid:0,unmatched:0,invalid:0,evidenceInserted:0,evidenceRepeated:0},digests=[];
  try{
    const writer=committed?pool:proxy;
    if(committed)assert.ok(f.feeds.every(spec=>spec.outage===false));
    else await client.query('BEGIN');
    for(const spec of f.feeds){
      outage=spec.outage===true;
      if(!outage)for(let item=spool.peek();item!==undefined;item=spool.peek()){
        await persistBatch(writer,item.envelope.poll,item.envelope.batch);spool.acknowledge(item.sequence);totals.replayed++;
      }
      const bytes=readFileSync(join(dirname(path),spec.file)),feed=decodeFeed(bytes,spec.kind);
      const descriptors=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.trip?[t.trip]:[]):[e.trip]);
      const routes=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.routeId?[t.routeId]:[]):[]);
      const stops=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.stopId?[t.stopId]:[]):[]);
      const captured=new Date(spec.capturedAt),index=await cache.load(descriptors,routes,stops,inferenceServiceDates(captured),captured.getTime());
      const batch=normalizeFeed(feed,captured,index),poll={feedKind:spec.kind,startedAt:spec.capturedAt,completedAt:spec.capturedAt,capturedAt:spec.capturedAt,feedHeaderTimestamp:feed.headerTimestamp,httpStatus:200,resultClass:'success',responseBytes:bytes.length,entityTotal:feed.entityTotal,matchedMadridCount:batch.matchedMadridCount,nonMadridCount:batch.nonMadridCount,unmatchedCount:batch.unmatchedCount,invalidCount:batch.invalidCount,responseDurationMs:0,persistenceDurationMs:0};
      poll.idempotencyKey=checksum(poll);
      for(const k of ['matchedMadrid','nonMadrid','unmatched','invalid'])totals[k]+=batch[k+'Count'];
      totals.polls++;digests.push(digest(batch));
      if(outage){assert.equal(spool.enqueue({poll,batch}).stored,true);totals.spooled++;}
      else{const r=await persistBatch(writer,poll,batch);totals.postgres++;totals.evidenceInserted+=r.evidenceInserted;totals.evidenceRepeated+=r.evidenceRepeated;}
    }
    assert.equal(spool.stats().pendingCount,0);
    const result={totals,digests};
    for(const [k,sql] of Object.entries(snapshots))result[k]=JSON.parse(Object.values((await client.query(sql)).rows[0])[0]);
    if(!committed)await client.query('ROLLBACK');return result;
  }finally{spool.close();client.release();await pool.end();}
}
function sample(v,file,tag,committed=false){
  const time=join(output,tag+'.time'),db=join(output,tag+'.sqlite');rmSync(db,{force:true});
  const args=v==='rust'?[binary,committed?'worker-core-committed':'worker-core',file,'1',db]:[process.execPath,process.argv[1],committed?'child-committed':'child',file,db];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:256*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  for(const p of result.payloads){const plain=gunzipSync(Buffer.from(p.compressed_payload.slice(2),'hex')).toString('utf8');assert.equal(checksum(plain),p.content_checksum);p.compressed_payload=plain;}
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
function fixture(date,n,dir){
  mkdirSync(dir,{recursive:true});
  const running=prepareFeeds({date,scenario:'running',trains:n,count:8,rotate:false}),night=prepareFeeds({date,scenario:'night-alerts',count:1});
  const feeds=[];
  function add(kind,bytes,stamp,outage=false){const file=feeds.length+'.pb';writeFileSync(join(dir,file),bytes);feeds.push({file,kind,capturedAt:new Date(stamp).toISOString(),outage});}
  add('service_alerts',night.feeds[0].service_alerts,night.start);
  for(let i=0;i<running.feeds.length;i++)for(const kind of ['trip_updates','vehicle_positions',...(i%2===0?['service_alerts']:[])])add(kind,running.feeds[i][kind],running.start+i*30000,i===3||i===4);
  const path=join(dir,'fixture.json');writeFileSync(path,JSON.stringify({feeds}));return path;
}
async function report(){
  mkdirSync(output,{recursive:true});const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-core-')),data=[];
  try{
    await importFixture(pool,dir);
    const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
    await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
    for(const n of [12,120]){
      const file=fixture(date,n,join(output,'fixture-'+n));let expected;
      for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
        const {result,...m}=sample(v,file,n+'-'+i+'-'+v);
        if(expected===undefined)expected=result;
        assert.deepEqual(result,expected,'worker core parity '+n+' '+v);
        assert.equal(result.totals.spooled,5);assert.equal(result.totals.replayed,5);
        assert.ok(result.totals.evidenceInserted>0);
        data.push({n,v,...m});
      }
      assert.equal(Number((await admin.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),0);
      console.log('WORKER CORE PARITY OK '+n);
    }
    const lines=['# Native worker core (local protobuf + static DB + matching + persistence + spool)','','| Trains | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
    for(const n of [12,120])for(const v of ['ts','rust']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
    const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}

const firstDifference=(a,b,path='$')=>{
 if(Object.is(a,b))return null;
 if(a===null||b===null||typeof a!=='object'||typeof b!=='object')return path;
 if(Array.isArray(a)!==Array.isArray(b))return path;
 if(Array.isArray(a)&&a.length!==b.length)return path+'.length';
 for(const key of new Set([...Object.keys(a),...Object.keys(b)])){
  const next=firstDifference(a[key],b[key],path+'.'+key);if(next)return next;
 }
 return null;
};
async function realReport(corpus){
 // Input is the private captured public-feed corpus, not live database data.
 // The local shell guard provisions its own Postgres, including all migrations.
 const dir=resolve(corpus),file=join(dir,'fixture.json');
 const manifest=JSON.parse(readFileSync(file,'utf8'));
 assert.equal(manifest.version,1);assert.equal(manifest.static.source,RENFE_STATIC_URL);
 assert.equal(manifest.static.file,'static.zip');
 assert.ok(manifest.feeds.length>=6&&manifest.feeds.length<=18);
 const verify=(name,expected)=>{
  assert.match(name,/^(static\.zip|[0-9]+\.pb)$/);
  const bytes=readFileSync(join(dir,name));
  assert.equal(bytes.length,expected.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),expected.sha256);
  return bytes;
 };
 verify(manifest.static.file,manifest.static);
 const kinds=new Set();
 for(const spec of manifest.feeds){
  assert.ok(['trip_updates','vehicle_positions','service_alerts'].includes(spec.kind));
  kinds.add(spec.kind);assert.equal(spec.outage,false);
  assert.ok(Number.isFinite(Date.parse(spec.capturedAt)));
  assert.equal(new Date(spec.capturedAt).toISOString(),spec.capturedAt);
  verify(spec.file,spec);
 }
 assert.equal(kinds.size,3);
 mkdirSync(output,{recursive:true});
 const admin=await prepareDatabase(),pool=workerPool(),temp=await mkdtemp(join(tmpdir(),'rust-real-core-'));
 let oracleAdmin,oraclePool;
 try{
  await admin.query('CREATE DATABASE atodotren_audit_upgrade');
  oracleAdmin=await prepareDatabase('atodotren_audit_upgrade');oraclePool=workerPool('atodotren_audit_upgrade');
  const staticReport=await importStaticFeed({pool,source:{kind:'file',path:join(dir,'static.zip')},temporaryDirectory:temp});
  assert.equal(staticReport.ok,true,'static import rejected: '+JSON.stringify(staticReport.error??{}));
  assert.equal(staticReport.checksum,manifest.static.sha256);
  const oracleStatic=await importStaticFeed({pool:oraclePool,source:{kind:'file',path:join(dir,'static.zip')},temporaryDirectory:temp});
  assert.equal(oracleStatic.ok,true,'oracle static import rejected');
  for(const key of ['checksum','feedVersionId','dimensions','retained'])assert.deepEqual(oracleStatic[key],staticReport[key],'static '+key);
  for(const db of [pool,oraclePool])for(const date of new Set(manifest.feeds.map(x=>x.capturedAt.slice(0,10))))await db.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
  console.log('REAL STATIC IMPORT OK '+JSON.stringify({checksum:staticReport.checksum,retained:staticReport.retained,dimensions:staticReport.dimensions}));
  const ts=sample('ts',file,'real-ts',true),rust=sample('rust',file,'real-rust',true);
  // No raw vehicle identifiers/positions or payloads are exported. Compare
  // full normalized batch digests and complete persisted row projections.
  const parts={};
  assert.deepEqual(Object.keys(rust.result).sort(),Object.keys(ts.result).sort(),'worker core result keys');
  for(const k of Object.keys(ts.result)){
   const a=ts.result[k],b=rust.result[k];
   parts[k]={ts:digest(a),rust:digest(b),equal:digest(a)===digest(b),...(Array.isArray(a)?{tsCount:a.length,rustCount:b?.length}:{} )};
   if(!parts[k].equal)parts[k].firstDifference=firstDifference(a,b,'$.'+k);
  }
  const metrics=r=>({workMs:r.workMs,cpuMs:r.cpuMs,rssMiB:r.rssMiB,totals:r.result.totals});
  const result={version:1,staticChecksum:manifest.static.sha256,feeds:manifest.feeds,staticDimensions:staticReport.dimensions,ts:metrics(ts),rust:metrics(rust),parts};
  writeFileSync(join(output,'real-report.json'),JSON.stringify(result,null,2));
  console.log('REAL FEED PARITY REPORT '+JSON.stringify(result));
  assert.equal(ts.result.totals.polls,manifest.feeds.length);
  assert.ok(ts.result.totals.matchedMadrid>0,'empty/non-Madrid capture is not a representative replay');
  assert.ok(ts.result.totals.evidenceInserted>0,'no real evidence inserted');
  assert.ok(Object.values(parts).every(p=>p.equal),'real-feed parity differences: '+JSON.stringify(Object.fromEntries(Object.entries(parts).filter(([,p])=>!p.equal))));
  for(const db of [pool,oraclePool]){
   assert.equal(Number((await db.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),ts.result.evidence.length);
   assert.equal(Number((await db.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count),manifest.feeds.length);
  }
  console.log('REAL RENFE FEED AND PERSISTENCE PARITY OK');
  // Run maintenance over each runtime's own committed evidence. A bounded
  // extra round must find no work; errors or an empty corpus fail the gate.
  const keyCount=async db=>Number((await db.query('SELECT count(*) FROM ingest.journey_evidence_version')).rows[0].count);
  const keys=await keyCount(pool);assert.ok(keys>0);assert.equal(await keyCount(oraclePool),keys);
  const options=Array.from({length:Math.ceil(keys/100)+1},()=>({limit:100}));
  const reports=[],cache=new CanonicalCheckpointCache();
  for(const opts of options)reports.push(project(await canonicalizeJourneys({pool:oraclePool,checkpointCache:cache,...opts})));
  const canonicalFile=join(temp,'canonical.json');writeFileSync(canonicalFile,JSON.stringify({options}));
  const native=spawnSync(binary,['canonicalize',canonicalFile,'1'],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(native.status,0,native.error?.message??native.stderr);
  const nativeReports=JSON.parse(native.stdout).result.reports;
  const a=await snapshot(oraclePool),b=await snapshot(pool);
  const canonicalParts={};
  for(const [key,x,y] of [['reports',reports,nativeReports],['journeys',a.journeys,b.journeys],['stops',a.stops,b.stops]]){
   canonicalParts[key]={ts:digest(x),rust:digest(y),equal:digest(x)===digest(y),tsCount:x.length,rustCount:y.length};
   if(!canonicalParts[key].equal)canonicalParts[key].firstDifference=firstDifference(x,y,'$.'+key);
  }
  result.canonical={keys,parts:canonicalParts,tsReports:reports,rustReports:nativeReports};
  writeFileSync(join(output,'real-report.json'),JSON.stringify(result,null,2));
  console.log('REAL CANONICAL PARITY REPORT '+JSON.stringify(result.canonical));
  assert.ok(Object.values(canonicalParts).every(p=>p.equal),'real canonical parity differences: '+JSON.stringify(canonicalParts));
  assert.ok(a.journeys.length>0&&a.stops.length>0,'empty canonical materialization');
  for(const rs of [reports,nativeReports]){
   assert.ok(rs.every(r=>Object.values(r.errors).every(n=>n===0)),'canonicalization reported errors');
   assert.equal(rs.at(-1).journeysCreated+rs.at(-1).journeysUpdated,0,'canonicalization did not drain');
  }
  console.log('REAL RENFE COMMITTED CANONICALIZATION PARITY OK');
 }finally{if(oraclePool)await oraclePool.end();if(oracleAdmin)await oracleAdmin.end();await pool.end();await admin.end();await rm(temp,{recursive:true,force:true});}
}

if(['child','child-committed'].includes(process.argv[2])){
  const path=process.argv[3],f=JSON.parse(readFileSync(path,'utf8')),start=performance.now(),result=await runTs(f,path,process.argv[4],process.argv[2]==='child-committed');console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else if(process.argv[2]==='real')await realReport(process.argv[3]);else await report();
