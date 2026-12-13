import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync,writeFileSync,mkdirSync,rmSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { OutageSpool } from '../../packages/gtfs-realtime/dist/index.js';
const output=resolve('rust-spool-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const [mode,fixturePath,dbPath]=process.argv.slice(2);
const epoch=Date.now();
function envelope(i,kind='stop_evidence',size=0,age=0){
  const capturedAt=new Date(epoch-age+i).toISOString();
  return {poll:{idempotencyKey:'poll-'+i,capturedAt},batch:{operations:[{kind,diagnosticFields:{payload:'x'.repeat(size)}}],filteredEntities:[]}};
}
const enqueue=e=>({op:'enqueue',envelope:e});
function runTs(f,path){
  let spool=new OutageSpool(path,f.maxBytes,f.maxBacklogMs);
  const results=[];
  try{for(const c of f.commands){
    switch(c.op){
      case 'enqueue':results.push(spool.enqueue(c.envelope));break;
      case 'peek':results.push(spool.peek()??null);break;
      case 'ack':spool.acknowledge(c.sequence);results.push(null);break;
      case 'purge':results.push(spool.purgeExpired(c.now));break;
      case 'reopen':spool.close();spool=new OutageSpool(path,f.maxBytes,f.maxBacklogMs);results.push(null);break;
      case 'stats':{const {sizeBytes,...s}=spool.stats();results.push(s);break;}
      default:throw Error('unknown');
    }
  }}finally{spool.close();}
  return results;
}
function execute(v,f,db,tag){
  const path=join(output,tag+'.json'),timePath=join(output,tag+'.time');
  writeFileSync(path,JSON.stringify(f));
  const args=v==='rust'?[binary,'spool',path,'1',db]:[process.execPath,process.argv[1],'child',path,db];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',timePath,...args],{encoding:'utf8',maxBuffer:32*1024*1024,timeout:120000});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(timePath,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
const f=(commands,maxBytes=64*1024*1024)=>({commands,maxBytes,maxBacklogMs:48*3600*1000});
const stats={op:'stats'},peek={op:'peek'},reopen={op:'reopen'};
function workload(n){
  const commands=[];
  for(let i=0;i<n;i++){const e=envelope(i,i%3===0?'vehicle_state':'stop_evidence',256);commands.push(enqueue(e),enqueue(e));}
  commands.push(reopen,stats);
  for(let i=1;i<=n;i++)commands.push(peek,{op:'ack',sequence:i});
  commands.push(stats,peek);
  return f(commands);
}
function report(){
  mkdirSync(output,{recursive:true});
  const data=[];
  for(const [name,fixture] of [
    ['expiry',f([enqueue(envelope(1,'stop_evidence',0,49*3600*1000)),enqueue(envelope(2)),{op:'purge',now:epoch},stats,peek,reopen,stats])],
    ['hard-limit',f([enqueue(envelope(3,'stop_evidence',300000)),stats,peek],128*1024)],
    ['shed-incoming',f([enqueue(envelope(4,'vehicle_state',300000)),stats,peek],128*1024)],
    ['queue',workload(120)],['queue-large',workload(600)]
  ]){
    let expected;
    for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
      const tag=name+'-'+i+'-'+v,db=join(output,tag+'.sqlite');
      rmSync(db,{force:true});
      const {result,...m}=execute(v,fixture,db,tag);
      if(expected===undefined)expected=result;
      assert.deepEqual(result,expected,tag);
      data.push({name,v,...m});
    }
    console.log('PARITY OK '+name);
  }
  // Force queued vehicle shedding by reopening an oversized but valid spool
  // with a reduced capacity. Durable evidence must survive and drop counters
  // must be retained across the runtime handoff.
  const queuedVehicle=envelope(801,'vehicle_state',400000);
  const protectedEvidence=envelope(802,'stop_evidence',128);
  const incoming=envelope(803,'service_alert',128);
  for(const v of ['ts','rust']){
    const db=join(output,'queued-shed-'+v+'.sqlite');rmSync(db,{force:true});
    const seeded=execute(v,f([enqueue(queuedVehicle),enqueue(protectedEvidence),stats]),db,'queued-seed-'+v).result;
    assert.equal(seeded[2].pendingCount,2);
    const result=execute(v,f([enqueue(incoming),stats,peek],256*1024),db,'queued-shed-'+v).result;
    assert.deepEqual(result[0],{stored:true,duplicate:false,droppedVehiclePositions:1,droppedOther:0});
    assert.equal(result[1].pendingCount,2);assert.equal(result[1].droppedCount,1);
    assert.deepEqual(result[1].droppedByReason,{capacity_vehicle_shed:1});
    assert.deepEqual(result[2].envelope,protectedEvidence);
    const other=v==='ts'?'rust':'ts';
    const reopened=execute(other,f([stats,peek,{op:'ack',sequence:2},peek,{op:'ack',sequence:3},stats]),db,'queued-reopen-'+other).result;
    assert.equal(reopened[0].droppedCount,1);assert.deepEqual(reopened[1].envelope,protectedEvidence);
    assert.deepEqual(reopened[3].envelope,incoming);assert.equal(reopened[5].pendingCount,0);assert.equal(reopened[5].droppedCount,1);
  }
  console.log('PARITY OK queued vehicle shedding and durable counters');
  // Alternate runtime ownership, preserving FIFO, payloads, and duplicate identity.
  const cross=join(output,'cross.sqlite');rmSync(cross,{force:true});
  const a=envelope(901),b=envelope(902,'vehicle_state'),c=envelope(903,'service_alert');
  const first=execute('ts',f([enqueue(a),enqueue(b),stats]),cross,'cross-ts1').result;
  assert.equal(first[2].pendingCount,2);
  const second=execute('rust',f([enqueue(a),peek,{op:'ack',sequence:1},peek,enqueue(c),stats]),cross,'cross-rust').result;
  assert.equal(second[0].duplicate,true);assert.deepEqual(second[1].envelope,a);assert.deepEqual(second[3].envelope,b);assert.equal(second[4].stored,true);assert.equal(second[5].pendingCount,2);
  const third=execute('ts',f([peek,{op:'ack',sequence:2},peek,{op:'ack',sequence:3},stats]),cross,'cross-ts2').result;
  assert.deepEqual(third[0].envelope,b);assert.deepEqual(third[2].envelope,c);assert.equal(third[4].pendingCount,0);
  console.log('PARITY OK cross-runtime SQLite handoff');
  const lines=['# Native spool parity and resources','','| Case | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---|---:|---:|---:|'];
  for(const name of ['queue','queue-large'])for(const v of ['ts','rust']){
    const xs=data.filter(x=>x.name===name&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];
    lines.push('| '+[name,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');
  }
  const md=lines.join('\n')+'\n';
  writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
}
if(mode==='child'){
  const fixture=JSON.parse(readFileSync(fixturePath,'utf8')),start=performance.now();
  const result=runTs(fixture,dbPath);console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else report();
