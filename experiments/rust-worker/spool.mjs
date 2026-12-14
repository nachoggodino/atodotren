import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync,writeFileSync,mkdirSync,rmSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
const output=resolve('rust-spool-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const epoch=Date.now();
function envelope(i,kind='stop_evidence',size=0,age=0){
  const capturedAt=new Date(epoch-age+i).toISOString();
  return {poll:{idempotencyKey:'poll-'+i,capturedAt},batch:{operations:[{kind,diagnosticFields:{payload:'x'.repeat(size)}}],filteredEntities:[]}};
}
const enqueue=e=>({op:'enqueue',envelope:e});
function execute(f,db,tag){
  const path=join(output,tag+'.json'),timePath=join(output,tag+'.time');
  writeFileSync(path,JSON.stringify(f));
  const args=[binary,'spool',path,'1',db];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',timePath,...args],{encoding:'utf8',maxBuffer:32*1024*1024,timeout:120000});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(timePath,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
const f=(commands,maxBytes=64*1024*1024)=>({commands,maxBytes,maxBacklogMs:48*3600*1000});
const stats={op:'stats'},peek={op:'peek'},reopen={op:'reopen'};
const stored=(duplicate=false,droppedVehiclePositions=0)=>({stored:true,duplicate,droppedVehiclePositions,droppedOther:0});
const usage=(pendingCount,pendingOperations,droppedByReason={})=>({
  pendingCount,pendingOperations,droppedByReason,droppedCount:Object.values(droppedByReason).reduce((a,b)=>a+b,0)
});
function workload(n){
  const commands=[],expected=[],items=[];
  for(let i=0;i<n;i++){
    const e=envelope(i,i%3===0?'vehicle_state':'stop_evidence',256);items.push(e);
    commands.push(enqueue(e),enqueue(e));expected.push(stored(),stored(true));
  }
  commands.push(reopen,stats);expected.push(null,usage(n,n*2));
  for(let i=1;i<=n;i++){commands.push(peek,{op:'ack',sequence:i});expected.push({sequence:i,envelope:items[i-1]},null);}
  commands.push(stats,peek);expected.push(usage(0,0),null);
  return [f(commands),expected];
}
function report(){
  mkdirSync(output,{recursive:true});
  const data=[];
  const old=envelope(1,'stop_evidence',0,49*3600*1000),fresh=envelope(2);
  const large=envelope(3,'stop_evidence',300000),vehicle=envelope(4,'vehicle_state',300000);
  const expired=usage(1,2,{backlog_expired:2});
  const shed={...vehicle,batch:{operations:[],filteredEntities:[]}};
  const cases=[
    ['expiry',f([enqueue(old),enqueue(fresh),{op:'purge',now:epoch},stats,peek,reopen,stats]),
      [stored(),stored(),0,expired,{sequence:2,envelope:fresh},null,expired]],
    ['hard-limit',f([enqueue(large),stats,peek],128*1024),
      [{stored:false,duplicate:false,droppedVehiclePositions:0,droppedOther:2},usage(0,0,{capacity_hard_limit:2}),null]],
    ['shed-incoming',f([enqueue(vehicle),stats,peek],128*1024),
      [stored(false,1),usage(1,1,{capacity_vehicle_shed:1}),{sequence:1,envelope:shed}]],
    ['queue',...workload(120)],['queue-large',...workload(600)]
  ];
  for(const [name,fixture,expected] of cases){
    for(let i=0;i<3;i++){
      const tag=name+'-'+i+'-rust',db=join(output,tag+'.sqlite');rmSync(db,{force:true});
      const {result,...m}=execute(fixture,db,tag);
      assert.deepEqual(result,expected,tag);
      data.push({name,v:'rust',...m});
    }
    console.log('SPOOL CONTRACT OK '+name);
  }
  // Force queued vehicle shedding by reopening an oversized but valid spool
  // with a reduced capacity. Durable evidence must survive and drop counters
  // must be retained across native process restarts.
  const queuedVehicle=envelope(801,'vehicle_state',400000);
  const protectedEvidence=envelope(802,'stop_evidence',128);
  const incoming=envelope(803,'service_alert',128);
  {
    const db=join(output,'queued-shed.sqlite');rmSync(db,{force:true});
    const seeded=execute(f([enqueue(queuedVehicle),enqueue(protectedEvidence),stats]),db,'queued-seed').result;
    assert.equal(seeded[2].pendingCount,2);
    const result=execute(f([enqueue(incoming),stats,peek],256*1024),db,'queued-shed').result;
    assert.deepEqual(result[0],{stored:true,duplicate:false,droppedVehiclePositions:1,droppedOther:0});
    assert.equal(result[1].pendingCount,2);assert.equal(result[1].droppedCount,1);
    assert.deepEqual(result[1].droppedByReason,{capacity_vehicle_shed:1});
    assert.deepEqual(result[2].envelope,protectedEvidence);
    const reopened=execute(f([stats,peek,{op:'ack',sequence:2},peek,{op:'ack',sequence:3},stats]),db,'queued-reopen').result;
    assert.equal(reopened[0].droppedCount,1);assert.deepEqual(reopened[1].envelope,protectedEvidence);
    assert.deepEqual(reopened[3].envelope,incoming);assert.equal(reopened[5].pendingCount,0);assert.equal(reopened[5].droppedCount,1);
  }
  console.log('SPOOL CONTRACT OK queued vehicle shedding and durable counters');
  // Restart independent native processes, preserving FIFO, payloads, and duplicate identity.
  const cross=join(output,'cross.sqlite');rmSync(cross,{force:true});
  const a=envelope(901),b=envelope(902,'vehicle_state'),c=envelope(903,'service_alert');
  const first=execute(f([enqueue(a),enqueue(b),stats]),cross,'restart-1').result;
  assert.equal(first[2].pendingCount,2);
  const second=execute(f([enqueue(a),peek,{op:'ack',sequence:1},peek,enqueue(c),stats]),cross,'restart-2').result;
  assert.equal(second[0].duplicate,true);assert.deepEqual(second[1].envelope,a);assert.deepEqual(second[3].envelope,b);assert.equal(second[4].stored,true);assert.equal(second[5].pendingCount,2);
  const third=execute(f([peek,{op:'ack',sequence:2},peek,{op:'ack',sequence:3},stats]),cross,'restart-3').result;
  assert.deepEqual(third[0].envelope,b);assert.deepEqual(third[2].envelope,c);assert.equal(third[4].pendingCount,0);
  console.log('SPOOL CONTRACT OK persistent SQLite restart');
  const lines=['# Native spool contracts and resources','','| Case | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---|---:|---:|---:|'];
  for(const name of ['queue','queue-large'])for(const v of ['rust']){
    const xs=data.filter(x=>x.name===name&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];
    lines.push('| '+[name,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');
  }
  const md=lines.join('\n')+'\n';
  writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
}
report();
