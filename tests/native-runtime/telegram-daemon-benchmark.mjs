import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync,readFileSync,writeFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { setInterval,clearInterval,setTimeout,clearTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { runTelegramOperations } from '@atodotren/worker/telegram-operations';
import { loadTelegramOperationsConfig } from '@atodotren/worker/telegram-config';
import { prepareDatabase,workerPool,importFixture,prepareFeeds,shiftDate,localAuditUrl } from '../helpers/resource-audit-workload.mjs';
import { seedNativeHistory,finalizeNativeHistory } from '../helpers/native-history-fixture.mjs';
import { createPostgresMeter } from '../helpers/postgres-meter.mjs';

const output=resolve('rust-telegram-daemon-report');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
const self=fileURLToPath(import.meta.url);
const POLLS=24;
async function typescriptChild(file){
  const f=JSON.parse(readFileSync(file,'utf8'));
  const api=new URL(f.base),db=new URL(f.database);
  assert.equal(api.protocol,'http:');assert.equal(api.hostname,'127.0.0.1');
  assert.equal(db.hostname,'127.0.0.1');assert.equal(db.username,'atodotren_telegram');assert.equal(db.pathname,'/atodotren_audit');
  const config=loadTelegramOperationsConfig({
    NODE_ENV:'test',LOG_LEVEL:'error',DATABASE_URL:f.database,DATABASE_SSL_MODE:'disable',
    DATABASE_POOL_MAX:'3',DATABASE_STATEMENT_TIMEOUT_MS:'5000',
    TELEGRAM_OPERATIONS_ENABLED:'true',TELEGRAM_BOT_TOKEN:'fake-token',
    TELEGRAM_ALLOWED_USER_ID:'101',TELEGRAM_PRIVATE_CHAT_ID:'202',TELEGRAM_API_BASE_URL:f.base,
    TELEGRAM_POLL_TIMEOUT_SECONDS:'1',TELEGRAM_CALLBACK_TTL_MS:'60000'
  });
  const stop=new globalThis.AbortController();let polls=0;
  await runTelegramOperations(config,{signal:stop.signal,dependencies:{
    now:()=>new Date(f.fixedNow),
    healthWriter:async at=>{writeFileSync(f.health,JSON.stringify({lastProgressAtMs:at}));},
    sleep:async ms=>{try{await delay(ms,undefined,{signal:stop.signal});}catch(error){if(!stop.signal.aborted)throw error;}},
    fetchImplementation:async(input,init)=>{
      const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
      assert.equal(url.origin,api.origin);
      if(url.pathname.endsWith('/getUpdates')){
        if(polls===f.maxPolls){stop.abort();throw new Error('fixture complete');}
        polls++;
      }
      return globalThis.fetch(input,init);
    }
  }});
  assert.equal(polls,f.maxPolls);
}
const median=values=>{const a=[...values].sort((a,b)=>a-b);return a[Math.floor(a.length/2)];};
function memory(pid){
  try{
    // /usr/bin/time is the immediate parent of the measured service. Do not
    // count the fixture server, PostgreSQL, or GNU time's own memory.
    const raw=readFileSync('/proc/'+pid+'/task/'+pid+'/children','utf8').trim();
    const child=Number(raw.split(/\s+/)[0]);
    if(!child)return null;
    const text=readFileSync('/proc/'+child+'/smaps_rollup','utf8');
    const rss=Number(/^Rss:\s+(\d+)/m.exec(text)?.[1]);
    const pss=Number(/^Pss:\s+(\d+)/m.exec(text)?.[1]);
    return Number.isFinite(rss)&&Number.isFinite(pss)?{rss:rss/1024,pss:pss/1024}:null;
  }catch{return null;}
}
async function measure(runtime,file,tag,db){
  const time=join(output,tag+'.time');
  const command=runtime==='rust'?[binary,'telegram-service',file,'1']:[process.execPath,self,'--child',file];
  const samples=[];
  const result=await new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/time',['-f','%U %S %M %e','-o',time,...command],{
      env:{PATH:process.env.PATH,TZ:'UTC',TEST_TELEGRAM_DATABASE_URL:db},detached:true
    });
    const stdout=[],stderr=[];
    const sampler=setInterval(()=>{const sample=memory(child.pid);if(sample)samples.push(sample);},100);
    const timeout=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{/* already exited */}},90000);
    child.stdout.on('data',d=>stdout.push(d));child.stderr.on('data',d=>stderr.push(d));
    child.on('error',error=>{clearInterval(sampler);clearTimeout(timeout);reject(error);});
    child.on('close',status=>{clearInterval(sampler);clearTimeout(timeout);resolve({status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()});});
  });
  assert.equal(result.status,0,result.stderr);
  const [u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  const warm=samples.slice(Math.floor(samples.length/2));
  assert.ok(warm.length>=3,'missing warmed RSS/PSS samples');
  return {cpuMs:(u+s)*1000,peakRssMiB:rss/1024,warmRssMiB:median(warm.map(x=>x.rss)),
    warmPssMiB:median(warm.map(x=>x.pss)),wallMs:wall*1000,samples:samples.length};
}
async function benchmark(){
  mkdirSync(output,{recursive:true});
  const directory=await mkdtemp(join(tmpdir(),'telegram-daemon-benchmark-'));
  const admin=await prepareDatabase(),worker=workerPool();
  let requests=[],messages=[],polls=0,nextId=1000,updates=[];
  const server=createServer(async(req,res)=>{
    assert.equal(req.method,'POST');assert.ok(req.url.startsWith('/botfake-token/'));
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const method=req.url.split('/').at(-1);requests.push(method);
    let result=true;
    switch(method){
      case 'getWebhookInfo':result={url:''};break;
      case 'deleteMyCommands':case 'setMyCommands':break;
      case 'getUpdates':
        polls++;assert.equal(body.timeout,1);assert.equal(body.limit,50);
        await delay(120);
        result=updates.filter(u=>u.update_id>=body.offset).slice(0,1);break;
      case 'sendMessage':
        assert.equal(body.chat_id,'202');assert.ok(body.text.length<=4000);
        messages.push(body.text);result={message_id:nextId++};break;
      default:throw Error('unexpected fixture method: '+method);
    }
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,result}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const clock=(await admin.query("SELECT clock_timestamp() AS now,(clock_timestamp() AT TIME ZONE 'Europe/Madrid')::date::text AS date")).rows[0];
    const today=clock.date,date=shiftDate(today,-1),fixedNow=clock.now.toISOString();
    await importFixture(worker,directory);
    const workerUrl=localAuditUrl('TEST_WORKER_DATABASE_URL');
    await seedNativeHistory({databaseUrl:workerUrl,directory,label:'telegram-daemon',workload:prepareFeeds({date,scenario:'running',trains:12,count:1})});
    await finalizeNativeHistory({databaseUrl:workerUrl,directory,serviceDate:date,now:new Date(today+'T00:15:00Z'),expectedJourneys:12});
    const journey=(await admin.query("SELECT service_date::text||':'||id::text AS id FROM core.journey WHERE service_date=$1 ORDER BY id LIMIT 1",[date])).rows[0].id;
    const commands=['/help','/status','/daily '+date,'/line C1 '+date,'/station Atocha '+date,'/pilot','/incidents','/resources','/train '+journey,'/trains C1','/sql SELECT 1','/help'];
    updates=commands.map((text,i)=>({update_id:100+i,message:{message_id:100+i,from:{id:i===commands.length-1?999:101},chat:{id:202,type:'private'},text}}));
    const base='http://127.0.0.1:'+server.address().port;
    const results=[];let reference=null;
    for(let i=0;i<3;i++)for(const runtime of (i%2===0?['typescript','rust']:['rust','typescript'])){
      await admin.query("TRUNCATE operations.telegram_delivery,operations.telegram_callback,operations.telegram_monitor_episode,operations.telegram_resource_sample; UPDATE operations.telegram_checkpoint SET next_update_id=0; DELETE FROM operations.notification_incident; UPDATE operations.ingest_health SET last_durable_cycle_at=clock_timestamp(),last_postgres_cycle_at=clock_timestamp(),consecutive_failures=0");
      // Freeze reporting near the actual wall clock: the existing /resources
      // command timestamps its sample with the collector's real clock, while
      // the maintenance loop receives the injected reporting clock. Both must
      // lie in the same one-hour sampling window.
      assert.ok(Math.abs(Date.now()-Date.parse(fixedNow))<30*60_000,'benchmark clock drift');
      // A previously delivered digest avoids time-of-day dependent extra
      // sends. Both runtimes must respect the same durable marker.
      const digestKey='digest:'+date+':pilot-v1';
      await admin.query(`INSERT INTO operations.telegram_delivery (delivery_key,delivery_type,service_date,report_version,attempt_count,first_attempt_at,last_attempt_at,delivered_at,telegram_message_id,expires_at) VALUES ($1,'digest_normal',$2,'pilot-v1',1,clock_timestamp(),clock_timestamp(),clock_timestamp(),999,clock_timestamp()+interval '45 days')`,[digestKey,date]);
      await admin.query("UPDATE operations.ingest_health SET last_durable_cycle_at=$1,last_postgres_cycle_at=$1",[fixedNow]);
      requests=[];messages=[];polls=0;nextId=1000;
      const meter=await createPostgresMeter(localAuditUrl('TEST_TELEGRAM_DATABASE_URL'));
      try{
        const tag=runtime+'-'+i,file=join(output,tag+'.json'),health=join(output,tag+'-health.json');
        writeFileSync(file,JSON.stringify({base,database:meter.url,maxPolls:POLLS,maintenanceMs:60000,health,fixedNow}));
        const metrics=await measure(runtime,file,tag,meter.url);
        const wire=meter.snapshot();
        assert.equal(polls,POLLS);
        assert.equal(requests.filter(x=>x==='getWebhookInfo').length,1);
        assert.equal(messages.length,commands.length-1);
        assert.match(messages[1],/System status/);assert.match(messages[5],/Pilot progress/);assert.match(messages[7],/System resources/);
        const comparable=messages.map((text,index)=>[5,7].includes(index)?text.split('\n')[0]:text);
        if(reference===null)reference=comparable;else assert.deepEqual(comparable,reference,'equivalent bot responses');
        const {rows}=await admin.query("SELECT source_update_id::int AS id,attempt_count,delivered_at IS NOT NULL AS delivered FROM operations.telegram_delivery WHERE delivery_type='command' ORDER BY source_update_id");
        assert.deepEqual(rows,commands.slice(0,-1).map((_,j)=>({id:100+j,attempt_count:1,delivered:true})));
        const checkpoint=Number((await admin.query("SELECT next_update_id FROM operations.telegram_checkpoint WHERE singleton")).rows[0].next_update_id);
        assert.equal(checkpoint,100+commands.length);
        const samples=(await admin.query("SELECT sampled_at FROM operations.telegram_resource_sample ORDER BY sampled_at")).rows;
        const resourceSamples=samples.length;
        assert.equal(resourceSamples,1,`${runtime}: command and maintenance share the hourly sample gate`);
        assert.ok(Math.abs(samples[0].sampled_at.getTime()-Date.parse(fixedNow))<30*60_000);
        assert.deepEqual((await admin.query("SELECT delivery_key,attempt_count,telegram_message_id::int AS message_id FROM operations.telegram_delivery WHERE delivery_type LIKE 'digest_%' ORDER BY delivery_key")).rows,[{delivery_key:digestKey,attempt_count:1,message_id:999}],`${runtime}: previously delivered digest stays unchanged`);
        assert.ok(wire.connections>0&&wire.sentBytes>0&&wire.receivedBytes>0);
        results.push({runtime,...metrics,wire,polls,messages:messages.length,checkpoint,resourceSamples});
      }finally{await meter.close();}
    }
    const fields=['cpuMs','peakRssMiB','warmRssMiB','warmPssMiB','wallMs'];
    const lines=['# Integrated Telegram daemon benchmark','',
      '3 fresh processes per runtime; 24 identical long polls, 11 delivered commands, one maintenance cycle and real PostgreSQL reporting/state over a local wire meter.',
      '12 finalized journeys seeded once. CPU/RSS/PSS exclude PostgreSQL and fixture server. Local audit runtime; not yet production packaging or a Pi measurement.','',
      '| Runtime | CPU ms | Peak RSS MiB | Warm RSS MiB | Warm PSS MiB | Wall ms | DB wire bytes | Connections |',
      '|---|---:|---:|---:|---:|---:|---:|---:|'];
    for(const runtime of ['typescript','rust']){
      const rows=results.filter(x=>x.runtime===runtime);
      const values=fields.map(k=>median(rows.map(x=>x[k])).toFixed(k.endsWith('MiB')?2:0));
      lines.push('| '+[runtime,...values,median(rows.map(x=>x.wire.sentBytes+x.wire.receivedBytes)),median(rows.map(x=>x.wire.connections))].join(' | ')+' |');
    }
    const md=lines.join('\n')+'\n';
    writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(results,null,2));
    if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
    console.log(md);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await worker.end();await admin.end();await rm(directory,{recursive:true,force:true});}
}
if(process.argv[2]==='--child')await typescriptChild(process.argv[3]);else await benchmark();
