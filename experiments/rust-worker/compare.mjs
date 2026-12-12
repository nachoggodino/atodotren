import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { matchTrip, fallbackLookupKey, tripLookupKey } from '../../packages/gtfs-realtime/dist/matcher.js';

const date = '20261210';
const passes = 12;
const output = 'rust-worker-report';
const [mode, file, variant] = process.argv.slice(2);
const optional = (s) => s === '-' ? undefined : s;
const time = (s) => s === '-' ? undefined : [Math.floor(Number(s)/3600), Math.floor(Number(s)/60)%60, Number(s)%60].map(n=>String(n).padStart(2,'0')).join(':');
const row = (...fields) => fields.join('\t');
function generate(scale) {
  const lines = [];
  let id = 0;
  for (let i=0; i<120*scale; i++) {
    const trip = 'trip-'+i, route = '10-route-'+i%12, start = 86400+i, stop = 'stop-'+i%30;
    lines.push(row('C',id++,'active',trip,route,start,i%13===0?'20261209':date,stop));
    if(i%3===0) lines.push(row('C',id++,'previous',trip,route,start,date,stop));
    if(i%11===0) lines.push(row('C',id++,'active',trip,route,start,date,stop));
    lines.push(row('Q',trip,route,start,date,'-'));
    lines.push(row('Q','-',route,start,date,stop));
    lines.push(row('Q','missing',route,start,date,'wrong-stop'));
    lines.push(row('Q',trip,route,start,'20261211','-'));
  }
  lines.push(row('C',id++,'active','incomplete','10-incomplete',1,date,'s'));
  lines.push(row('C',id++,'active','undated','10-undated',2,'-','s'));
  lines.push(row('Q','incomplete','10-incomplete',1,date,'s'));
  lines.push(row('Q','undated','10-undated',2,date,'s'));
  lines.push(row('Q','national','-', '-',date,'-'));
  lines.push(row('Q','missing','20-route','-',date,'-'));
  lines.push(row('Q','missing','10-route','-',date,'-'));
  return lines.join('\n')+'\n';
}
function parseFixture(path) {
  const candidates=[], queries=[];
  for(const line of readFileSync(path,'utf8').trimEnd().split('\n')) {
    const [tag,...f]=line.split('\t');
    if(tag==='C') {
      const [id,position,tripId,routeId,start,d,stopId]=f;
      candidates.push({lineId:id,feedVersionId:position,versionPosition:position,tripId,routeId,serviceId:'service',branchId:'branch',servicePatternId:'pattern',firstTimeSeconds:Number(start),stops:[{stopSequence:1,stopId,stationId:stopId}],serviceDates:d==='-'?undefined:new Set([d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6)])});
    } else {
      const [tripId,routeId,start,d,stopId]=f;
      queries.push({descriptor:{tripId:optional(tripId),routeId:optional(routeId),startTime:time(start),startDate:d,scheduleRelationship:'SCHEDULED'},hints:stopId==='-'?[]:[{stopSequence:1,stopId}],seconds:optional(start)});
    }
  }
  return {candidates,queries};
}
function run(path,kind) {
  const init=performance.now();
  const {candidates,queries}=parseFixture(path);
  const base={candidates,incompleteLookupKeys:new Set([tripLookupKey('incomplete')]),knownNationalTripIds:new Set(['national'])};
  const trips=new Map(), fallbacks=new Map();
  function add(map,key,c){const list=map.get(key);if(list)list.push(c);else map.set(key,[c]);}
  if(kind==='indexed') for(const c of candidates) {
    add(trips,c.tripId,c);add(fallbacks,fallbackLookupKey(c.routeId,c.firstTimeSeconds),c);
  }
  function lookup(q) {
    const d=q.descriptor;
    const selected=kind==='indexed'?[...new Set([...(trips.get(d.tripId)??[]),...(d.routeId!==undefined&&q.seconds!==undefined?fallbacks.get(fallbackLookupKey(d.routeId,Number(q.seconds)))??[]:[])])]:candidates;
    const r=matchTrip(kind==='indexed'?{...base,candidates:selected}:base,d,q.hints);
    return r.disposition+':'+(r.candidate?.lineId??'');
  }
  const setupMs=performance.now()-init;
  const results=queries.map(lookup);
  let checksum=0;
  const started=performance.now();
  for(let p=0;p<passes;p++) for(const q of queries) checksum+=lookup(q).length;
  const matchMs=performance.now()-started;
  console.log(JSON.stringify({setupMs,matchMs,checksum,results}));
}
function median(xs){const s=[...xs].sort((a,b)=>a-b);return s[Math.floor(s.length/2)];}
function execute(command,args,tag) {
  const stats=join(output,tag+'.time');
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',stats,command,...args],{encoding:'utf8',maxBuffer:16*1024*1024,timeout:120000});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const [user,system,rssKiB,wallSeconds]=readFileSync(stats,'utf8').trim().split(/\s+/).map(Number);
  const {results,...metrics}=JSON.parse(r.stdout);
  return {results,metrics:{...metrics,cpuMs:(user+system)*1000,rssKiB,wallSeconds}};
}
function report() {
  mkdirSync(output,{recursive:true});
  const data=[];
  const variants=['ts-linear','ts-indexed','rust-linear','rust-indexed'];
  for(const scale of [1,2,5,10]) {
    const fixture=join(output,'fixture-'+scale+'.tsv');
    writeFileSync(fixture,generate(scale));
    let expected,checksum;
    const samples=Object.fromEntries(variants.map(v=>[v,[]]));
    for(let i=0;i<5;i++) {
      // Rotate order to reduce thermal / shared-runner bias.
      for(let j=0;j<variants.length;j++) {
        const v=variants[(i+j)%variants.length], kind=v.split('-')[1];
        const cmd=v.startsWith('ts')?[process.execPath,[process.argv[1],'run',fixture,kind]]]:[process.env.RUST_MATCHER_BIN??'/tmp/atodotren-rust-matcher',[fixture,kind]];
        const result=execute(cmd[0],cmd[1],scale+'-'+i+'-'+v);
        if(expected===undefined){expected=result.results;checksum=result.metrics.checksum;}
        assert.deepEqual(result.results,expected,scale+' '+v+' semantic parity');
        assert.equal(result.metrics.checksum,checksum,scale+' '+v+' checksum');
        samples[v].push(result.metrics);
      }
    }
    for(const v of variants) {
      const s=samples[v];
      const med=Object.fromEntries(Object.keys(s[0]).map(k=>[k,median(s.map(x=>x[k]))]));
      data.push({scale,queries:expected.length,passes,variant:v,median:med,samples:s});
    }
  }
  const lines=['# Rust matcher experiment','', 'All per-query outputs and repeated-work checksums matched the production TypeScript matcher.','', '| Load multiplier | Variant | Matching ms | Setup ms | CPU ms (process) | Peak RSS MiB | Wall s |','|---:|---|---:|---:|---:|---:|---:|'];
  for(const r of data) { const m=r.median;lines.push('| '+[r.scale,r.variant,m.matchMs.toFixed(2),m.setupMs.toFixed(2),m.cpuMs.toFixed(0),(m.rssKiB/1024).toFixed(2),m.wallSeconds.toFixed(2)].join(' | ')+' |'); }
  lines.push('', 'Scope: synthetic explicit-date matching only, not a worker migration. RSS/CPU include runtime and fixture parsing; matching times exclude setup and parity output. No database or network. Load multiplier is not proof of actual multiregion support.');
  const markdown=lines.join('\n')+'\n';
  writeFileSync(join(output,'report.json'),JSON.stringify({node:process.version,arch:process.arch,passes,data},null,2)+'\n');
  writeFileSync(join(output,'report.md'),markdown);
  if(process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,markdown);
  console.log(markdown);
}
if(mode==='run')run(file,variant);
else report();
