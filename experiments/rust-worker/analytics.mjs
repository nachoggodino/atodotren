import assert from 'node:assert/strict';
import { spawnSync,spawn } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,prepareFeeds,runAuditIngest,shiftDate } from '../../tests/helpers/resource-audit-workload.mjs';
import { canonicalizeJourneys,closeJourneys } from '@atodotren/canonical-journeys';
import { runMaintenance } from '@atodotren/worker/maintenance';
import { aggregateDirty,finalizeAnalytics } from '@atodotren/worker/analytics';
const output=resolve('rust-analytics-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
function sample(operations,tag,command='analytics') {
 const file=join(output,tag+'.json'),time=join(output,tag+'.time');
 writeFileSync(file,JSON.stringify(command==='analytics'?{operations}:operations));
 const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,binary,command,file,'1'],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
 assert.equal(r.status,0,r.error?.message??r.stderr);
 const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
 return {result,reports:result.reports,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
async function fingerprint(db,date){
 return (await db.query("SELECT analytics.canonical_source_checksum($1::date) AS canonical,analytics.daily_checksum($1::date,'aggregate-v1') AS daily,analytics.schedule_contribution_checksum($1::date,'aggregate-v1') AS schedule",[date])).rows[0];
}
async function usage(db){
 return (await db.query("SELECT (SELECT count(*)::int FROM ingest.stop_evidence) AS evidence,(SELECT count(*)::int FROM ingest.filtered_payload) AS payloads,(SELECT count(*)::int FROM ingest.poll_run) AS polls")).rows[0];
}
const project=r=>Object.fromEntries(['scopesAttempted','succeeded','noops','failed','errors'].map(k=>[k,r[k]]));
async function scheduleParity(){
 const cycles=[
  {now:'2026-03-28T03:29:00Z',finalizeSuccess:true,retentionSuccess:false},
  {now:'2026-03-28T03:30:00Z',finalizeSuccess:false,retentionSuccess:true},
  {now:'2026-03-28T03:31:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-03-28T04:00:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-03-29T02:29:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-03-29T02:30:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-03-29T04:30:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-10-25T00:30:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-10-25T01:30:00Z',finalizeSuccess:true,retentionSuccess:true},
  {now:'2026-10-25T03:30:00Z',finalizeSuccess:true,retentionSuccess:true},
 ];
 const expected=cycles.map(()=>({finalize:false,retain:false}));let i=0;
 const oracle=await runMaintenance({cycles:cycles.length,intervalMs:10000,finalizeAfter:'04:30',finalizeBefore:'06:30',pilotRetention:true,
  now:()=>new Date(cycles[i].now),sleep:async()=>{i++},
  pool:{query:async()=>{expected[i].retain=true;if(!cycles[i].retentionSuccess)throw Error('fixture');return {rows:[{report:{}}]}}},
  canonicalize:async()=>({errors:{}}),closeJourneys:async()=>({errors:{}}),aggregate:async()=>({failed:0}),
  finalize:async()=>{expected[i].finalize=true;return {errors:cycles[i].finalizeSuccess?[]:['fixture'],serviceDays:[],months:[]}}
 });
 const measured=sample({cycles,pilotRetention:true},'scheduler','maintenance-schedule');
 assert.deepEqual(measured.result,expected);
 assert.equal(oracle.finalizationAttempts,expected.filter(x=>x.finalize).length);
 console.log('MADRID MAINTENANCE SCHEDULE PARITY OK');
}

async function nativeDoctor(pool,dir){
 const env={...process.env,ATODOTREN_NATIVE_EXPERIMENT:'true',DATABASE_URL:process.env.TEST_WORKER_DATABASE_URL,DATABASE_SSL_MODE:'disable',DATABASE_CA_CERT_PATH:'',MIGRATIONS_DIR:resolve('migrations')};
 const run=(overrides={})=>spawnSync(binary,['doctor'],{env:{...env,...overrides},encoding:'utf8',timeout:30000});
 const valid=run();assert.equal(valid.status,0,valid.stderr);
 const report=JSON.parse(valid.stdout);assert.equal(report.ok,true);
 assert.deepEqual(report.checks.filter(c=>c.status==='pass').slice(0,7).map(c=>c.name),['database.connection','database.roles','database.version','database.migrations','database.permissions','clock.skew','feeds.static']);
 const invalid=run({MIGRATIONS_DIR:dir});assert.notEqual(invalid.status,0);
 const forbidden=run({DATABASE_URL:'postgresql://atodotren_worker:placeholder@127.0.0.1/not_audit'});assert.notEqual(forbidden.status,0);
 const before=await pool.query('SELECT count(*)::int AS n FROM ingest.poll_run');
 assert.equal(run().status,0);
 assert.deepEqual((await pool.query('SELECT count(*)::int AS n FROM ingest.poll_run')).rows,before.rows);
 console.log('NATIVE READ-ONLY DOCTOR CONTRACT OK');
 return report;
}
async function liveMaintenance(){
 const env={...process.env,ATODOTREN_NATIVE_EXPERIMENT:'true',DATABASE_URL:process.env.TEST_WORKER_DATABASE_URL,DATABASE_SSL_MODE:'disable',DATABASE_CA_CERT_PATH:'',MAINTENANCE_INTERVAL_MS:'10000',MAINTENANCE_FINALIZE_AFTER:'00:00',MAINTENANCE_FINALIZE_BEFORE:'00:01',MAINTENANCE_PILOT_RETENTION:'false'};
 const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
 if(clock.startsWith('00:')){env.MAINTENANCE_FINALIZE_AFTER='01:00';env.MAINTENANCE_FINALIZE_BEFORE='01:01';}
 const once=spawnSync(binary,['maintain','--once'],{encoding:'utf8',env,timeout:30000});
 assert.equal(once.status,0,once.stderr);assert.deepEqual(JSON.parse(once.stdout),{cyclesAttempted:1,operationFailures:0,finalizationAttempts:0,stoppedBySignal:false});
 const disabled=spawnSync(binary,['maintain','--once'],{encoding:'utf8',env:{...env,ATODOTREN_NATIVE_EXPERIMENT:'false'},timeout:30000});
 assert.notEqual(disabled.status,0);
 const forbidden=spawnSync(binary,['maintain','--once'],{encoding:'utf8',env:{...env,DATABASE_URL:'postgresql://atodotren_worker:placeholder@127.0.0.1/not_audit'},timeout:30000});
 assert.notEqual(forbidden.status,0);
 const child=spawn(binary,['maintain'],{env});let out='',err='',signaled=false,started;
 const timeout=setTimeout(()=>child.kill('SIGKILL'),30000);timeout.unref();
 const stopped=await new Promise((resolve,reject)=>{
  child.stdout.on('data',d=>out+=d);
  child.stderr.on('data',d=>{err+=d;if(!signaled&&err.includes('maintenance.cycle')){signaled=true;started=performance.now();child.kill('SIGTERM');}});
  child.on('error',reject);child.on('close',(code,signal)=>{clearTimeout(timeout);if(code!==0){reject(Error('maintenance '+code+' '+signal+' '+err));return}resolve(JSON.parse(out))});
 });
 assert.deepEqual(stopped,{cyclesAttempted:1,operationFailures:0,finalizationAttempts:0,stoppedBySignal:true});
 const shutdownMs=performance.now()-started;assert.ok(shutdownMs<3000);
 console.log('NATIVE MAINTENANCE SERVICE CANDIDATE OK '+JSON.stringify({shutdownMs,stopped}));
 return {shutdownMs,stopped};
}

async function main(){
 mkdirSync(output,{recursive:true});
 const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-analytics-'));
 try{
  await scheduleParity();
  await importFixture(pool,dir);
  const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date,day=shiftDate(date,-1);
  await runAuditIngest({pool,directory:dir,label:'analytics',workload:prepareFeeds({date:day,scenario:'running',trains:1,count:1})});
  assert.deepEqual((await canonicalizeJourneys({pool,serviceDate:day,limit:100})).errors,{});
  const nextMorning=new Date(date+'T04:00:00Z');
  assert.deepEqual((await closeJourneys({pool,serviceDate:day,now:nextMorning,limit:100})).errors,{});
  // Oracle aggregation runs against the same starting state and is rolled back.
  const db=await pool.connect();let expected,expectedFingerprint;
  try{
   await db.query('BEGIN');
   const proxy={query:(...args)=>db.query(...args)};
   expected=await aggregateDirty({pool:proxy,serviceDate:day,limit:20});
   assert.equal(expected.failed,0);assert.equal(expected.succeeded,1);
   expectedFingerprint=await fingerprint(db,day);
   await db.query('ROLLBACK');
  }finally{db.release();}
  const aggregate=sample([{kind:'aggregate',serviceDate:day},{kind:'aggregate',serviceDate:day}],'aggregate');
  assert.deepEqual(project(aggregate.reports[0]),project(expected));
  assert.equal(aggregate.reports[1].noops,1);
  // Compare database-calculated facts, not generated audit timestamps.
  const aggregated=await fingerprint(pool,day);
  assert.equal(aggregated.canonical,expectedFingerprint.canonical);
  // A fresh run using the TS oracle must recognize the native aggregate.
  assert.equal((await aggregateDirty({pool,serviceDate:day})).noops,1);
  const final=sample([{kind:'finalize',serviceDate:day,now:nextMorning.toISOString(),limit:7}],'finalize');
  assert.deepEqual(final.reports[0].errors,[]);
  assert.equal(final.reports[0].serviceDays[0].status,'verified');
  const verified=await fingerprint(pool,day);
  const oracle=await finalizeAnalytics({pool,serviceDate:day,now:nextMorning,limit:7,retentionMode:'none'});
  assert.deepEqual(oracle.errors,[]);
  assert.equal(oracle.serviceDays[0].status,'already_verified');
  assert.deepEqual(await fingerprint(pool,day),verified);
  const before=await usage(pool);assert.ok(before.evidence>0&&before.payloads>0);
  const early=sample([{kind:'pilot-retention',now:new Date(nextMorning.getTime()+23*3600000).toISOString()}],'retention-early');
  const partition='stop_evidence_'+day.replaceAll('-','');
  assert.equal(early.reports[0].status,'completed');assert.ok(!early.reports[0].dropped.includes(partition));
  assert.equal((await usage(pool)).evidence,before.evidence);
  const late=sample([{kind:'pilot-retention',now:new Date(nextMorning.getTime()+25*3600000).toISOString()}],'retention-late');
  assert.equal(late.reports[0].status,'completed');assert.ok(late.reports[0].dropped.includes(partition));
  const after=await usage(pool);assert.equal(after.evidence,0);
  assert.deepEqual(await fingerprint(pool,day),verified);
  const stored=(await pool.query("SELECT status,source_checksum,aggregate_checksum FROM operations.service_day_finalization WHERE service_date=$1::date AND aggregate_algorithm_version='aggregate-v1'",[day])).rows[0];
  assert.equal(stored.status,'verified');assert.equal(stored.source_checksum,verified.canonical);assert.equal(stored.aggregate_checksum,verified.daily);
  const loop=sample({instants:[date+'T12:00:00Z',date+'T12:01:00Z'],pilotRetention:false},'maintenance','maintenance');
  assert.deepEqual(loop.result.report,{cyclesAttempted:2,operationFailures:0,finalizationAttempts:0,stoppedBySignal:false});
  assert.equal(loop.result.events.length,6);
  assert.ok(loop.result.events.every(e=>e.success));
  assert.deepEqual(await fingerprint(pool,day),verified);
  const doctor=await nativeDoctor(pool,dir);
  const live=await liveMaintenance();
  const data={aggregate,final,early,late,loop,live,doctor,before,after,verified};
  const md=['# Native automatic analytics and retention','','| Scenario | Peak RSS MiB | CPU ms | Work ms |','|---|---:|---:|---:|',...Object.entries({aggregate,final,early,late,loop}).map(([k,v])=>'| '+[k,v.rssMiB.toFixed(2),v.cpuMs.toFixed(0),v.workMs.toFixed(2)].join(' | ')+' |')].join('\n')+'\n';
  writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
  console.log('NATIVE ANALYTICS AND RETENTION OK');console.log(md);
 }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
await main();
