import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { arch, cpus } from 'node:os';
import { prepareDatabase, workerPool, importFixture, buildTransferFixture, prepareFeeds, runAuditIngest, shiftDate, writeAuditReport,
  workloadVersion, cycles, tripCount, stopsPerTrip } from '../tests/helpers/resource-audit-workload.mjs';

const run = promisify(execFile);
const specs = [
  { name: 'night-empty', scenario: 'night-empty', trains: 0, offset: 0 },
  { name: 'night-alerts', scenario: 'night-alerts', trains: 0, offset: 0 },
  { name: 'running-12-stable', scenario: 'running', trains: 12, offset: -2 },
  { name: 'running-12-rotating', scenario: 'running', trains: 12, rotate: true, offset: -1 },
  { name: 'running-60-rotating', scenario: 'running', trains: 60, rotate: true, offset: 0 },
  { name: 'running-120-rotating', scenario: 'running', trains: 120, rotate: true, offset: 1 },
];

function memory() {
  const m = process.memoryUsage();
  return { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers };
}
function cpuMs(usage) { return (usage.user + usage.system) / 1000; }

async function child(name, date) {
  const directory = await mkdtemp(join(tmpdir(), 'atodotren-worker-resource-'));
  const pool = workerPool();
  try {
    const spec = specs.find(s => s.name === name);
    assert.ok(name === 'static-import' || spec);
    // Pre-encode protobufs outside the measured CPU interval. The real worker
    // still acquires, decodes, matches, normalizes, compresses and persists them.
    const workload = spec && prepareFeeds({ ...spec, date });
    const fixturePath = name === 'static-import' ? await buildTransferFixture(directory) : undefined;
    globalThis.gc();
    const before = memory();
    const startCpu = process.cpuUsage();
    const startTime = performance.now();
    const samples = [];
    let lastCpu = startCpu;
    let lastTime = startTime;
    let peak = before;
    let peakCandidates = 0;
    let polls = 0;
    const timings = { acquisitionDurationMs: 0, staticIndexDurationMs: 0, matchingNormalizationDurationMs: 0, persistenceDurationMs: 0 };
    function observeMemory() {
      const m = memory();
      peak = Object.fromEntries(Object.keys(m).map(k => [k,Math.max(peak[k],m[k])]));
      return m;
    }
    const result = name === 'static-import' ? await importFixture(pool, directory, '', fixturePath) :
      await runAuditIngest({ pool, directory, label: name, workload,
        onPoll: fields => {
          polls += 1;
          peakCandidates = Math.max(peakCandidates, fields.candidateCacheSize ?? 0);
          for (const key of Object.keys(timings)) timings[key] += fields[key] ?? 0;
          observeMemory();
        },
        onCycle: cycle => {
          const now = performance.now();
          const usage = process.cpuUsage();
          samples.push({ cycle, cpuMs: cpuMs({user:usage.user-lastCpu.user,system:usage.system-lastCpu.system}),
            wallMs: now-lastTime, ...observeMemory() });
          lastCpu = usage; lastTime = now;
        },
      });
    const usage = process.cpuUsage(startCpu);
    const wallMs = performance.now() - startTime;
    observeMemory();
    const beforeGc = memory();
    globalThis.gc();
    const afterGc = memory();
    const metrics = { name, date, trains: spec?.trains ?? null, rotate: spec?.rotate ?? false,
      cpuMs: cpuMs(usage), userCpuMs: usage.user/1000, systemCpuMs: usage.system/1000, wallMs,
      polls, cpuMsPerCycle: spec ? cpuMs(usage)/cycles : null, peakCandidates, before, peak, beforeGc, afterGc,
      // Node reports process lifetime high-water RSS in KiB, including setup.
      processMaxRssBytes: process.resourceUsage().maxRSS*1024,
      phaseWallMs: timings, samples, result: name === 'static-import' ? { trips: result.trips, stopTimes: result.stopTimes } : result };
    assert.ok(metrics.cpuMs > 0 && metrics.processMaxRssBytes > 0);
    if (spec) assert.equal(samples.length, cycles);
    console.log('RESOURCE_RESULT ' + JSON.stringify(metrics));
  } finally { await pool.end(); await rm(directory,{recursive:true,force:true}); }
}

