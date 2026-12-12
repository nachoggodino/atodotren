import assert from 'node:assert/strict';
import { readFileSync,writeFileSync,appendFileSync } from 'node:fs';
const variants=['baseline-before','lazy','semi4','semi2-old96','baseline-after'];
const reports=Object.fromEntries(variants.map(v=>[v,JSON.parse(readFileSync('rust-v8-control/'+v+'/worker-resource.json','utf8'))]));
for(const r of Object.values(reports))assert.equal(r.complete,true);
const lines=['# Whole worker V8 memory control (ARM64)','','Two baselines bracket the experimental variants. Peak RSS is process high-water, not heap only.','', '| Scenario | Variant | CPU ms/cycle (or import CPU ms) | Peak RSS MiB | Post-GC RSS MiB | CPU delta | Peak RSS delta |','|---|---|---:|---:|---:|---:|---:|'];
const data=[];
for(const before of reports['baseline-before'].scenarios){
  const after=reports['baseline-after'].scenarios.find(s=>s.name===before.name);
  const cpuRef=((before.cpuMsPerCycle??before.cpuMs)+(after.cpuMsPerCycle??after.cpuMs))/2;
  const rssRef=(before.processMaxRssBytes+after.processMaxRssBytes)/2;
  for(const v of variants){
    const s=reports[v].scenarios.find(s=>s.name===before.name);
    for(const key of ['trips','stopTimes','cyclesAttempted','successfulCycles','postgresPersistedFeeds','spooledFeeds','evidenceInserted','evidenceRepeated','matchedMadrid','nonMadrid','unmatched','invalid','responseBytes'])assert.equal(s.result[key],before.result[key],v+' '+s.name+' '+key);
    const cpu=s.cpuMsPerCycle??s.cpuMs,rss=s.processMaxRssBytes/1048576,afterGc=s.afterGc.rss/1048576;
    const cpuDelta=(cpu/cpuRef-1)*100,rssDelta=(s.processMaxRssBytes/rssRef-1)*100;
    data.push({scenario:s.name,variant:v,cpu,rss,afterGc,cpuDelta,rssDelta});
    lines.push('| '+[s.name,v,cpu.toFixed(2),rss.toFixed(2),afterGc.toFixed(2),cpuDelta.toFixed(1)+'%',rssDelta.toFixed(1)+'%'].join(' | ')+' |');
  }
}
const md=lines.join('\n')+'\n';writeFileSync('rust-v8-control/comparison.md',md);writeFileSync('rust-v8-control/comparison.json',JSON.stringify(data,null,2)+'\n');
if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
