import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync,writeFileSync,readFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { Buffer } from 'node:buffer';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareDatabase } from '../helpers/resource-audit-workload.mjs';

const output=resolve('rust-telegram-report');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
const message=(id,text,user=101,chat=202,type='private')=>({update_id:id,message:{message_id:id,from:{id:user},chat:{id:chat,type},text}});
async function report(){
  mkdirSync(output,{recursive:true});
  const admin=await prepareDatabase();
  let requests=[],messages=[],acks=[],nextId=500,mode='first',terminated=false,rejected=false;
  const initial=[
    message(100,'/help',999),message(101,'/help',101,202,'group'),
    message(102,'/help'),message(103,'/sql SELECT 1'),message(104,'/status'),
    message(105,'/help'),message(106,'/help')
  ];
  // Prevent irrelevant stale ingestion alerts in the short daemon workload.
  await admin.query("UPDATE operations.ingest_health SET last_durable_cycle_at=clock_timestamp(),last_postgres_cycle_at=clock_timestamp(),consecutive_failures=0");
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const method=req.url.split('/').at(-1);
    assert.ok(req.url.startsWith('/botfake-token/'));assert.equal(req.method,'POST');
    requests.push({method,body});
    const reply=(status,payload)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(payload));};
    const success=result=>reply(200,{ok:true,result});
    switch(method){
      case 'getWebhookInfo':return success({url:''});
      case 'deleteMyCommands':case 'setMyCommands':return success(true);
      case 'getUpdates':{
        assert.equal(body.timeout,1);assert.equal(body.limit,50);
        await delay(120);
        const updates=mode==='first'?initial:[...initial,message(107,'/help')];
        return success(updates.filter(update=>update.update_id>=body.offset));
      }
      case 'answerCallbackQuery':acks.push(body);return success(true);
      case 'sendMessage':{
        assert.equal(body.chat_id,'202');assert.ok(body.text.length<=4000);
        // Reports from the minute loop are allowed, but do not count as
        // command replies. The command ledger below is the durable authority.
        if(body.text.includes('Daily operations digest')||body.text.includes('PROVISIONAL DIGEST')||
          body.text.includes('ACTIVE INCIDENT')||body.text.includes('RECOVERED'))return success({message_id:nextId++});
        if(body.text.includes('System status')&&!terminated){
          // Simulate the real commit/ack gap: the external send succeeds but
          // PostgreSQL kills the session before the marker can be written.
          // Kill only the Telegram connection holding the advisory lock.
          const {rows}=await admin.query("SELECT DISTINCT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid WHERE a.usename='atodotren_telegram' AND l.locktype='advisory' AND l.granted");
          assert.equal(rows.length,1);
          await admin.query('SELECT pg_terminate_backend($1)',[rows[0].pid]);terminated=true;
        }
        // Permanent failure on the first help after status. The next update
        // must still run, and the abandoned one must never be resent.
        if(terminated&&!rejected&&body.text.includes('Atodotren operations bot')){
          rejected=true;return reply(403,{ok:false,error_code:403});
        }
        messages.push(body.text);
        return success({message_id:nextId++});
      }
      default:throw Error('unexpected Telegram method');
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const run=async(name,maxPolls)=>{
      const file=join(output,name+'.json'),health=join(output,name+'-health.json'),time=join(output,name+'.time');
      writeFileSync(file,JSON.stringify({base,maxPolls,maintenanceMs:60000,health}));
      const result=await new Promise((resolve,reject)=>{
        const child=spawn('/usr/bin/time',['-f','%U %S %M %e','-o',time,binary,'telegram-service',file,'1']);
        const stdout=[],stderr=[];
        const timer=setTimeout(()=>child.kill('SIGKILL'),90_000);
        child.stdout.on('data',d=>stdout.push(d));child.stderr.on('data',d=>stderr.push(d));
        child.on('error',reject);child.on('close',status=>{clearTimeout(timer);resolve({status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()});});
      });
      assert.equal(result.status,0,result.stderr);
      const stats=JSON.parse(result.stdout).result.loop;
      assert.ok(Date.now()-JSON.parse(readFileSync(health,'utf8')).lastProgressAtMs<60000);
      return stats;
    };
    const first=await run('daemon-first',8);
    assert.ok(terminated&&rejected);
    assert.equal(first.offset,107);assert.equal(first.reconnects,1);
    assert.equal(first.handled,7);
    assert.equal(messages.filter(t=>t.includes('System status')).length,1,'send/marker gap must not duplicate command');
    assert.equal(messages.filter(t=>t.includes('Atodotren operations bot')).length,2);
    assert.equal(messages.filter(t=>t.includes('Unknown command /sql')).length,1);
    assert.equal(acks.length,0);
    const rows=(await admin.query("SELECT source_update_id::int AS id,attempt_count,delivered_at IS NOT NULL AS delivered,failure_class FROM operations.telegram_delivery WHERE delivery_type='command' ORDER BY source_update_id")).rows;
    assert.deepEqual(rows,[
      {id:102,attempt_count:1,delivered:true,failure_class:null},
      {id:103,attempt_count:1,delivered:true,failure_class:null},
      {id:104,attempt_count:1,delivered:true,failure_class:null},
      {id:105,attempt_count:1,delivered:false,failure_class:'Permanent.TelegramApiError'},
      {id:106,attempt_count:1,delivered:true,failure_class:null}
    ]);
    const checkpoint=async()=>Number((await admin.query('SELECT next_update_id FROM operations.telegram_checkpoint WHERE singleton')).rows[0].next_update_id);
    assert.equal(await checkpoint(),107);
    mode='second';const start=requests.length;
    const second=await run('daemon-restart',3);
    assert.equal(second.offset,108);assert.equal(second.handled,1);
    assert.equal(requests.slice(start).find(r=>r.method==='getUpdates').body.offset,107);
    assert.equal(await checkpoint(),108);
    assert.equal(messages.filter(t=>t.includes('Atodotren operations bot')).length,3);
    assert.equal(messages.filter(t=>t.includes('System status')).length,1);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.locktype='advisory' AND a.usename='atodotren_telegram'")).rows[0].n,0);
    console.log('NATIVE TELEGRAM DAEMON CONTRACT OK: authorized private chat, permanent error, real PostgreSQL session loss after send, checkpoint reconciliation and restart');
    writeFileSync(join(output,'daemon-contract.json'),JSON.stringify({first,second,deliveredCommands:4,sessionLostAfterSend:true},null,2));
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await admin.end();}
}
await report();
