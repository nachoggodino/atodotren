// Real packaged native image, using only the disposable local PostgreSQL
// and HTTP fixture of the CI runner. No production config is inherited.
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';

const image='atodotren-native:audit';
assert.equal(process.env.ATODOTREN_RUNTIME_PACKAGE_CI,'true','explicit CI test flag required');
const dbUrl=process.env.TEST_WORKER_DATABASE_URL;
const url=new URL(dbUrl);
assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/atodotren_audit');assert.equal(url.username,'atodotren_worker');
const volume='atodotren-native-package-'+randomUUID();
const containers=new Set();
function docker(args,{allowFailure=false}={}){
 const r=spawnSync('docker',args,{encoding:'utf8',timeout:30000,maxBuffer:2*1024*1024});
 if(!allowFailure)assert.equal(r.status,0,r.error?.message??r.stderr);
 return r.stdout?.trim()??'';
}
function create(command,env,extra=[]){
 const name='atodotren-native-package-'+randomUUID();
 const id=docker(['create','--name',name,'--network','host','--mount','type=volume,source='+volume+',target=/spool',
  ...((extra.length>0)?['--health-cmd','/usr/local/bin/atodotren-native healthcheck '+command[0]]:[]),
  ...extra,...Object.entries(env).flatMap(([k,v])=>['--env',k+'='+v]),image,...command]);
 assert.match(id,/^[a-f0-9]{64}$/);containers.add(id);return id;
}
function start(id){
 const child=spawn('docker',['start','-a',id]);let stdout='',stderr='';
 child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr=(stderr+d).slice(-20000));
 const done=new Promise((res,rej)=>{
  child.on('error',rej);child.on('close',(code,signal)=>{if(code!==0){rej(Error('packaged process exited '+code+' '+signal+' '+stderr));return}
   try{res(JSON.parse(stdout))}catch(e){rej(Error('invalid packaged report '+stdout.slice(-2000),{cause:e}))}
  });
 });
 done.catch(()=>{});
 return {child,done,get stderr(){return stderr}};
}
function remove(id){docker(['rm','-f',id],{allowFailure:true});containers.delete(id);}
async function once(command,env){
 const id=create(command,env);try{
  const {done}=start(id);
  const timeout=setTimeout(()=>docker(['kill',id],{allowFailure:true}),30000);timeout.unref();
  try{return await done;}finally{clearTimeout(timeout);}
 }finally{remove(id);}
}
async function healthy(id,service,event){
 for(let attempt=0;attempt<120;attempt++){
  // docker start is asynchronous; State.Health is absent until the daemon
  // has started the container. A created state is expected during this race.
  const state=JSON.parse(docker(['inspect','--format','{{json .State}}',id]));
  if(state.Status==='running'&&state.Health?.Status==='healthy'&&service.stderr.includes(event))return;
  assert.ok(['created','running'].includes(state.Status),'container stopped before healthy: '+state.Status+' '+service.stderr);
  if(state.Status==='running'&&!state.Health)throw Error('runtime image has no healthcheck');
  await sleep(250);
 }
 throw Error('packaged service did not become healthy');
}
const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'native-package-'));
let server;
try{
 await importFixture(pool,dir);
 const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
 const workload=prepareFeeds({date,scenario:'running',trains:120,count:2});
 let feeds=0;
 server=createServer((req,res)=>{feeds++;res.writeHead(200,{'Content-Type':'application/x-protobuf'}).end(workload.feeds[0].trip_updates);});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 docker(['volume','create',volume]);
 const env={ATODOTREN_NATIVE_EXPERIMENT:'true',DATABASE_URL:dbUrl,DATABASE_SSL_MODE:'disable',
  GTFS_RT_TRIP_UPDATES_ENABLED:'true',GTFS_RT_TRIP_UPDATES_URL:'http://127.0.0.1:'+server.address().port+'/trips',
  GTFS_RT_VEHICLE_POSITIONS_ENABLED:'false',GTFS_RT_SERVICE_ALERTS_ENABLED:'false',
  GTFS_RT_CYCLE_INTERVAL_MS:'60000',SQLITE_SPOOL_PATH:'/spool/realtime.sqlite',SQLITE_SPOOL_MAX_BYTES:'67108864',
  MAINTENANCE_INTERVAL_MS:'60000',MAINTENANCE_FINALIZE_AFTER:'00:00',MAINTENANCE_FINALIZE_BEFORE:'00:01',
  MAINTENANCE_PILOT_RETENTION:'false'};
 const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',hour:'2-digit',hourCycle:'h23'}).format(new Date());
 if(clock==='00'){env.MAINTENANCE_FINALIZE_AFTER='12:00';env.MAINTENANCE_FINALIZE_BEFORE='12:01';}
 const doctor=await once(['doctor'],env);
 assert.equal(doctor.ok,true);
 assert.equal(doctor.checks.find(c=>c.name==='feeds.realtime').status,'deferred');
 const workerId=create(['ingest'],env,['--health-interval','1s','--health-timeout','10s','--health-start-period','0s']);
 const worker=start(workerId);
 await healthy(workerId,worker,'ingest.cycle');
 const before=performance.now();
 docker(['stop','--time','10',workerId]);
 const w=await worker.done;
 const shutdownWorkerMs=performance.now()-before;
 assert.equal(w.report.stoppedBySignal,true);assert.equal(w.report.cyclesAttempted,1);
 assert.equal(w.report.postgresPersistedFeeds,1);assert.equal(w.report.successfulCycles,1);
 assert.equal(w.spoolPending,0);assert.equal(feeds,1);
 remove(workerId);
 // The new process reopens the same durable volume. No live dual writer.
 const restarted=await once(['ingest','--once'],env);
 assert.equal(restarted.report.successfulCycles,1);assert.equal(restarted.spoolPending,0);assert.equal(feeds,2);
 const maintenanceId=create(['maintain'],env,['--health-interval','1s','--health-timeout','10s','--health-start-period','0s']);
 const maintenance=start(maintenanceId);
 await healthy(maintenanceId,maintenance,'maintenance.cycle');
 const maintenanceStart=performance.now();docker(['stop','--time','10',maintenanceId]);
 const m=await maintenance.done;
 const shutdownMaintenanceMs=performance.now()-maintenanceStart;
 assert.equal(m.stoppedBySignal,true);assert.equal(m.operationFailures,0);assert.equal(m.cyclesAttempted,1);
 remove(maintenanceId);
 const drained=await once(['maintain','--once'],env);
 assert.equal(drained.operationFailures,0);
 const rows=(await pool.query("SELECT (SELECT count(*)::int FROM ingest.poll_run) AS polls,(SELECT count(*)::int FROM core.journey) AS journeys,(SELECT count(*)::int FROM core.journey_stop) AS stops")).rows[0];
 assert.deepEqual(rows,{polls:2,journeys:120,stops:1560});
 const fresh=await once(['doctor'],env);
 assert.equal(fresh.checks.find(c=>c.name==='feeds.realtime').status,'pass');
 assert.ok(shutdownWorkerMs<10000&&shutdownMaintenanceMs<10000);
 console.log('PACKAGED NATIVE DOCTOR, HEALTHCHECK, PERSISTENT SPOOL, RESTART AND SIGTERM OK '+JSON.stringify({rows,shutdownWorkerMs,shutdownMaintenanceMs}));
}finally{
 for(const id of containers)remove(id);
 docker(['volume','rm',volume],{allowFailure:true});
 if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
 await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});
}