if (process.argv[2] === '--scenario') {
  await child(process.argv[3], process.argv[4]);
} else {
  const baseline = JSON.parse(await readFile(new URL('../tests/fixtures/worker-resource-baseline.json', import.meta.url), 'utf8'));
  assert.equal(baseline.workloadVersion, workloadVersion);
  const admin = await prepareDatabase();
  const scenarios = [];
  let complete = false;
  try {
    const date = (await admin.query('SELECT current_date::text AS date')).rows[0].date;
    for (const spec of [{name:'static-import',offset:0},...specs]) {
      console.log('Measuring isolated worker process: ' + spec.name);
      const { stdout } = await run(process.execPath, ['--expose-gc',resolve('scripts/worker-resource.mjs'),'--scenario',spec.name,shiftDate(date,spec.offset)], {maxBuffer: 8*1024*1024});
      const line = stdout.split('\n').find(l => l.startsWith('RESOURCE_RESULT '));
      assert.ok(line, 'Missing resource result for ' + spec.name);
      const metrics = JSON.parse(line.slice('RESOURCE_RESULT '.length));
      const references = baseline.runs.map(run => run.scenarios.find(s => s.name === spec.name));
      assert.ok(references.every(Boolean), 'Missing reference for ' + spec.name);
      const referenceCpuMs = references.reduce((sum,r) => sum+r.cpuMs,0)/references.length;
      const referenceRssBytes = Math.max(...references.map(r => r.processMaxRssBytes));
      metrics.comparison = { referenceCpuMs, referenceRssBytes,
        cpuDeltaPercent: (metrics.cpuMs/referenceCpuMs-1)*100,
        rssDeltaPercent: (metrics.processMaxRssBytes/referenceRssBytes-1)*100 };
      scenarios.push(metrics);
      const {name,cpuMs,wallMs,cpuMsPerCycle,processMaxRssBytes,peakCandidates,before,peak,afterGc,phaseWallMs,polls} = metrics;
      console.log('RESOURCE_SCENARIO ' + JSON.stringify({name,cpuMs,wallMs,cpuMsPerCycle,processMaxRssBytes,peakCandidates,before,peak,afterGc,phaseWallMs,polls}));
    }
    complete = true;
  } finally {
    try {
      const report = { workloadVersion, commit: process.env.GITHUB_SHA ?? null, complete, referenceCommit: baseline.sourceCommit,
        environment: { node: process.version, arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length },
        fixture: { cycles, trips: tripCount, stopsPerTrip },
        caveats: ['fresh Node process per scenario; local PostgreSQL CPU excluded','sampled memory and process lifetime high-water RSS', 'phase durations are wall time, not CPU attribution', 'fixture encoding outside CPU interval; fixture buffers in baseline memory', 'no absolute CPU or RSS regression gates on hosted runners'],
        scenarios };
      await writeAuditReport('worker-resource',report,[
        '## Worker resource reference', '', 'Separate Node processes on a hosted runner, excluding PostgreSQL CPU. No absolute timing/RSS gates.',
        '', '| Scenario | CPU ms | Wall ms | CPU ms/cycle | Peak RSS MiB (lifetime) | Heap after GC MiB | Cache candidates | CPU vs ref | RSS vs ref |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...scenarios.map(s => '| ' + [s.name,s.cpuMs.toFixed(1),s.wallMs.toFixed(1),s.cpuMsPerCycle?.toFixed(2)??'—',(s.processMaxRssBytes/1048576).toFixed(1),(s.afterGc.heapUsed/1048576).toFixed(1),s.peakCandidates,s.comparison.cpuDeltaPercent.toFixed(2)+'%',s.comparison.rssDeltaPercent.toFixed(2)+'%'].join(' | ') + ' |'),
        '', 'Per-cycle CPU and sampled memory, cold/warm phases and wall-clock stage totals are available in JSON. Complete: ' + complete,
      ].join('\n'));
    } finally { await admin.end(); }
  }
}
