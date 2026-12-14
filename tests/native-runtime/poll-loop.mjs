import { incidentsBenchmark } from './incidents.mjs';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as tcpServer,connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm,readFile,readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
const output=resolve('rust-loop-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
async function startNative(settings,spoolPath,tag,env=process.env){
 const file=join(output,tag+'.json');writeFileSync(file,JSON.stringify(settings));
 const child=spawn(binary,['poll-loop',file,'1',spoolPath],{env});
 let stdout='',stderr='';
 child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
 const result=new Promise((resolve,reject)=>{
  child.on('error',reject);child.on('close',(code,signal)=>{
   if(code!==0){reject(Error('native '+tag+' exit '+code+' '+signal+' '+stderr));return}
   try{resolve(JSON.parse(stdout))}catch(e){reject(e)}
  });
 });
 // Install a handler immediately so a fast failure cannot become unhandled.
 result.catch(()=>{});
 const kill=setTimeout(()=>child.kill('SIGKILL'),30000);kill.unref();
 result.finally(()=>clearTimeout(kill)).catch(()=>{});
 return {child,result};
}
async function outageAndSignal(pool,dir,workload){
 const url=new URL(process.env.TEST_WORKER_DATABASE_URL);
 assert.equal(url.hostname,'127.0.0.1');
 const upstreamPort=Number(url.port);
 assert.ok(upstreamPort>0);
 let online=true,received=0;
 const sockets=new Set();
 const proxy=tcpServer(client=>{
  if(!online){client.destroy();return}
  const upstream=connect({host:'127.0.0.1',port:upstreamPort});
  sockets.add(client);sockets.add(upstream);
  const close=()=>{client.destroy();upstream.destroy();sockets.delete(client);sockets.delete(upstream)};
  client.on('error',close);upstream.on('error',close);
  client.on('close',close);upstream.on('close',close);
  client.pipe(upstream);upstream.pipe(client);
 });
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
 const server=createServer((req,res)=>{
  const i=received++;
  if(req.url==='/outage'&&i===2){online=false;for(const socket of [...sockets])socket.destroy();}
  if(req.url==='/outage'&&i===4)online=true;
  const body=workload.feeds[Math.min(i,workload.feeds.length-1)].trip_updates;
  res.writeHead(200,{'Content-Type':'application/x-protobuf'}).end(body);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const endpoint='http://127.0.0.1:'+server.address().port;
 const base={cycles:8,cycleIntervalMs:150,alertIntervalMs:1000,requestTimeoutMs:1000,maxResponseBytes:33554432,endpoints:[{kind:'trip_updates',enabled:true,url:endpoint+'/outage'}]};
 const pollCount=async()=>Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count);
 let running;
 try{
  const before=await pollCount();
  url.port=String(proxy.address().port);
  running=await startNative(base,join(dir,'outage.sqlite'),'outage',{...process.env,TEST_WORKER_DATABASE_URL:url.toString()});
  const outage=await running.result;running=undefined;
  const q=outage.result.report;
  assert.equal(q.cyclesAttempted,8);assert.equal(q.successfulCycles,8);assert.equal(received,8);
  assert.ok(q.spooledFeeds>=2,JSON.stringify(q));assert.equal(q.replayedFeeds,q.spooledFeeds);
  assert.equal(q.postgresPersistedFeeds+q.replayedFeeds,8);
  assert.equal(outage.result.spoolPending,0);assert.equal(outage.result.spoolDropped,0);
  assert.equal(await pollCount(),before+8);
  console.log('REAL TCP OUTAGE AND ORDERED REPLAY OK '+JSON.stringify(q));
  // SIGTERM during idle wait: first poll must already be durable.
  received=0;const start=await pollCount();
  running=await startNative({...base,cycles:100,cycleIntervalMs:10000,endpoints:[{kind:'trip_updates',enabled:true,url:endpoint+'/signal'}]},join(dir,'signal.sqlite'),'signal');
  for(let i=0;i<200&&await pollCount()===start;i++)await sleep(25);
  assert.equal(await pollCount(),start+1);
  const began=performance.now();
  assert.ok(running.child.kill('SIGTERM'));
  const signal=await running.result;running=undefined;
  const shutdownMs=performance.now()-began;
  assert.equal(signal.result.report.stoppedBySignal,true);
  assert.equal(signal.result.report.cyclesAttempted,1);
  assert.equal(signal.result.spoolPending,0);
  assert.equal(await pollCount(),start+1);assert.equal(received,1);
  assert.ok(shutdownMs<3000,JSON.stringify({shutdownMs}));
  console.log('SIGTERM DURABLE SHUTDOWN OK '+JSON.stringify({shutdownMs,report:signal.result.report}));
  return {outage:outage.result,signal:signal.result,shutdownMs};
 }finally{
  if(running){running.child.kill('SIGKILL');await running.result.catch(()=>{});}
  for(const socket of [...sockets])socket.destroy();
  server.closeAllConnections();
  await Promise.all([new Promise(resolve=>server.close(resolve)),new Promise(resolve=>proxy.close(resolve))]);
 }
}

async function activeHttpShutdown(pool,dir){
 let requested,received=0;
 const entered=new Promise(resolve=>requested=resolve);
 const server=createServer((req,res)=>{
  received++;res.writeHead(200,{'Content-Type':'application/x-protobuf'});res.write(Buffer.from([0]));requested();
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 let running;
 try{
  const before=Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count);
  running=await startNative({cycles:100,cycleIntervalMs:10000,alertIntervalMs:10000,requestTimeoutMs:2000,maxResponseBytes:33554432,endpoints:[{kind:'trip_updates',enabled:true,url:'http://127.0.0.1:'+server.address().port+'/slow'}]},join(dir,'active-http.sqlite'),'active-http');
  await Promise.race([entered,running.result.then(()=>{throw Error('poll exited before request')})]);
  const began=performance.now();assert.ok(running.child.kill('SIGTERM'));
  const r=await running.result;running=undefined;
  const shutdownMs=performance.now()-began,q=r.result.report;
  assert.equal(q.stoppedBySignal,true);assert.equal(q.cyclesAttempted,1);assert.equal(q.successfulCycles,0);
  assert.equal(q.postgresPersistedFeeds,1);assert.equal(received,1);assert.equal(r.result.spoolPending,0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count),before+1);
  assert.ok(shutdownMs<4000,JSON.stringify({shutdownMs}));
  console.log('ACTIVE HTTP SHUTDOWN DURABLE FAILED POLL OK '+JSON.stringify({shutdownMs,report:q}));
  return {shutdownMs,report:q};
 }finally{
  if(running){running.child.kill('SIGKILL');await running.result.catch(()=>{});}
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
 }
}

async function serviceCandidate(pool,dir,workload){
 const server=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/x-protobuf'}).end(workload.feeds[0].trip_updates);});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const env={...process.env,ATODOTREN_NATIVE_EXPERIMENT:'true',DATABASE_URL:process.env.TEST_WORKER_DATABASE_URL,DATABASE_SSL_MODE:'disable',DATABASE_CA_CERT_PATH:'',GTFS_RT_TRIP_UPDATES_ENABLED:'true',GTFS_RT_TRIP_UPDATES_URL:'http://127.0.0.1:'+server.address().port+'/trips',GTFS_RT_VEHICLE_POSITIONS_ENABLED:'false',GTFS_RT_SERVICE_ALERTS_ENABLED:'false',GTFS_RT_CYCLE_INTERVAL_MS:'10000',SQLITE_SPOOL_PATH:join(dir,'service.sqlite'),SQLITE_SPOOL_MAX_BYTES:'67108864',HEARTBEAT_URL:'',SMTP_HOST:'',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:''};
 function reject(overrides){
  const r=spawnSync(binary,['ingest','--once'],{encoding:'utf8',env:{...env,...overrides},timeout:5000});
  assert.notEqual(r.status,0);assert.equal(r.signal,null);
 }
 let child;
 try{
  reject({ATODOTREN_NATIVE_EXPERIMENT:'false'});
  reject({DATABASE_URL:'postgresql://atodotren_worker:placeholder@127.0.0.1/not_audit'});
  reject({GTFS_RT_TRIP_UPDATES_URL:'https://example.invalid/feed'});
  reject({SMTP_HOST:'example.invalid'});
  const before=Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count);
  child=spawn(binary,['ingest'],{env});let out='',err='',signaled=false,started;
  const timeout=setTimeout(()=>child.kill('SIGKILL'),30000);timeout.unref();
  const stopped=await new Promise((resolve,reject)=>{
   child.stdout.on('data',d=>out+=d);
   child.stderr.on('data',d=>{err+=d;if(!signaled&&err.includes('ingest.cycle')){signaled=true;started=performance.now();child.kill('SIGTERM');}});
   child.on('error',reject);child.on('close',(code,signal)=>{clearTimeout(timeout);if(code!==0){reject(Error('ingest '+code+' '+signal+' '+err));return}resolve(JSON.parse(out))});
  });
  assert.equal(stopped.report.cyclesAttempted,1);
  assert.equal(stopped.report.successfulCycles,1);
  assert.equal(stopped.report.stoppedBySignal,true);
  assert.equal(stopped.report.postgresPersistedFeeds,1);
  assert.equal(stopped.spoolPending,0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count),before+1);
  const shutdownMs=performance.now()-started;assert.ok(shutdownMs<3000);
  console.log('NATIVE INGEST SERVICE CANDIDATE OK '+JSON.stringify({shutdownMs,report:stopped.report}));
  return {shutdownMs,report:stopped.report};
 }finally{if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}

// Exercise the actual service and local archive child, not an audit-only writer.
async function archiveCandidate(pool,dir,workload){
 const raw=Buffer.from(workload.feeds[0].trip_updates),malformed=Buffer.from([255,255,255]);
 let requests=0,mode='edge',pid,child;
 const server=createServer((req,res)=>{
  requests++;
  if(mode==='edge'){
   if(requests===1){res.writeHead(503).end();return}
   if(requests===3){res.writeHead(200).end(malformed);return}
   if(requests===4){res.writeHead(200,{'Content-Length':33554433}).end();return}
  }
  res.writeHead(200,{'Content-Type':'application/x-protobuf'}).end(raw);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const env={...process.env,ATODOTREN_NATIVE_EXPERIMENT:'true',ATODOTREN_NATIVE_PRODUCTION:'false',
  DATABASE_URL:process.env.TEST_WORKER_DATABASE_URL,DATABASE_SSL_MODE:'disable',DATABASE_CA_CERT_PATH:'',
  GTFS_RT_TRIP_UPDATES_ENABLED:'true',GTFS_RT_TRIP_UPDATES_URL:'http://127.0.0.1:'+server.address().port+'/trips?secret=fixture',
  GTFS_RT_VEHICLE_POSITIONS_ENABLED:'false',GTFS_RT_SERVICE_ALERTS_ENABLED:'false',GTFS_RT_CYCLE_INTERVAL_MS:'100',
  SQLITE_SPOOL_MAX_BYTES:'67108864',HEARTBEAT_URL:'',SMTP_HOST:'',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:'',
  ARCHIVE_SPOOL_MIN_FREE_BYTES:'0',ARCHIVE_SPOOL_MAX_BYTES:'67108864'};
 function launch(name,cycles,overrides={}){
  const archive=join(dir,'archive-'+name);
  child=spawn(binary,['ingest'],{env:{...env,SQLITE_SPOOL_PATH:join(dir,'archive-'+name+'.sqlite'),ARCHIVE_SPOOL_PATH:archive,ATODOTREN_AUDIT_CYCLES:String(cycles),...overrides}});
  let out='',err='';
  child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);
  const done=new Promise((resolve,reject)=>{
   child.on('error',reject);child.on('close',(code,signal)=>code===0?resolve(JSON.parse(out)):reject(Error('archive runtime '+code+' '+signal+' '+err)));
  });
  done.catch(()=>{});
  const kill=setTimeout(()=>{if(child&&child.exitCode===null)child.kill('SIGKILL');},45000);kill.unref();
  done.finally(()=>clearTimeout(kill)).catch(()=>{});
  return {archive,done};
 }
 async function waitFor(fn,timeout=10000){
  const until=performance.now()+timeout;
  do{const result=await fn();if(result)return result;await sleep(25);}while(performance.now()<until);
  throw Error('archive test timed out');
 }
 async function metadata(path){
  const ids=await readdir(join(path,'ready'));
  return Promise.all(ids.map(async id=>({id,...JSON.parse(await readFile(join(path,'ready',id,'metadata.json'),'utf8'))})));
 }
 async function children(parent){
  try{
   const tasks=await readdir('/proc/'+parent+'/task');
   const pids=new Set();
   for(const t of tasks){try{for(const n of (await readFile('/proc/'+parent+'/task/'+t+'/children','utf8')).trim().split(/\s+/))if(/^\d+$/.test(n))pids.add(Number(n));}catch{/* Process may have exited between discovery and inspection. */}}
   for(const n of pids){try{if((await readFile('/proc/'+n+'/cmdline','utf8')).includes('archive-producer'))return n;}catch{/* Process may have exited between discovery and inspection. */}}
  }catch{/* Process may have exited between discovery and inspection. */}
  return null;
 }
 try{
  const edge=launch('edge',4);
  const result=await edge.done;child=undefined;
  assert.equal(requests,5);
  assert.equal(result.report.postgresPersistedFeeds,4);
  assert.equal(result.report.archive.committed,5,JSON.stringify(result));
  assert.equal(result.report.archive.rejected,0);
  assert.equal(result.report.archive.pending,0);
  const entries=await metadata(edge.archive);
  assert.equal(entries.length,5);
  assert.deepEqual(entries.map(m=>[m.outcome,m.attempt,m.httpStatus]).sort(),[
    ['http-error',1,503],['success',2,200],['success',1,200],['too-large',1,200],['success',1,200],
  ].sort());
  assert.ok(entries.every(m=>!m.url.includes('?')));
  const payloads=[];
  for(const m of entries.filter(m=>m.sha256!==null)){
   const body=await readFile(join(edge.archive,'ready',m.id,'payload.bin'));
   assert.equal(createHash('sha256').update(body).digest('hex'),m.sha256);
   payloads.push(body.toString('hex'));
  }
  assert.deepEqual(payloads.sort(),[raw,raw,malformed].map(b=>b.toString('hex')).sort());
  const status=JSON.parse(await readFile(join(edge.archive,'producer.json'),'utf8'));
  assert.ok(status.committed.trip_updates>=status.startedAtMs);
  // A deliberately stalled archive process must not block live PostgreSQL.
  mode='blocked';requests=0;
  const blocked=launch('blocked',32,{GTFS_RT_CYCLE_INTERVAL_MS:'200',DATABASE_SECRET_FIXTURE:'must-not-cross-child'});
  pid=await waitFor(()=>children(child.pid));
  const childEnv=(await readFile('/proc/'+pid+'/environ','utf8')).split('\0').filter(Boolean);
  assert.deepEqual(childEnv,['ATODOTREN_ARCHIVE_CHILD=1']);
  await waitFor(async()=>{try{return (await metadata(blocked.archive)).length>0}catch{return false}});
  process.kill(pid,'SIGSTOP');
  const before=requests;
  await waitFor(()=>requests>=before+12);
  process.kill(pid,'SIGCONT');pid=undefined;
  const drained=await blocked.done;child=undefined;
  const a=drained.report.archive;
  assert.equal(drained.report.successfulCycles,32,JSON.stringify(drained));
  assert.equal(drained.report.postgresPersistedFeeds,32);
  assert.equal(requests,32);assert.ok(a.rejected>0,JSON.stringify(a));assert.equal(a.pending,0);
  assert.ok(a.peakCount<=8&&a.peakBytes<=64*1024*1024);
  assert.equal(a.committed+a.rejected,32,JSON.stringify(a));
  assert.equal((await metadata(blocked.archive)).length,a.committed);
  assert.equal(JSON.parse(await readFile(join(blocked.archive,'capture-last-rejected.json'),'utf8')).code,'capture-rejected');
  // A quota rejection is not an ingestion failure.
  requests=0;mode='quota';
  const quota=launch('quota',3,{ARCHIVE_SPOOL_MAX_BYTES:'16384'});
  const full=await quota.done;child=undefined;
  assert.equal(full.report.successfulCycles,3);
  assert.equal(full.report.archive.committed,0);assert.equal(full.report.archive.rejected,3);
  assert.equal(requests,3);
  assert.equal(JSON.parse(await readFile(join(quota.archive,'capture-last-rejected.json'),'utf8')).code,'capture-rejected');
  console.log('NATIVE ARCHIVE LIVE SERVICE OK '+JSON.stringify({edge:result.report.archive,blocked:a,quota:full.report.archive}));
  return {edge:result.report.archive,blocked:a,quota:full.report.archive};
 }finally{
  if(pid)try{process.kill(pid,'SIGCONT')}catch{/* Process may have exited between discovery and inspection. */}
  if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
 }
}
async function report(){
 mkdirSync(output,{recursive:true});
 const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-loop-'));
 let server;
 try{
  await importFixture(pool,dir);
  const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
  await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
  const cycles=8,trains=120,workload=prepareFeeds({date,scenario:'running',trains,count:cycles});
  const counts={trip_updates:0,vehicle_positions:0,service_alerts:0};
  let failures=0,heartbeats=0;
  server=createServer((req,res)=>{
   if(req.url==='/heartbeat'){heartbeats++;res.writeHead(heartbeats===2?503:204).end();return;}
   const kind=req.url.slice(1);
   if(!(kind in counts)){res.writeHead(404).end();return}
   // One retryable error then success, one permanent failed poll.
   if(kind==='trip_updates'&&counts[kind]===0&&failures===0){failures++;res.writeHead(503).end();return;}
   const i=counts[kind]++;
   if(kind==='vehicle_positions'&&i===2){res.writeHead(404).end();return;}
   const body=workload.feeds[Math.min(i,cycles-1)][kind];
   res.writeHead(200,{'Content-Type':'application/x-protobuf'}).end(body);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const file=join(output,'fixture.json'),time=join(output,'native.time');
  writeFileSync(file,JSON.stringify({cycles,cycleIntervalMs:100,alertIntervalMs:180,requestTimeoutMs:2000,maxResponseBytes:33554432,heartbeatUrl:'http://127.0.0.1:'+port+'/heartbeat',endpoints:Object.keys(counts).map(kind=>({kind,enabled:true,url:'http://127.0.0.1:'+port+'/'+kind}))}));
  const r=await new Promise((resolve,reject)=>{
   const child=spawn('/usr/bin/time',['-f','%U %S %M %e','-o',time,binary,'poll-loop',file,'1',join(dir,'spool.sqlite')]);
   const stdout=[],stderr=[];child.stdout.on('data',d=>stdout.push(d));child.stderr.on('data',d=>stderr.push(d));child.on('error',reject);child.on('close',status=>resolve({status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()}));
  });
  assert.equal(r.status,0,r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  const q=result.report;
  assert.equal(heartbeats,cycles-1);assert.equal(result.heartbeatFailed,1);assert.equal(result.heartbeatDelivered,cycles-2);
  assert.equal(q.cyclesAttempted,cycles);assert.equal(q.successfulCycles,cycles-1);
  assert.equal(counts.trip_updates,cycles);assert.equal(counts.vehicle_positions,cycles);
  assert.ok(counts.service_alerts>=1&&counts.service_alerts<=cycles);
  assert.equal(q.postgresPersistedFeeds,counts.trip_updates+counts.vehicle_positions+counts.service_alerts);
  assert.equal(q.matchedMadrid,(cycles*2-1)*trains);
  assert.equal(q.unmatched,0);assert.equal(q.invalid,0);assert.equal(result.spoolPending,0);assert.equal(result.spoolDropped,0);
  const poll=(await pool.query("SELECT result_class,count(*)::integer AS n FROM ingest.poll_run GROUP BY result_class ORDER BY result_class")).rows;
  assert.deepEqual(poll,[{result_class:'http_4xx',n:1},{result_class:'success',n:q.postgresPersistedFeeds-1}]);
  const health=(await pool.query("SELECT consecutive_failures,last_durable_cycle_at IS NOT NULL AS durable,last_postgres_cycle_at IS NOT NULL AS postgres,last_heartbeat_at IS NOT NULL AS heartbeat,spool_pending_count::integer FROM operations.ingest_health WHERE singleton")).rows[0];
  assert.deepEqual(health,{consecutive_failures:0,durable:true,postgres:true,heartbeat:true,spool_pending_count:0});
  assert.ok(Number((await pool.query("SELECT count(*) FROM ingest.stop_evidence")).rows[0].count)>0);
  assert.ok(Number((await pool.query("SELECT count(*) FROM ingest.live_vehicle_state")).rows[0].count)>0);
  const incidentsBefore=(await pool.query("SELECT incident_key,is_open,occurrence_count,last_notified_at IS NOT NULL AS notified FROM operations.notification_incident WHERE incident_key IN ('heartbeat.failure','ingest.repeated_failure') ORDER BY incident_key")).rows;
  assert.deepEqual(incidentsBefore,[
   {incident_key:'heartbeat.failure',is_open:false,occurrence_count:1,notified:false},
   {incident_key:'ingest.repeated_failure',is_open:false,occurrence_count:1,notified:false},
  ]);
  console.log('POLL LOOP INCIDENT OBSERVATIONS OK');
  const lifecycle=await outageAndSignal(pool,dir,workload);
  const service=await serviceCandidate(pool,dir,workload);
  const activeHttp=await activeHttpShutdown(pool,dir);
  const archive=await archiveCandidate(pool,dir,workload);
  const incidents=await incidentsBenchmark(pool,output);
  const metrics={...result,lifecycle,service,activeHttp,archive,incidents:incidents.result.observations.length,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall,counts};
  const md=['# Native local HTTP polling loop','',JSON.stringify(metrics,null,2)].join('\n')+'\n';
  writeFileSync(join(output,'report.json'),JSON.stringify(metrics,null,2));writeFileSync(join(output,'report.md'),md);
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
  console.log('NATIVE HTTP LOOP OK');console.log(JSON.stringify(metrics));
 }finally{
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});
 }
}
await report();
