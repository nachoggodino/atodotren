import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { prepareDatabase } from '../helpers/resource-audit-workload.mjs';

const output=resolve('rust-telegram-report');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
function run(name,actions){
  const file=join(output,name+'.json');
  writeFileSync(file,JSON.stringify({actions}));
  const r=spawnSync(binary,['telegram-state',file,'1'],{encoding:'utf8',timeout:90_000,maxBuffer:2*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  return JSON.parse(r.stdout).result;
}
const reserve=(key,id,kind='command',date=null)=>({op:'reserve',key,id,kind,date});
const delivery=key=>({op:'delivery',key});
const failed=(key,failure)=>({op:'failed',key,failure});
const sent=(key,id)=>({op:'delivered',key,id});
const confirm=id=>({op:'confirm',id});
const read=callbackId=>({op:'readCallback',callbackId});
function assertRecord(record,{delivered=false,attempts=1,messageId=null,failureClass=null}={}){
  assert.ok(Number.isSafeInteger(record.lastAttemptAtMs));
  assert.deepEqual(record,{delivered,attempts,messageId,failureClass,lastAttemptAtMs:record.lastAttemptAtMs});
}
async function report(){
  mkdirSync(output,{recursive:true});
  const admin=await prepareDatabase();
  try{
    assert.deepEqual(run('statement-budget',[{op:'statementTimeout'}]),['5s'],'Telegram startup timeout is enforced by PostgreSQL');
    const {rows:[clock]}=await admin.query("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now");
    const now=Number(clock.now),hour=3_600_000;
    const target={kind:'line',action:'trains',entityId:'1',reportDate:'2026-08-22'};
    const key='command:100',digest='digest:2026-08-22:pilot-v1';
    const initial=run('state-initial',[
      {op:'lock'},{op:'lock'},{op:'competingLock'},{op:'offset'},
      delivery(key),reserve(key,100),failed(key,'TypeError'),delivery(key),
      reserve(key,100),sent(key,500),failed(key,'should-not-overwrite'),
      reserve(key,100),sent(key,501),{op:'deliveryForUpdate',id:100},
      confirm(100),confirm(99),{op:'offset'},
      {op:'createCallback',kind:target.kind,action:target.action,entityId:target.entityId,date:target.reportDate},
      {op:'createCallback',kind:'train',action:'report',entityId:'train-2'},
      reserve(digest,null,'digest_normal','2026-08-22'),
      failed(digest,'contains sensitive text / invalid marker'),delivery(digest),
      {op:'sample',atMs:now-40*24*hour,databaseBytes:1},
      {op:'sample',atMs:now-2*hour,databaseBytes:10,spoolBytes:20,cpuRatio:0.25,memoryRatio:0.4,diskFreeRatio:0.5},
      {op:'sample',atMs:now-2*hour+30*60_000,databaseBytes:11},
      {op:'sample',atMs:now-hour,databaseBytes:30},
      {op:'sample',atMs:now}
    ]);
    assert.deepEqual(initial.slice(0,5),[true,true,false,0,null]);
    assertRecord(initial[5]);assert.equal(initial[6],null);assertRecord(initial[7],{failureClass:'TypeError'});
    assertRecord(initial[8],{attempts:2});assert.ok(initial[8].lastAttemptAtMs>=initial[5].lastAttemptAtMs);
    assert.deepEqual(initial.slice(9,11),[null,null]);
    assertRecord(initial[11],{delivered:true,attempts:2,messageId:500});
    assert.equal(initial[11].lastAttemptAtMs,initial[8].lastAttemptAtMs);
    assert.equal(initial[12],null);assert.deepEqual(initial[13],initial[11]);
    assert.deepEqual(initial.slice(14,17),[null,null,101]);
    const [activeCallback,expiredCallback]=initial.slice(17,19);
    assert.match(activeCallback,/^[A-Za-z0-9_-]{16}$/);assert.match(expiredCallback,/^[A-Za-z0-9_-]{16}$/);
    assert.notEqual(activeCallback,expiredCallback);
    assertRecord(initial[19]);assert.equal(initial[20],null);assertRecord(initial[21],{failureClass:'DeliveryError'});
    assert.deepEqual(initial.slice(22),[true,true,false,true,false]);
    // Expiration is made deterministic only in this isolated DB.
    await admin.query("UPDATE operations.telegram_callback SET created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' WHERE callback_id=$1",[expiredCallback]);
    await admin.query("UPDATE operations.telegram_delivery SET expires_at=clock_timestamp()-interval '1 hour' WHERE delivery_key=$1",[digest]);
    const restarted=run('state-restart',[
      {op:'lock'},{op:'competingLock'},{op:'offset'},delivery(key),
      read(activeCallback),read(expiredCallback),read('bad!'),{op:'prune'},
      delivery(digest),read(activeCallback),{op:'unlock'},{op:'competingLock'}
    ]);
    assert.deepEqual(restarted,[true,false,101,initial[11],target,null,null,
      {deliveries:1,callbacks:1,monitors:0,resource_samples:1},null,target,null,true]);
    const {rows:deliveries}=await admin.query("SELECT delivery_key,delivery_type,source_update_id::text,report_version,attempt_count,telegram_message_id::text,failure_class FROM operations.telegram_delivery ORDER BY delivery_key");
    assert.deepEqual(deliveries,[{delivery_key:key,delivery_type:'command',source_update_id:'100',report_version:'pilot-v1',attempt_count:2,telegram_message_id:'500',failure_class:null}]);
    const {rows:samples}=await admin.query("SELECT database_bytes::text,spool_bytes::text,cpu_ratio,memory_ratio,disk_free_ratio FROM operations.telegram_resource_sample ORDER BY sampled_at");
    assert.deepEqual(samples,[
      {database_bytes:'10',spool_bytes:'20',cpu_ratio:0.25,memory_ratio:0.4,disk_free_ratio:0.5},
      {database_bytes:'30',spool_bytes:null,cpu_ratio:null,memory_ratio:null,disk_free_ratio:null}
    ]);
    const {rows:[counts]}=await admin.query("SELECT (SELECT count(*)::int FROM operations.telegram_callback) AS callbacks,(SELECT next_update_id::text FROM operations.telegram_checkpoint WHERE singleton) AS offset");
    assert.deepEqual(counts,{callbacks:1,offset:'101'});
    const summary={checkpoint:101,deliveryAttempts:2,deliveredMessageId:500,callbacks:1,resourceSamples:2,
      exclusiveLock:true,restart:true,prune:restarted[7]};
    writeFileSync(join(output,'state-report.json'),JSON.stringify(summary,null,2));
    console.log('NATIVE TELEGRAM DURABLE STATE CONTRACT OK: actual reporting role, exclusive lock, monotonic offset, delivery idempotence, restart, callbacks and pruning');
  }finally{await admin.end();}
}
await report();
