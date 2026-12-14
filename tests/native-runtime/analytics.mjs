import assert from 'node:assert/strict';
import { spawnSync,spawn,execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPostgresMeter } from '../../tests/helpers/postgres-meter.mjs';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,prepareFeeds,shiftDate,localAuditUrl } from '../../tests/helpers/resource-audit-workload.mjs';
const output=resolve('rust-analytics-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const run=promisify(execFile);
async function sample(operations,tag,command='analytics',extra=[]){
 const file=join(output,tag+'.json'),time=join(output,tag+'.time');
 writeFileSync(file,JSON.stringify(command==='analytics'?{operations}:operations));
 const metered=command!=='maintenance-schedule'&&command!=='worker-core-committed';
 const meter=metered?await createPostgresMeter(localAuditUrl('TEST_WORKER_DATABASE_URL')):null;
 try{
  const {stdout}=await run('/usr/bin/time',['-f','%U %S %M %e','-o',time,binary,command,file,'1',...extra],
   {encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024,env:{...process.env,...(meter?{TEST_WORKER_DATABASE_URL:meter.url}:{})}});
  const {result,workMs}=JSON.parse(stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  const wire=meter?.snapshot();
  if(wire){
   assert.ok(wire.connections>0&&wire.receivedBytes>0&&wire.sentBytes>0);
   assert.ok(wire.dataRowBytes<=wire.receivedBytes);
  }
  return {result,reports:result.reports,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall,...(wire?{wire}:{})};
 }finally{if(meter)await meter.close();}
}
async function physicalStorage(admin){
 const rows=(await admin.query(`SELECT n.nspname AS schema,COALESCE(sum(pg_total_relation_size(c.oid)),0)::text AS bytes
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE c.relkind IN ('r','m') AND n.nspname IN ('gtfs_static','ingest','core','analytics','operations')
  GROUP BY n.nspname ORDER BY n.nspname`)).rows;
 return Object.fromEntries(rows.map(r=>[r.schema,Number(r.bytes)]));
}
async function seedNative(day,dir){
 const workload=prepareFeeds({date:day,scenario:'running',trains:1,count:1});
 const feeds=[];
 for(const [kind,bytes] of Object.entries(workload.feeds[0])){
  const file='seed-'+kind+'.pb';
  writeFileSync(join(output,file),bytes);
  feeds.push({file,kind,capturedAt:new Date(workload.start).toISOString(),outage:false});
 }
 const seed=await sample({feeds},'seed','worker-core-committed',[join(dir,'native-seed.sqlite')]);
 assert.equal(seed.result.totals.polls,3);
 assert.equal(seed.result.totals.postgres,3);
 assert.equal(seed.result.totals.matchedMadrid,2);
 assert.equal(seed.result.totals.invalid,0);
 assert.equal(seed.result.totals.unmatched,0);
 assert.equal(seed.result.totals.spooled,0);
 assert.ok(seed.result.totals.evidenceInserted>0);
}
async function fingerprint(db,date){
 return (await db.query("SELECT analytics.canonical_source_checksum($1::date) AS canonical,analytics.daily_checksum($1::date,'aggregate-v1') AS daily,analytics.schedule_contribution_checksum($1::date,'aggregate-v1') AS schedule",[date])).rows[0];
}
async function usage(db){
 return (await db.query("SELECT (SELECT count(*)::int FROM ingest.stop_evidence) AS evidence,(SELECT count(*)::int FROM ingest.filtered_payload) AS payloads,(SELECT count(*)::int FROM ingest.poll_run) AS polls")).rows[0];
}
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
 // Independent expectations: Madrid civil-time boundaries, retry on
 // failure and UTC-hour retention through both DST transitions.
 const expected=[
  [false,true],[true,true],[true,false],[false,true],
  [false,true],[true,false],[false,true],
  [false,true],[false,true],[true,true]
 ].map(([finalize,retain])=>({finalize,retain}));
 const measured=await sample({cycles,pilotRetention:true},'scheduler','maintenance-schedule');
 assert.deepEqual(measured.result,expected);
 console.log('MADRID MAINTENANCE SCHEDULE CONTRACT OK');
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
  const storage={static:await physicalStorage(admin)};
  await seedNative(day,dir);
  storage.ingested=await physicalStorage(admin);
  const nextMorning=new Date(date+'T04:00:00Z');
  // Exercise actual native scheduler stages without triggering historical
  // finalization yet. Closure and aggregate use the same production functions.
  const seeded=await sample({instants:[nextMorning.toISOString()],pilotRetention:false,finalizeAfter:'00:00',finalizeBefore:'00:01'},'canonical-close-aggregate','maintenance');
  assert.deepEqual(seeded.result.report,{cyclesAttempted:1,operationFailures:0,finalizationAttempts:0,stoppedBySignal:false});
  assert.deepEqual(seeded.result.events.map(e=>e.kind),['canonicalize','close-journeys','aggregate']);
  assert.ok(seeded.result.events.every(e=>e.success));
  assert.equal(seeded.result.events[0].counts.journeysCreated,1);
  assert.equal(seeded.result.events[1].counts.journeysClosed,1);
  assert.equal(seeded.result.events[2].counts.succeeded,1);
  storage.aggregated=await physicalStorage(admin);
  const aggregate=await sample([{kind:'aggregate',serviceDate:day},{kind:'aggregate',serviceDate:day}],'aggregate');
  assert.ok(aggregate.reports.every(r=>r.noops===1&&r.failed===0));
  const aggregated=await fingerprint(pool,day);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM core.journey WHERE service_date=$1::date AND finalized_at IS NOT NULL',[day])).rows[0].n,1);
  let recoveredWire;
  // Match the operational automatic selection path, with a bounded fixture
  // calendar. Inject a PostgreSQL cancellation before the ledger insert; it
  // must surface the exact phase and SQLSTATE without logging its raw message.
  const timetable=(await admin.query("SELECT pg_get_functiondef('operations.timetable_service_dates(date,date)'::regprocedure) AS definition")).rows[0].definition;
  const restricted=timetable.replace('WHERE range_start <= range_end',"WHERE range_start <= range_end AND value::date = DATE '"+day+"'");
  assert.notEqual(restricted,timetable);
  await admin.query(restricted);
  try{
   await admin.query("CREATE FUNCTION operations.audit_finalization_failure() RETURNS trigger LANGUAGE plpgsql AS $audit$ BEGIN IF (SELECT setting::int FROM pg_settings WHERE name='statement_timeout') <> 120000 THEN RAISE EXCEPTION 'unexpected scoped timeout'; END IF; RAISE EXCEPTION 'fixture-sensitive-message' USING ERRCODE = '57014'; END; $audit$");
   await admin.query("CREATE TRIGGER audit_finalization_failure BEFORE INSERT ON operations.expected_service_day FOR EACH ROW EXECUTE FUNCTION operations.audit_finalization_failure()");
   try{
    const failed=(await sample({instants:[nextMorning.toISOString()],pilotRetention:false,statementTimeoutMs:5000},'finalize-failed','maintenance')).result;
    assert.equal(failed.statementTimeoutMs,5000,'rollback restores session timeout');
    const event=failed.events.find(e=>e.kind==='finalize');
    assert.equal(failed.report.finalizationAttempts,1);assert.equal(failed.report.operationFailures,1);
    assert.equal(event.success,false);assert.equal(event.errorCount,1);
    const stage=event.diagnostics.find(e=>e.stage==='materialize-expected-service-day');
    assert.equal(stage.scope,day);assert.equal(stage.success,false);assert.equal(stage.sqlState,'57014');
    assert.equal(stage.statementTimeoutMs,120000);
    assert.equal(event.diagnostics[0].stage,'select-service-days');
    assert.ok(!JSON.stringify(event).includes('fixture-sensitive-message'));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM operations.expected_service_day WHERE service_date=$1::date',[day])).rows[0].n,0);
    // The next real materialization exceeds the ordinary 5s statement
    // budget. The trigger checks the effective PostgreSQL setting, and
    // the same native connection must restore its original timeout.
    await admin.query("CREATE OR REPLACE FUNCTION operations.audit_finalization_failure() RETURNS trigger LANGUAGE plpgsql AS $audit$ BEGIN IF (SELECT setting::int FROM pg_settings WHERE name='statement_timeout') <> 120000 THEN RAISE EXCEPTION 'unexpected scoped timeout'; END IF; PERFORM pg_sleep(5.5); RETURN NEW; END; $audit$");
    const recoveredSample=await sample({instants:[nextMorning.toISOString()],pilotRetention:false,statementTimeoutMs:5000},'finalize-recovered','maintenance');
    const recovered=recoveredSample.result;recoveredWire=recoveredSample.wire;
    assert.equal(recovered.report.finalizationAttempts,1);assert.equal(recovered.report.operationFailures,0);
    assert.equal(recovered.statementTimeoutMs,5000,'commit restores session timeout');
    const recoveredEvent=recovered.events.find(e=>e.kind==='finalize');
    assert.equal(recoveredEvent.success,true);
    const slow=recoveredEvent.diagnostics.find(e=>e.stage==='materialize-expected-service-day');
    assert.equal(slow.statementTimeoutMs,120000);assert.equal(slow.status,'materialized');assert.ok(slow.durationMs>5000);
    assert.equal(recoveredEvent.diagnostics.find(e=>e.stage==='finalize-service-day').status,'verified');
    console.log('AUTOMATIC FINALIZATION SCOPED TIMEOUT, FAILURE DIAGNOSTICS AND RECOVERY OK '+JSON.stringify({failed:stage,recovered:slow,restoredTimeoutMs:recovered.statementTimeoutMs}));
   }finally{
    await admin.query('DROP TRIGGER audit_finalization_failure ON operations.expected_service_day');
    await admin.query('DROP FUNCTION operations.audit_finalization_failure()');
   }
  }finally{await admin.query(timetable);}
  storage.finalized=await physicalStorage(admin);
  const final=await sample([{kind:'finalize',serviceDate:day,now:nextMorning.toISOString(),limit:7}],'finalize');

  assert.deepEqual(final.reports[0].errors,[]);
  assert.equal(final.reports[0].serviceDays[0].status,'already_verified');
  const verified=await fingerprint(pool,day);
  const repeated=await sample([{kind:'finalize',serviceDate:day,now:nextMorning.toISOString(),limit:7}],'finalize-repeat');
  assert.deepEqual(repeated.reports[0].errors,[]);
  assert.equal(repeated.reports[0].serviceDays[0].status,'already_verified');
  assert.deepEqual(await fingerprint(pool,day),verified);
  assert.ok(aggregated.canonical&&verified.canonical);
  const before=await usage(pool);assert.ok(before.evidence>0&&before.payloads>0);
  const early=await sample([{kind:'pilot-retention',now:new Date(nextMorning.getTime()+23*3600000).toISOString()}],'retention-early');
  const partition='stop_evidence_'+day.replaceAll('-','');
  assert.equal(early.reports[0].status,'completed');assert.ok(!early.reports[0].dropped.includes(partition));
  assert.equal((await usage(pool)).evidence,before.evidence);
  const late=await sample([{kind:'pilot-retention',now:new Date(nextMorning.getTime()+25*3600000).toISOString()}],'retention-late');
  assert.equal(late.reports[0].status,'completed');assert.ok(late.reports[0].dropped.includes(partition));
  const after=await usage(pool);assert.equal(after.evidence,0);
  storage.retained=await physicalStorage(admin);
  assert.deepEqual(await fingerprint(pool,day),verified);
  const stored=(await pool.query("SELECT status,source_checksum,aggregate_checksum FROM operations.service_day_finalization WHERE service_date=$1::date AND aggregate_algorithm_version='aggregate-v1'",[day])).rows[0];
  assert.equal(stored.status,'verified');assert.equal(stored.source_checksum,verified.canonical);assert.equal(stored.aggregate_checksum,verified.daily);
  const loop=await sample({instants:[date+'T12:00:00Z',date+'T12:01:00Z'],pilotRetention:false},'maintenance','maintenance');
  assert.deepEqual(loop.result.report,{cyclesAttempted:2,operationFailures:0,finalizationAttempts:0,stoppedBySignal:false});
  assert.equal(loop.result.events.length,6);
  assert.ok(loop.result.events.every(e=>e.success));
  assert.deepEqual(await fingerprint(pool,day),verified);
  const doctor=await nativeDoctor(pool,dir);
  const live=await liveMaintenance();
  const data={seeded,aggregate,final,repeated,early,late,loop,live,doctor,before,after,verified,recoveredWire,storage};
  const md=['# Native automatic analytics and retention','','| Scenario | Peak RSS MiB | CPU ms | Work ms |','|---|---:|---:|---:|',...Object.entries({seeded,aggregate,final,early,late,loop}).map(([k,v])=>'| '+[k,v.rssMiB.toFixed(2),v.cpuMs.toFixed(0),v.workMs.toFixed(2)].join(' | ')+' |'),'', 'PostgreSQL local protocol bytes (finalization includes the deliberate slow-statement regression):', JSON.stringify({seeded:seeded.wire,aggregate:aggregate.wire,recovered:recoveredWire,final:final.wire,early:early.wire,late:late.wire,loop:loop.wire}), '', 'Physical allocated bytes by stage/schema:',JSON.stringify(storage)].join('\n')+'\n';
  writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
  console.log('NATIVE ANALYTICS AND RETENTION OK');console.log(md);
 }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
await main();
