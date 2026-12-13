import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
const output=resolve('rust-loop-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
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
  let failures=0;
  server=createServer((req,res)=>{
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
  writeFileSync(file,JSON.stringify({cycles,cycleIntervalMs:100,alertIntervalMs:180,requestTimeoutMs:2000,maxResponseBytes:33554432,endpoints:Object.keys(counts).map(kind=>({kind,enabled:true,url:'http://127.0.0.1:'+port+'/'+kind}))}));
  const r=await new Promise((resolve,reject)=>{
   const child=spawn('/usr/bin/time',['-f','%U %S %M %e','-o',time,binary,'poll-loop',file,'1',join(dir,'spool.sqlite')]);
   const stdout=[],stderr=[];child.stdout.on('data',d=>stdout.push(d));child.stderr.on('data',d=>stderr.push(d));child.on('error',reject);child.on('close',status=>resolve({status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()}));
  });
  assert.equal(r.status,0,r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  const q=result.report;
  assert.equal(q.cyclesAttempted,cycles);assert.equal(q.successfulCycles,cycles-1);
  assert.equal(counts.trip_updates,cycles);assert.equal(counts.vehicle_positions,cycles);
  assert.ok(counts.service_alerts>=1&&counts.service_alerts<=cycles);
  assert.equal(q.postgresPersistedFeeds,counts.trip_updates+counts.vehicle_positions+counts.service_alerts);
  assert.equal(q.matchedMadrid,(cycles*2-1)*trains);
  assert.equal(q.unmatched,0);assert.equal(q.invalid,0);assert.equal(result.spoolPending,0);assert.equal(result.spoolDropped,0);
  const poll=(await pool.query("SELECT result_class,count(*)::integer AS n FROM ingest.poll_run GROUP BY result_class ORDER BY result_class")).rows;
  assert.deepEqual(poll,[{result_class:'http_4xx',n:1},{result_class:'success',n:q.postgresPersistedFeeds-1}]);
  const health=(await pool.query("SELECT consecutive_failures,last_durable_cycle_at IS NOT NULL AS durable,last_postgres_cycle_at IS NOT NULL AS postgres,spool_pending_count::integer FROM operations.ingest_health WHERE singleton")).rows[0];
  assert.deepEqual(health,{consecutive_failures:0,durable:true,postgres:true,spool_pending_count:0});
  assert.ok(Number((await pool.query("SELECT count(*) FROM ingest.stop_evidence")).rows[0].count)>0);
  assert.ok(Number((await pool.query("SELECT count(*) FROM ingest.live_vehicle_state")).rows[0].count)>0);
  const metrics={...result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall,counts};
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
