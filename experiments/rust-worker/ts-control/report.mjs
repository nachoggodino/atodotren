import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const variants=['baseline','calendar','index'];
const reports=Object.fromEntries(variants.map(v=>[v,JSON.parse(readFileSync('rust-ts-control/'+v+'/worker-resource.json','utf8'))]));
for(const r of Object.values(reports))assert.equal(r.complete,true);
const lines=['# Whole TypeScript worker — isolated control','','Actual production worker and local PostgreSQL; three sequential configurations on one runner. One sample per scenario, diagnostic only.','', '| Scenario | Variant | CPU ms/cycle (or import CPU ms) | Peak RSS MiB | CPU delta | RSS delta |','|---|---|---:|---:|---:|---:|'];
const data=[];
for(const baseline of reports.baseline.scenarios){
  for(const v of variants){
    const s=reports[v].scenarios.find(s=>s.name===baseline.name);
    assert.ok(s);
    // Compare functional counters rather than wall time or generated timestamps.
    if(v!=='baseline')for(const key of ['trips','stopTimes','cyclesAttempted','successfulCycles','postgresPersistedFeeds','spooledFeeds','evidenceInserted','evidenceRepeated','matchedMadrid','nonMadrid','unmatched','invalid','responseBytes'])assert.equal(s.result[key],baseline.result[key],v+' '+s.name+' '+key);
    const cpu=s.cpuMsPerCycle??s.cpuMs,rss=s.processMaxRssBytes/1048576;
    const cpuDelta=(cpu/(baseline.cpuMsPerCycle??baseline.cpuMs)-1)*100,rssDelta=(s.processMaxRssBytes/baseline.processMaxRssBytes-1)*100;
    data.push({scenario:s.name,variant:v,cpu,rss,cpuDelta,rssDelta});
    lines.push('| '+[s.name,v,cpu.toFixed(2),rss.toFixed(2),cpuDelta.toFixed(1)+'%',rssDelta.toFixed(1)+'%'].join(' | ')+' |');
  }
}
const md=lines.join('\n')+'\n';writeFileSync('rust-ts-control/comparison.md',md);writeFileSync('rust-ts-control/comparison.json',JSON.stringify(data,null,2)+'\n');
if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
