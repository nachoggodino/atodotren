import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync,rmSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { importStaticFeed,RENFE_STATIC_URL } from '@atodotren/gtfs-static';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { snapshot } from './canonical-snapshot.mjs';
const output=resolve('rust-core-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
// The payload checksum hashes the JSON representation of the serialized text.
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function checkResult(result,feedCount){
  assert.equal(result.totals.polls,feedCount);
  assert.equal(result.polls.length,feedCount);
  assert.equal(result.digests.length,feedCount);
  assert.ok(result.digests.every(h=>/^[a-f0-9]{64}$/.test(h)));
  assert.equal(result.totals.postgres+result.totals.replayed,feedCount);
  assert.equal(result.totals.spooled,result.totals.replayed);
  assert.ok(result.totals.matchedMadrid>0);
  assert.ok(result.totals.evidenceInserted>0);
  assert.ok(result.evidence.length>0&&result.state.length>0);
  assert.equal(result.vehicleBits.length,result.vehicles.length);
}
function sample(file,tag,committed=false){
  const time=join(output,tag+'.time'),db=join(output,tag+'.sqlite');rmSync(db,{force:true});
  const args=[binary,committed?'worker-core-committed':'worker-core',file,'1',db];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:256*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  for(const p of result.payloads){const plain=gunzipSync(Buffer.from(p.compressed_payload.slice(2),'hex')).toString('utf8');assert.equal(Buffer.byteLength(plain),p.uncompressed_bytes);assert.equal(digest(plain),p.content_checksum);p.compressed_payload=plain;}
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
      const file=fixture(date,n,join(output,'fixture-'+n));
      const {result,...m}=sample(file,n+'-rust');
      checkResult(result,21);
      assert.equal(result.totals.spooled,5);assert.equal(result.totals.replayed,5);
      assert.equal(result.totals.matchedMadrid,16*n+1);
      assert.equal(result.totals.invalid,0);assert.equal(result.totals.unmatched,0);
      assert.equal(result.vehicles.length,n);
      assert.ok(result.alerts.length>0);
      data.push({n,v:'rust',...m});
      assert.equal(Number((await admin.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),0);
      console.log('NATIVE WORKER CORE CONTRACT OK '+n);
    }
    const lines=['# Native worker core (local protobuf + static DB + matching + persistence + spool)','','| Trains | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
    for(const n of [12,120])for(const v of ['rust']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[0];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
    const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}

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
 try{
  const staticReport=await importStaticFeed({pool,source:{kind:'file',path:join(dir,'static.zip')},temporaryDirectory:temp});
  assert.equal(staticReport.ok,true,'static import rejected: '+JSON.stringify(staticReport.error??{}));
  assert.equal(staticReport.checksum,manifest.static.sha256);
  for(const date of new Set(manifest.feeds.map(x=>x.capturedAt.slice(0,10))))await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
  console.log('REAL STATIC IMPORT OK '+JSON.stringify({checksum:staticReport.checksum,retained:staticReport.retained,dimensions:staticReport.dimensions}));
  const rust=sample(file,'real-rust',true);
  checkResult(rust.result,manifest.feeds.length);
  assert.equal(rust.result.totals.spooled,0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),rust.result.evidence.length);
  assert.equal(Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count),manifest.feeds.length);
  // Only aggregated counts/digests leave the disposable fixture, never raw feeds.
  const parts=Object.fromEntries(Object.entries(rust.result).map(([k,v])=>[k,{sha256:digest(v),...(Array.isArray(v)?{count:v.length}:{})}]));
  const result={version:2,staticChecksum:manifest.static.sha256,feeds:manifest.feeds,staticDimensions:staticReport.dimensions,
    rust:{workMs:rust.workMs,cpuMs:rust.cpuMs,rssMiB:rust.rssMiB,totals:rust.result.totals},parts};
  console.log('REAL RENFE NATIVE PERSISTENCE CONTRACT OK');
  const keys=Number((await pool.query('SELECT count(*) FROM ingest.journey_evidence_version')).rows[0].count);
  assert.ok(keys>0);
  const options=Array.from({length:Math.ceil(keys/100)+1},()=>({limit:100}));
  const canonicalFile=join(temp,'canonical.json');writeFileSync(canonicalFile,JSON.stringify({options}));
  const native=spawnSync(binary,['canonicalize',canonicalFile,'1'],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(native.status,0,native.error?.message??native.stderr);
  const nativeReports=JSON.parse(native.stdout).result.reports;
  const state=await snapshot(pool);
  assert.ok(state.journeys.length>0&&state.stops.length>0,'empty canonical materialization');
  assert.ok(nativeReports.every(r=>Object.values(r.errors).every(n=>n===0)),'canonicalization reported errors');
  assert.equal(nativeReports.at(-1).journeysCreated+nativeReports.at(-1).journeysUpdated,0,'canonicalization did not drain');
  const stale=await pool.query(`SELECT count(*)::int AS n FROM core.journey j
    JOIN ingest.journey_evidence_version v ON j.service_date=v.service_date AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id AND j.start_time IS NOT DISTINCT FROM v.start_time
    WHERE j.finalized_at IS NULL AND j.evidence_version IS DISTINCT FROM v.version`);
  assert.equal(stale.rows[0].n,0,'Open journeys have stale evidence versions');
  // A second independent canonicalization process must leave all rows unchanged.
  const repeated=spawnSync(binary,['canonicalize',canonicalFile,'1'],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(repeated.status,0,repeated.stderr);
  assert.ok(JSON.parse(repeated.stdout).result.reports.every(r=>r.journeysCreated+r.journeysUpdated===0&&Object.keys(r.errors).length===0));
  assert.deepEqual(await snapshot(pool),state);
  result.canonical={keys,reports:nativeReports,journeys:state.journeys.length,stops:state.stops.length,sha256:digest(state)};
  writeFileSync(join(output,'real-report.json'),JSON.stringify(result,null,2));
  console.log('REAL RENFE NATIVE CANONICAL CONTRACT OK');
 }finally{await pool.end();await admin.end();await rm(temp,{recursive:true,force:true});}
}

if(process.argv[2]==='real')await realReport(process.argv[3]);else await report();
