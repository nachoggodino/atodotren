// Concurrent worker + maintenance audit with isolated PostgreSQL per runtime.
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync,readdirSync } from 'node:fs';
import { mkdtemp,rm,readdir,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { prepareDatabase,workerPool,importFixture,prepareFeeds,stopsPerTrip,buildTransferFixture } from '../../tests/helpers/resource-audit-workload.mjs';
import { OutageSpool,runIngest } from '@atodotren/gtfs-realtime';
import { runMaintenance } from '@atodotren/worker/maintenance';
import { canonicalizeJourneys,closeJourneys } from '@atodotren/canonical-journeys';
import { aggregateDirty } from '@atodotren/worker/analytics';
const metricKeys=['journeysCreated','journeysUpdated','journeysClosed','journeyStopsMaterialized','scopesAttempted','succeeded','noops','failed'];

const output=resolve('rust-soak-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const role=process.argv[2],runtime=process.argv[3];
function numberEnv(key,defaultValue,min,max){
 const raw=process.env[key]??String(defaultValue);
 assert.match(raw,/^[0-9]+$/,key);
 const n=Number(raw);assert.ok(Number.isSafeInteger(n)&&n>=min&&n<=max,key);return n;
}
const cycles=numberEnv('SOAK_CYCLES',60,20,600);
const trains=numberEnv('SOAK_TRAINS',120,12,800);
const interval=numberEnv('SOAK_INTERVAL_MS',1000,100,10000);
const maintenanceInterval=numberEnv('SOAK_MAINTENANCE_INTERVAL_MS',2000,1000,30000);
const clockTicks=Number(spawnSync('getconf',['CLK_TCK'],{encoding:'utf8'}).stdout.trim());
assert.ok(clockTicks>0);
async function tsChild(settings,kind){
 const pool=workerPool(),controller=new AbortController();
 process.on('SIGTERM',()=>controller.abort());process.on('SIGINT',()=>controller.abort());
 try{
  if(kind==='maintenance'){
   let counts={};
   const measured=fn=>async opts=>{const report=await fn(opts);counts=Object.fromEntries(metricKeys.filter(k=>Number.isSafeInteger(report[k])).map(k=>[k,report[k]]));return report;};
   const report=await runMaintenance({pool,intervalMs:settings.maintenanceInterval,finalizeAfter:settings.after,finalizeBefore:settings.before,pilotRetention:false,signal:controller.signal,
    canonicalize:measured(canonicalizeJourneys),closeJourneys:measured(closeJourneys),aggregate:measured(aggregateDirty),
    onEvent:(event,fields)=>{if(event==='maintenance.operation_completed'||event==='maintenance.operation_failed'){
     console.error(JSON.stringify({event:'maintenance.operation',kind:fields.kind,durationMs:fields.durationMs,success:event==='maintenance.operation_completed',counts}));counts={};
    }}});
   console.log(JSON.stringify(report));
  }else{
   const spool=new OutageSpool(settings.spool,64*1024*1024);
   try{
    const report=await runIngest({pool,spool,cycles:settings.cycles,signal:controller.signal,config:{
     endpoints:settings.endpoints,requestTimeoutMs:5000,maxResponseBytes:33554432,cycleIntervalMs:settings.interval,alertIntervalMs:1,
     failureThreshold:3,matchingRateMinimum:0.02,matchingRateRecoveryMinimum:0.05,matchingRecoveryThreshold:3,malformedRateMaximum:0.25,spoolWarningRatio:0.75,staleAfterMs:120000,
    }});
    console.log(JSON.stringify({report,spoolPending:spool.stats().pendingCount,spoolDropped:spool.stats().droppedCount}));
   }finally{spool.close();}
  }
 }finally{await pool.end();}
}
function proc(pid,pss){
 try{
  const stat=readFileSync('/proc/'+pid+'/stat','utf8');const f=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/);
  const status=readFileSync('/proc/'+pid+'/status','utf8');
  const rss=Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]??0)/1024;
  if(!rss)return null;
  let proportional=null;
  if(pss){try{const match=readFileSync('/proc/'+pid+'/smaps_rollup','utf8').match(/^Pss:\s+(\d+)/m);if(match)proportional=Number(match[1])/1024;}catch{/* Optional process sample or non-JSON log line. */}}
  return {rssMiB:rss,pssMiB:proportional,cpuMs:(Number(f[11])+Number(f[12]))*1000/clockTicks};
 }catch{return null;}
}
// Count all worker descendants (including a child spawned from a Rust
// thread rather than the process leader). CPU retains sampled exited PIDs.
function treeSample(pid,pss,cpuSeen){
 const root=proc(pid,pss);
 if(!root)return null;
 const visited=new Set([pid]),todo=[pid],metrics=[root];
 cpuSeen.set(pid,Math.max(cpuSeen.get(pid)??0,root.cpuMs));
 while(todo.length){
  const parent=todo.pop();
  try{
   for(const t of readdirSync('/proc/'+parent+'/task')){
    try{
     for(const raw of readFileSync('/proc/'+parent+'/task/'+t+'/children','utf8').trim().split(/\s+/)){
      if(!/^\d+$/.test(raw))continue;
      const child=Number(raw);if(visited.has(child))continue;
      visited.add(child);todo.push(child);
      const m=proc(child,pss);if(m){metrics.push(m);cpuSeen.set(child,Math.max(cpuSeen.get(child)??0,m.cpuMs));}
     }
    }catch{/* Optional process sample or non-JSON log line. */}
   }
  }catch{/* Optional process sample or non-JSON log line. */}
 }
 return {rssMiB:metrics.reduce((a,x)=>a+x.rssMiB,0),pssMiB:metrics.every(x=>x.pssMiB!==null)?metrics.reduce((a,x)=>a+x.pssMiB,0):null,
  cpuMs:[...cpuSeen.values()].reduce((a,b)=>a+b,0),descendants:metrics.length-1};
}
function launch(command,args,env){
 const child=spawn(command,args,{env});let stdout='',stderr='',exited=false,partial='';const operations={};
 const observe=e=>{if(!['canonicalize','close-journeys','aggregate','finalize','pilot-retention'].includes(e.kind)||!Number.isFinite(e.durationMs)||e.durationMs<0)return;
  const o=operations[e.kind]??={attempts:0,failures:0,totalWallMs:0,maxWallMs:0,counts:{}};
  o.attempts++;if(!e.success)o.failures++;o.totalWallMs+=e.durationMs;o.maxWallMs=Math.max(o.maxWallMs,e.durationMs);
  for(const k of metricKeys)if(Number.isSafeInteger(e.counts?.[k]))o.counts[k]=(o.counts[k]??0)+e.counts[k];
 };
 child.stdout.on('data',d=>stdout+=d);
 child.stderr.on('data',d=>{stderr=(stderr+d).slice(-16000);partial+=d.toString();let i;
  while((i=partial.indexOf('\n'))!==-1){const line=partial.slice(0,i);partial=partial.slice(i+1);try{const e=JSON.parse(line);if(e.event==='maintenance.operation')observe(e);else if(e.event==='maintenance.cycle')for(const op of e.operations??[])observe(op);}catch{/* Optional process sample or non-JSON log line. */}}
  if(partial.length>65536)partial='';
 });
 const done=new Promise((res,rej)=>{
  child.on('error',rej);child.on('close',(code,signal)=>{exited=true;if(code!==0){rej(Error(command+' '+code+' '+signal+' '+stderr));return}
   try{res(JSON.parse(stdout))}catch(e){rej(Error('invalid child report '+stdout.slice(-2000)+' '+stderr,{cause:e}))}
  });
 });
 done.catch(()=>{});
 return {child,done,operations,get exited(){return exited}};
}
function median(xs){if(!xs.length)return null;const sorted=[...xs].sort((a,b)=>a-b);return sorted[Math.floor(sorted.length/2)]}
function summarize(samples,k){
 const xs=samples.map(s=>s[k]).filter(Boolean);
 const warm=samples.filter(s=>s.elapsedMs>=10000).map(s=>s[k]).filter(Boolean);
 assert.ok(xs.length&&warm.length,'missing live resource samples: '+k);
 const first=warm.slice(0,Math.ceil(warm.length/3));
 const last=warm.slice(-Math.ceil(warm.length/3));
 return {sampleCount:xs.length,warmFirstMedianRssMiB:median(first.map(x=>x.rssMiB)),warmLastMedianRssMiB:median(last.map(x=>x.rssMiB)),peakRssMiB:Math.max(...xs.map(x=>x.rssMiB)),warmMedianRssMiB:median(warm.map(x=>x.rssMiB)),warmMedianPssMiB:median(warm.map(x=>x.pssMiB).filter(x=>x!==null)),cpuMs:Math.max(...xs.map(x=>x.cpuMs))};
}
// The production runtime is measured through the same calibrated PostgreSQL
// wire meter used by the legacy transfer audit. Only service connections go
// through the meters: fixtures, drain queries and snapshots are excluded.
async function storageSnapshot(admin){
 const result=await admin.query(`SELECT n.nspname AS schema,
   COALESCE(sum(pg_total_relation_size(c.oid)),0)::text AS bytes
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE c.relkind IN ('r','m') AND n.nspname IN
     ('gtfs_static','ingest','core','analytics','operations')
   GROUP BY n.nspname ORDER BY n.nspname`);
 return Object.fromEntries(result.rows.map(row=>[row.schema,Number(row.bytes)]));
}
async function audit(){
 assert.ok(['ts','rust','rust-archive'].includes(runtime));
 const archiveEnabled=runtime==='rust-archive';
 mkdirSync(output,{recursive:true});
 const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'native-soak-'));
 let server,worker,maintenance,timer,workerMeter,maintenanceMeter,storageBefore;
 try{
  await importFixture(pool,dir);
  if(process.env.SOAK_METER==='true'){
   const {createPostgresMeter}=await import('../../tests/helpers/postgres-meter.mjs');
   // Both target URLs are already validated by prepareDatabase/workerPool.
   workerMeter=await createPostgresMeter(process.env.TEST_WORKER_DATABASE_URL);
   maintenanceMeter=await createPostgresMeter(process.env.TEST_WORKER_DATABASE_URL);
   storageBefore=await storageSnapshot(admin);
  }
  // Keep the entire synthetic running workload open, regardless of runner
  // wall clock. Closure and finalization have independent differential tests.
  const date=(await admin.query('SELECT (current_date+1)::text AS date')).rows[0].date;
  const workload=prepareFeeds({date,scenario:'running',trains,count:cycles});
  const counts={trip_updates:0,vehicle_positions:0,service_alerts:0};
  server=createServer((req,res)=>{
   const kind=req.url.slice(1);
   if(!Object.hasOwn(counts,kind)){res.writeHead(404).end();return}
   const i=counts[kind]++;
   if(i>=cycles){res.writeHead(409).end();return}
   res.writeHead(200,{'Content-Type':'application/x-protobuf'}).end(workload.feeds[i][kind]);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const local=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',hour:'2-digit',hourCycle:'h23'}).format(new Date());
  const [after,before]=local==='00'?['12:00','12:01']:['00:00','00:01'];
  const spool=join(dir,'worker.sqlite');
  const endpoints=Object.keys(counts).map(kind=>({kind,enabled:true,url:'http://127.0.0.1:'+server.address().port+'/'+kind}));
  const settings={cycles,interval,maintenanceInterval,after,before,spool,endpoints};
  const file=join(dir,'settings.json');writeFileSync(file,JSON.stringify(settings));
  const env={...process.env,ATODOTREN_NATIVE_EXPERIMENT:'true',DATABASE_URL:process.env.TEST_WORKER_DATABASE_URL,DATABASE_SSL_MODE:'disable',DATABASE_CA_CERT_PATH:'',
   GTFS_RT_TRIP_UPDATES_ENABLED:'true',GTFS_RT_VEHICLE_POSITIONS_ENABLED:'true',GTFS_RT_SERVICE_ALERTS_ENABLED:'true',
   GTFS_RT_TRIP_UPDATES_URL:endpoints[0].url,GTFS_RT_VEHICLE_POSITIONS_URL:endpoints[1].url,GTFS_RT_SERVICE_ALERTS_URL:endpoints[2].url,
   GTFS_RT_CYCLE_INTERVAL_MS:String(interval),GTFS_RT_ALERT_INTERVAL_MS:'1',GTFS_RT_REQUEST_TIMEOUT_MS:'5000',SQLITE_SPOOL_PATH:spool,SQLITE_SPOOL_MAX_BYTES:'67108864',HEARTBEAT_URL:'',SMTP_HOST:'',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:'',
   MAINTENANCE_INTERVAL_MS:String(maintenanceInterval),MAINTENANCE_FINALIZE_AFTER:after,MAINTENANCE_FINALIZE_BEFORE:before,MAINTENANCE_PILOT_RETENTION:'false',ARCHIVE_SPOOL_PATH:archiveEnabled?join(dir,'archive'):'',ARCHIVE_SPOOL_MIN_FREE_BYTES:'0',ARCHIVE_SPOOL_MAX_BYTES:'536870912'};
  const start=performance.now(),samples=[];
  const workerEnv=workerMeter?{...env,DATABASE_URL:workerMeter.url,TEST_WORKER_DATABASE_URL:workerMeter.url}:env;
  const maintenanceEnv=maintenanceMeter?{...env,DATABASE_URL:maintenanceMeter.url,TEST_WORKER_DATABASE_URL:maintenanceMeter.url}:env;
  worker=runtime.startsWith('rust')?launch(binary,['ingest'],{...workerEnv,ATODOTREN_AUDIT_CYCLES:String(cycles)}):launch(process.execPath,[process.argv[1],'child','worker',file],workerEnv);
  maintenance=runtime.startsWith('rust')?launch(binary,['maintain'],maintenanceEnv):launch(process.execPath,[process.argv[1],'child','maintenance',file],maintenanceEnv);
  const workerCpu=new Map();
  timer=setInterval(()=>{
   const elapsedMs=performance.now()-start,pss=samples.length%10===0;
   const w=treeSample(worker.child.pid,pss,workerCpu),m=proc(maintenance.child.pid,pss);
   const total=w&&m?{rssMiB:w.rssMiB+m.rssMiB,pssMiB:w.pssMiB!==null&&m.pssMiB!==null?w.pssMiB+m.pssMiB:null,cpuMs:w.cpuMs+m.cpuMs}:null;
   samples.push({elapsedMs,worker:w,maintenance:m,total});
  },100);
  const deadline=setTimeout(()=>{worker.child.kill('SIGKILL');maintenance.child.kill('SIGKILL');},Math.max(180000,cycles*interval*4+120000));deadline.unref();
  let w,m;
  try{
   w=await worker.done;
   assert.ok(!maintenance.exited,'maintenance exited before ingestion completed');
   // Drain the bounded 100-journey batches before stopping maintenance.
   const pending=async()=>Number((await pool.query(`SELECT count(*) FROM (SELECT v.feed_version_id,v.source_trip_id,v.service_date::text,v.start_time
        FROM ingest.journey_evidence_version v
        WHERE true
          AND (NOT EXISTS (
            SELECT 1 FROM core.journey j WHERE j.service_date=v.service_date
              AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM v.start_time
          ) OR EXISTS (
            SELECT 1 FROM core.journey j WHERE j.service_date=v.service_date
              AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM v.start_time
              AND (j.opportunity_source='static_timetable' OR
                (j.finalized_at IS NULL AND j.evidence_version IS DISTINCT FROM v.version))
          ))
          AND EXISTS (
            SELECT 1 FROM ingest.stop_evidence e WHERE e.service_date=v.service_date
              AND e.feed_version_id=v.feed_version_id AND e.source_trip_id=v.source_trip_id
              AND e.start_time IS NOT DISTINCT FROM v.start_time
          )
        ORDER BY v.service_date,v.feed_version_id,v.source_trip_id,v.start_time) q`)).rows[0].count);
   await sleep(maintenanceInterval+500);
   for(let attempt=0;attempt<60;attempt++){
    const n=await pending();if(n===0)break;
    if(attempt%5===0)console.log('SOAK DRAIN '+JSON.stringify({runtime,remaining:n}));
    await sleep(maintenanceInterval);
   }
   assert.equal(await pending(),0,'maintenance did not drain missing or dirty journeys');
   maintenance.child.kill('SIGTERM');
   m=await maintenance.done;
  }finally{clearTimeout(deadline);clearInterval(timer);}
  const q=w.report;
  assert.equal(q.cyclesAttempted,cycles);assert.equal(q.successfulCycles,cycles);
  assert.deepEqual(counts,{trip_updates:cycles,vehicle_positions:cycles,service_alerts:cycles});
  assert.equal(q.postgresPersistedFeeds,cycles*3);assert.equal(q.matchedMadrid,cycles*trains*2);
  assert.equal(q.unmatched,0);assert.equal(q.invalid,0);assert.equal(w.spoolPending,0);assert.equal(w.spoolDropped,0);
  if(archiveEnabled){
   const a=q.archive;assert.equal(a.accepted,cycles*3);assert.equal(a.committed,cycles*3);assert.equal(a.rejected,0);assert.equal(a.pending,0);
   assert.ok(samples.some(s=>s.worker?.descendants>=1),'archive process not sampled');
   const path=join(dir,'archive','ready');
   const seen=new Map(),expected=new Map(),add=(map,k)=>map.set(k,(map.get(k)??0)+1);
   for(const feed of workload.feeds)for(const kind of Object.keys(counts)){
    add(expected,kind.replaceAll('_','-')+':'+createHash('sha256').update(feed[kind]).digest('hex'));
   }
   for(const id of await readdir(path)){
    const meta=JSON.parse(await readFile(join(path,id,'metadata.json'),'utf8'));
    const bytes=await readFile(join(path,id,'payload.bin'));
    assert.equal(meta.outcome,'success');assert.equal(meta.payloadBytes,bytes.length);assert.equal(meta.sha256,createHash('sha256').update(bytes).digest('hex'));
    add(seen,meta.source+':'+meta.sha256);
   }
   assert.deepEqual(seen,expected,'original archive feed hashes differ');
  }
  assert.ok(m.cyclesAttempted>=2);assert.equal(m.operationFailures,0,JSON.stringify(m));
  assert.equal(m.stoppedBySignal,true);
  const rows=(await pool.query("SELECT (SELECT count(*)::int FROM ingest.poll_run) AS polls,(SELECT count(*)::int FROM ingest.stop_evidence) AS evidence,(SELECT count(*)::int FROM core.journey) AS journeys,(SELECT count(*)::int FROM core.journey_stop) AS stops")).rows[0];
  console.log('SOAK ROW COUNTS '+JSON.stringify({runtime,rows}));
  assert.equal(rows.polls,cycles*3);assert.equal(rows.journeys,trains);assert.equal(rows.stops,trains*stopsPerTrip);assert.ok(rows.evidence>=trains*3);
  assert.ok(samples.length>=100);
  const closed=Number((await pool.query('SELECT count(*) FROM core.journey WHERE finalized_at IS NOT NULL')).rows[0].count);
  assert.equal(closed,0,'running workload must remain open throughout the soak');
  // Compare deterministic semantic materialization, not wall-clock capture
  // timestamps, generated ids, or sequence allocation order.
  const semantic=(await pool.query(`SELECT COALESCE(jsonb_agg(jsonb_build_array(j.source_trip_id,j.start_time,s.stop_sequence,
   s.evidence_status,s.selected_delay_seconds,s.selected_delay_source,s.renfe_arrival_delay_seconds,
   s.derived_delay_seconds,s.delay_discrepancy_seconds,s.stop_relationship,
   j.lifecycle_status,j.trip_relationship) ORDER BY j.source_trip_id,j.start_time,s.stop_sequence),'[]'::jsonb)::text AS value
   FROM core.journey_stop s JOIN core.journey j ON j.service_date=s.service_date AND j.id=s.journey_id`)).rows[0].value;
  const semanticDigest=createHash('sha256').update(semantic).digest('hex');
  for(const kind of ['canonicalize','close-journeys','aggregate']){
   const operation=maintenance.operations[kind];assert.ok(operation);
   // SIGTERM may finish the current transaction and skip remaining operations
   // in the last attempted cycle. Earlier cycles must have complete events.
   assert.ok(operation.attempts>=m.cyclesAttempted-1&&operation.attempts<=m.cyclesAttempted,kind+' operation event count');
   assert.equal(operation.failures,0);
  }
  const report={runtime,cycles,trains,interval,maintenanceInterval,serviceDate:date,semanticDigest,workerReport:q,maintenanceReport:m,maintenanceOperations:maintenance.operations,rows,
   resources:{worker:summarize(samples,'worker'),maintenance:summarize(samples,'maintenance'),combined:summarize(samples,'total')},elapsedMs:performance.now()-start};
  if(workerMeter&&maintenanceMeter){
   const wire={worker:workerMeter.snapshot(),maintenance:maintenanceMeter.snapshot()};
   for(const [service,measurement] of Object.entries(wire)){
    assert.ok(measurement.connections>0&&measurement.sentBytes>0&&measurement.receivedBytes>0&&measurement.dataRows>0,service+' missing PostgreSQL measurements');
    assert.ok(measurement.dataRowBytes<=measurement.receivedBytes,service+' invalid wire frame accounting');
   }
   const after=await storageSnapshot(admin);
   assert.ok(Object.values(after).every(Number.isSafeInteger));
   const growth=Object.fromEntries(Object.keys(after).map(schema=>[schema,after[schema]-(storageBefore[schema]??0)]));
   report.database={wire,storageBefore,storageAfter:after,storageGrowth: growth};
  }
  writeFileSync(join(output,runtime+'.json'),JSON.stringify(report,null,2));writeFileSync(join(output,runtime+'-samples.json'),JSON.stringify(samples));
  console.log('CONCURRENT SOAK OK '+JSON.stringify(report));
 }finally{
  if(timer)clearInterval(timer);
  for(const p of [worker,maintenance])if(p&&!p.exited){p.child.kill('SIGKILL');await p.done.catch(()=>{});}
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  try{
   if(workerMeter)await workerMeter.close();
   if(maintenanceMeter)await maintenanceMeter.close();
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
 }
}
if(role==='check'){
 assert.equal(typeof prepareDatabase,'function');assert.equal(typeof importFixture,'function');assert.equal(typeof runIngest,'function');assert.equal(typeof runMaintenance,'function');
 const dir=await mkdtemp(join(tmpdir(),'audit-check-'));
 try{const fixture=await buildTransferFixture(dir);assert.ok(readFileSync(fixture).length>0);}finally{await rm(dir,{recursive:true,force:true});}
 const f=prepareFeeds({date:'2026-12-10',scenario:'running',trains:12,count:1});assert.ok(f.feeds[0].trip_updates.length>0);
 const r=spawnSync(binary,['--version'],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);console.log('AUDIT HARNESS IMPORTS AND NATIVE BINARY OK');
}else if(role==='child')await tsChild(JSON.parse(readFileSync(process.argv[4],'utf8')),runtime);
else if(role==='report'){
 const ts=JSON.parse(readFileSync(join(output,'ts.json'),'utf8')),rust=JSON.parse(readFileSync(join(output,process.env.SOAK_COMPARE_ARCHIVE==='true'?'rust-archive.json':'rust.json'),'utf8'));
 assert.deepEqual(rust.rows,ts.rows,'committed row counts differ');
 assert.equal(rust.serviceDate,ts.serviceDate,'fixture service dates differ');
 assert.match(ts.semanticDigest,/^[a-f0-9]{64}$/);assert.equal(rust.semanticDigest,ts.semanticDigest,'canonical stop semantics differ');
 for(const k of ['cycles','trains','interval','maintenanceInterval'])assert.equal(rust[k],ts[k],k);
 for(const k of ['evidenceInserted','evidenceRepeated','matchedMadrid','responseBytes'])assert.equal(rust.workerReport[k],ts.workerReport[k],k);
 const rows=['# Concurrent worker + maintenance resource audit'+(rust.runtime==='rust-archive'?' (native archive enabled; TS archive disabled)':''),'',ts.cycles+' cycles, '+ts.trains+' trains, '+ts.interval+' ms cadence, independent fresh local PostgreSQL instances. CPU values sampled from /proc are lower bounds; combined peak is measured at the same instant, not the sum of separate peaks. Warm median excludes first 10 seconds. Running fixture uses tomorrow’s service date so wall-clock closure cannot distort the workload. Deterministic canonical stop semantic digest: '+ts.semanticDigest+'.','',
 '| Scope | Metric | TS | Rust | Reduction |','|---|---|---:|---:|---:|'];
 for(const scope of ['worker','maintenance','combined'])for(const [key,label] of [['peakRssMiB','Peak RSS MiB'],['warmMedianRssMiB','Warm median RSS MiB'],['warmMedianPssMiB','Warm median PSS MiB'],['warmFirstMedianRssMiB','Early warm RSS MiB'],['warmLastMedianRssMiB','Late warm RSS MiB'],['cpuMs','Sampled CPU ms']]){
  const a=ts.resources[scope][key],b=rust.resources[scope][key];
  rows.push('| '+[scope,label,a?.toFixed(2)??'n/a',b?.toFixed(2)??'n/a',a&&b!==null?((1-b/a)*100).toFixed(1)+'%':'n/a'].join(' | ')+' |');
 }
 rows.push('', 'Maintenance cycles: TS '+ts.maintenanceReport.cyclesAttempted+', Rust '+rust.maintenanceReport.cyclesAttempted+'. CPU totals are not equivalent per-operation measurements.');
 rows.push('', '## Maintenance operation timings (wall time, not CPU)', '', '| Operation | Metric | TS | Rust |','|---|---|---:|---:|');
 for(const kind of ['canonicalize','close-journeys','aggregate','finalize','pilot-retention']){
  const a=ts.maintenanceOperations?.[kind],b=rust.maintenanceOperations?.[kind];if(!a&&!b)continue;
  const vals=o=>o?{attempts:o.attempts,totalWallMs:o.totalWallMs,meanWallMs:o.totalWallMs/o.attempts,maxWallMs:o.maxWallMs,...o.counts}:{};
  const x=vals(a),y=vals(b);
  for(const k of new Set([...Object.keys(x),...Object.keys(y)]))rows.push('| '+[kind,k,x[k]?.toFixed(2)??'n/a',y[k]?.toFixed(2)??'n/a'].join(' | ')+' |');
 }
 rows.push('', 'Operation counts may differ due to concurrent evidence arriving between canonicalization cycles. Wall time includes database I/O and waits; it is not process CPU.');
 if(ts.database||rust.database){
  assert.ok(ts.database&&rust.database,'both runtimes must have database measurements');
  rows.push('','## PostgreSQL wire transfer (service connections only, local plaintext protocol)','',
   '| Service | Metric | TS reference | Rust |','|---|---|---:|---:|');
  for(const scope of ['worker','maintenance'])for(const key of ['sentBytes','receivedBytes','dataRows','dataRowBytes','serverMessages','connections']){
   rows.push('| '+[scope,key,ts.database.wire[scope][key],rust.database.wire[scope][key]].join(' | ')+' |');
  }
  rows.push('','## Physical database growth (allocated bytes, including indexes and TOAST)','',
   '| Schema | TS reference | Rust |','|---|---:|---:|');
  for(const schema of new Set([...Object.keys(ts.database.storageGrowth),...Object.keys(rust.database.storageGrowth)])){
   rows.push('| '+[schema,ts.database.storageGrowth[schema]??0,rust.database.storageGrowth[schema]??0].join(' | ')+' |');
  }
  rows.push('','These measurements establish a native reference; no numeric regression threshold is claimed until repeatability has been validated. Maintenance iteration counts may differ.');
 }
 if(rust.runtime==='rust-archive'){
  const base=JSON.parse(readFileSync(join(output,'rust.json'),'utf8'));
  assert.equal(base.semanticDigest,rust.semanticDigest);assert.deepEqual(base.rows,rust.rows);
  rows.push('','## Native archive overhead (worker process tree + maintenance, uploader excluded)','',
   '| Metric | Native without archive | Native with archive | Difference |','|---|---:|---:|---:|');
  for(const key of ['peakRssMiB','warmMedianRssMiB','warmMedianPssMiB','cpuMs']){
   const x=base.resources.combined[key],y=rust.resources.combined[key];
   rows.push('| '+[key,x?.toFixed(2)??'n/a',y?.toFixed(2)??'n/a',x!==null&&y!==null?(y-x).toFixed(2):'n/a'].join(' | ')+' |');
  }
 }
 const md=rows.join('\n')+'\n';writeFileSync(join(output,rust.runtime==='rust-archive'?'archive-report.md':'report.md'),md);console.log(md);
 if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
}else await audit();
