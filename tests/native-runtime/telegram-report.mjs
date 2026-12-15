import assert from 'node:assert/strict';
import { spawnSync,execFile } from 'node:child_process';
import { mkdirSync,writeFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { Pool } from 'pg';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { Buffer } from 'node:buffer';
import { ReportingService } from '@atodotren/worker/reporting-service';
import { statusReport,incidentsReport,trainsReport,trainReport,pilotReport } from '@atodotren/worker/reporting-operations';
import { prepareDatabase,workerPool,importFixture,prepareFeeds,shiftDate,localAuditUrl } from '../helpers/resource-audit-workload.mjs';
import { seedNativeHistory,finalizeNativeHistory } from '../helpers/native-history-fixture.mjs';

const output=resolve('rust-telegram-report');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
function run(name,now,actions,command='telegram-report'){
  const file=join(output,name+'.json');
  writeFileSync(file,JSON.stringify({now:now.toISOString(),actions}));
  const r=spawnSync(binary,[command,file,'1'],{encoding:'utf8',timeout:90_000,maxBuffer:16*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  return JSON.parse(r.stdout).result;
}
// Raw PG bigint values are strings in node-postgres, JSON numbers in native
// SQL row_to_json. Compare value semantics without requiring its driver encoding.
// Preserve ID/string semantics for command parsing and all constructed reports.
function canonicalRaw(value){
  if(value instanceof Date)return value.toISOString();
  if(Array.isArray(value))return value.map(canonicalRaw);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,canonicalRaw(v)]));
  if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return value+'T00:00:00.000Z';
  if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(value)&&Number.isFinite(Date.parse(value)))return new Date(value).toISOString();
  if(typeof value==='string'&&/^-?\d+$/.test(value)&&Number.isSafeInteger(Number(value)))return Number(value);
  return value;
}
function compare(actual,expected,label){
  if(expected instanceof Date)return assert.equal(canonicalRaw(actual),canonicalRaw(expected),label);
  if(typeof expected==='number')return assert.equal(actual,expected,label);
  if(Array.isArray(expected)){
    assert.equal(actual.length,expected.length,label);
    expected.forEach((v,i)=>compare(actual[i],v,label+'.'+i));return;
  }
  if(expected&&typeof expected==='object'){
    assert.deepEqual(Object.keys(actual).sort(),Object.keys(expected).sort(),label);
    for(const [key,value] of Object.entries(expected))compare(actual[key],value,label+'.'+key);
    return;
  }
  assert.equal(actual,expected,label);
}
async function notifications(admin,today){
  const messages=[];
  let nextId=900;
  const server=createServer(async(req,res)=>{
    assert.equal(req.method,'POST');
    assert.equal(req.url,'/botfake-token/sendMessage');
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.chat_id,'202');assert.equal(body.parse_mode,'HTML');
    assert.equal(body.disable_notification,false);assert.ok(body.text.length<=4000);
    messages.push(body.text);
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({ok:true,result:{message_id:nextId++}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const run=async(name,actions,command='telegram-notifications')=>{
      const file=join(output,name+'.json');
      writeFileSync(file,JSON.stringify({base,actions}));
      const {stdout}=await promisify(execFile)(binary,[command,file,'1'],{timeout:90000,maxBuffer:2*1024*1024});
      return JSON.parse(stdout).result;
    };
    const digest=at=>({op:'digest',at});
    const incident=at=>({op:'incidents',at});
    // 04:00 UTC is in the normal digest window in both Madrid offsets.
    const before=today+'T01:00:00Z',normal=today+'T04:00:00Z';
    assert.deepEqual(await run('normal-digest',[digest(before),digest(normal),digest(normal)]),
      [{ok:'before-readiness'},{ok:'normal'},{ok:'normal'}]);
    assert.equal(messages.length,1);assert.match(messages[0],/Daily operations digest/);
    const tomorrow=shiftDate(today,1);
    assert.deepEqual(await run('provisional-digest',[digest(tomorrow+'T07:00:00Z'),digest(tomorrow+'T07:00:00Z')]),
      [{ok:'provisional'},{ok:'provisional'}]);
    assert.equal(messages.length,2);assert.match(messages[1],/PROVISIONAL DIGEST/);
    const at=new Date().toISOString();
    await admin.query("INSERT INTO operations.notification_incident(incident_key,opened_at,last_observed_at,occurrence_count) VALUES ('spool.shedding',$1,$1,1),('ingest.stale',$1,$1,9),('ingest.repeated_failure',$1,$1,2) ON CONFLICT(incident_key) DO UPDATE SET opened_at=EXCLUDED.opened_at,last_observed_at=EXCLUDED.last_observed_at,occurrence_count=EXCLUDED.occurrence_count,is_open=true,recovered_at=NULL",[at]);
    assert.deepEqual(await run('active-incidents',[incident(at),incident(at)]),[{ok:null},{ok:null}]);
    assert.equal(messages.length,3);assert.match(messages[2],/ACTIVE INCIDENT/);assert.match(messages[2],/spool · shedding/);
    await admin.query("UPDATE operations.notification_incident SET is_open=false,recovered_at=clock_timestamp(),last_observed_at=clock_timestamp() WHERE incident_key IN ('spool.shedding','ingest.stale','ingest.repeated_failure')");
    assert.deepEqual(await run('recovered-incidents',[incident(at),incident(at)]),[{ok:null},{ok:null}]);
    assert.equal(messages.length,4);assert.match(messages[3],/RECOVERED/);assert.match(messages[3],/spool · shedding/);
    const {rows}=await admin.query("SELECT delivery_type,attempt_count,delivered_at IS NOT NULL AS delivered FROM operations.telegram_delivery ORDER BY delivery_type");
    assert.deepEqual(rows,[
      {delivery_type:'digest_normal',attempt_count:1,delivered:true},
      {delivery_type:'digest_provisional',attempt_count:1,delivered:true},
      {delivery_type:'incident_active',attempt_count:1,delivered:true},
      {delivery_type:'incident_recovery',attempt_count:1,delivered:true}
    ]);
    const tick=(minutes)=>new Date(Date.parse(at)+minutes*60000).toISOString();
    const available=value=>({available:true,value});
    const sample=(minutes,cpu,disk)=>({op:'sample',at:tick(minutes),sample:{
      hostCpuRatio:available(cpu),hostDiskFreeRatio:available(disk)
    }});
    const check=async(name,actions)=>run(name,actions,'telegram-monitor');
    assert.deepEqual(await check('monitor-before-duration',[sample(0,0.95,0.10),sample(14,0.95,0.10)]),[{ok:null},{ok:null}]);
    assert.equal(messages.length,4,'no early CPU or warning-only disk alert');
    assert.deepEqual(await check('monitor-after-restart',[sample(15,0.95,0.05),sample(16,0.95,0.05)]),[{ok:null},{ok:null}]);
    assert.equal(messages.length,6);
    assert.match(messages[4],/resource · cpu/);assert.match(messages[5],/resource · disk/);
    // Missing measurement must not close an episode.
    assert.deepEqual(await check('monitor-no-data',[{op:'sample',at:tick(17),sample:{}}]),[{ok:null}]);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM operations.telegram_monitor_episode WHERE is_open")).rows[0].n,2);
    assert.deepEqual(await check('monitor-recovery',[sample(18,0.1,0.5),sample(19,0.1,0.5)]),[{ok:null},{ok:null}]);
    assert.equal(messages.length,8);assert.match(messages[6],/RECOVERED/);assert.match(messages[7],/RECOVERED/);
    const pg=(minutes,available)=>({op:'postgres',at:tick(minutes),available});
    assert.deepEqual(await check('monitor-postgres-outage',[pg(20,false),pg(21,false),pg(22,false),pg(23,false),pg(24,true),pg(25,true)]),
      [{ok:false},{ok:false},{ok:false},{ok:false},{ok:true},{ok:true}]);
    assert.equal(messages.length,10);assert.match(messages[8],/postgres · unavailable/);assert.match(messages[9],/RECOVERED/);
    const monitorRows=(await admin.query("SELECT delivery_type,attempt_count,delivered_at IS NOT NULL AS delivered FROM operations.telegram_delivery WHERE delivery_type LIKE 'monitor_%' ORDER BY delivery_type")).rows;
    assert.deepEqual(monitorRows,[
      {delivery_type:'monitor_active',attempt_count:1,delivered:true},{delivery_type:'monitor_active',attempt_count:1,delivered:true},
      {delivery_type:'monitor_recovery',attempt_count:1,delivered:true},{delivery_type:'monitor_recovery',attempt_count:1,delivered:true}
    ]);
    console.log('NATIVE TELEGRAM WATCHDOG CONTRACT OK: sustained pressure, warning vs critical, restart, unavailable sample, recovery and local PostgreSQL outage notice');
    console.log('NATIVE TELEGRAM NOTIFICATION CONTRACT OK: normal/provisional digests, restart deduplication, alert threshold, exclusive stale owner and recovery');
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
async function report(){
  mkdirSync(output,{recursive:true});
  const directory=await mkdtemp(join(tmpdir(),'telegram-report-'));
  const admin=await prepareDatabase();
  const worker=workerPool();
  const pool=new Pool({connectionString:localAuditUrl('TEST_TELEGRAM_DATABASE_URL'),ssl:false,max:2,statement_timeout:5000});
  try{
    const today=(await admin.query("SELECT (clock_timestamp() AT TIME ZONE 'Europe/Madrid')::date::text AS date")).rows[0].date;
    const date=shiftDate(today,-1),now=new Date(today+'T05:30:00Z');
    await importFixture(worker,directory);
    const workerUrl=localAuditUrl('TEST_WORKER_DATABASE_URL');
    const workload=prepareFeeds({date,scenario:'running',trains:100,count:1});
    await seedNativeHistory({databaseUrl:workerUrl,directory,label:'telegram-reports',workload});
    await finalizeNativeHistory({databaseUrl:workerUrl,directory,serviceDate:date,now,expectedJourneys:100});
    const reporting=new ReportingService(pool,()=>now);
    const candidates=await reporting.lineCandidates('C1');
    const stations=await reporting.stationCandidates('Átocha');
    assert.ok(candidates.length>0&&stations.length>0);
    const line=candidates[0].id,station=stations[0].id;
    const commands=['/daily yesterday','/station Nuevos Ministerios','/line@my_bot C1 '+date,
      '/trains C1','/train live:123','/help','/sql SELECT 1','/daily 2024-01-01','/daily 2026-02-30','/line yesterday'];
    const actions=commands.map(text=>({op:'parse',text}));
    const expected=[
      {ok:{name:'daily',date}},{ok:{name:'station',query:'Nuevos Ministerios'}},{ok:{name:'line',query:'C1',date}},
      {ok:{name:'trains',query:'C1'}},{ok:{name:'train',trainId:'live:123'}},{ok:{name:'help'}},
      {error:'Unknown command /sql; use /help'},
      {error:'Date must be within 400 days before or one day after the current Madrid service date'},
      {error:'Date must be a real ISO calendar date'},{error:'/line name must contain 1 through 100 characters'}
    ];
    const journey=(await admin.query("SELECT service_date::text||':'||id::text AS id FROM core.journey WHERE service_date=$1 ORDER BY id LIMIT 1",[date])).rows[0].id;
    // Freeze representative resource samples spanning a Madrid service-day boundary.
    await admin.query("INSERT INTO operations.telegram_resource_sample(sampled_at,database_bytes) VALUES ($1,1000000),($2,1500000)",
      [date+'T12:00:00Z',today+'T05:00:00Z']);
    const queries=[
      [{op:'lineCandidates',query:'C1'},()=>reporting.lineCandidates('C1')],
      [{op:'lineCandidates',query:'C-1'},()=>reporting.lineCandidates('C-1')],
      [{op:'stationCandidates',query:'Átocha'},()=>reporting.stationCandidates('Átocha')],
      [{op:'stationCandidates',query:'not-a-station'},()=>reporting.stationCandidates('not-a-station')],
      [{op:'daily',date},()=>reporting.daily(date)],
      [{op:'daily',date:shiftDate(date,-7)},()=>reporting.daily(shiftDate(date,-7))],
      [{op:'line',id:line,date},()=>reporting.line(line,date)],
      [{op:'station',id:station,date},()=>reporting.station(station,date)],
      [{op:'line',id:999999999,date},()=>reporting.line(999999999,date)],
      [{op:'station',id:999999999,date},()=>reporting.station(999999999,date)],
      [{op:'status'},()=>statusReport(reporting)],
      [{op:'incidents'},()=>incidentsReport(reporting)],
      [{op:'trains',id:line},()=>trainsReport(reporting,line)],
      [{op:'train',trainId:journey},()=>trainReport(reporting,journey)],
      [{op:'train',trainId:'live:not-found'},()=>trainReport(reporting,'live:not-found')],
      [{op:'pilot'},()=>pilotReport(reporting)]
    ];
    for(const [action,fn] of queries){actions.push(action);expected.push(await fn());}
    const actual=run('report-contract',now,actions);
    assert.equal(actual.length,expected.length);
    for(const [i,action] of actions.entries()){
      // Raw operational rows have driver-specific timestamp and bigint formats.
      if(['status','incidents','train'].includes(action.op)){
        assert.deepEqual(canonicalRaw(actual[i]),canonicalRaw(expected[i]),action.op);
      }else if(action.op==='pilot'){
        // DB size can change due to actual connection/setup activity; assert
        // all other facts, and require a positive measured DB size in both.
        assert.ok(actual[i].databaseBytes>0&&expected[i].databaseBytes>0);
        compare({...actual[i],databaseBytes:expected[i].databaseBytes},expected[i],action.op);
      }else compare(actual[i],expected[i],action.op);
    }
    const formatActions=[{op:'help'}];
    const formatChecks=[text=>{assert.match(text,/^<b>🚆 Atodotren operations bot<\/b>/u);for(const command of ['status','daily','pilot','resources','incidents','line','station','trains','train'])assert.ok(text.includes('/'+command));}];
    for(const result of actual){
      if(result?.kind){
        formatActions.push({op:'report',report:result});
        formatChecks.push(text=>{
          assert.ok(text.startsWith('<b>')&&text.length>0);
          if(['daily','line','station'].includes(result.kind)){
            assert.match(text,/Punctual within 2 min:/u);
            assert.match(text,/Coverage:/u);
            assert.match(text,/median is approximate/u);
            if(result.kind==='daily')assert.match(text,result.finalization.status==='verified'?/Verified daily aggregate/u:/not finalized/u);
            else {assert.match(text,/Stop-call aggregate/u);assert.doesNotMatch(text,/⏳/u);}
          }else if(result.kind==='status')assert.match(text,/System status/u);
          else if(result.kind==='pilot')assert.match(text,/Pilot progress/u);
          else if(result.kind==='incidents')assert.match(text,/Incidents|Incident episodes/u);
          else if(result.kind==='trains')assert.match(text,/live trains/u);
          else if(result.kind==='train')assert.ok(text.includes(result.trainId));
        });
      }
    }
    const measurement=value=>({available:true,value});
    const unavailable={available:false,reason:'fixture <unavailable> & safe'};
    const sample={generatedAt:'2026-09-04T09:30:00Z',hostCpuRatio:unavailable,telegramProcessCpuRatio:measurement(0.9125),
      hostMemoryRatio:measurement(0.25),telegramContainerMemoryRatio:measurement(0.1),telegramProcessRssBytes:measurement(8192000),
      hostDiskFreeRatio:unavailable,spoolFreeRatio:measurement(0.075),databaseBytes:measurement(12345678),spoolBytes:unavailable};
    const trend=[{databaseBytes:measurement(10000000)}];
    const thresholds={cpuRatio:0.9,memoryRatio:0.85,diskWarningRatio:0.15,diskCriticalRatio:0.08};
    formatActions.push({op:'resources',sample,trend,thresholds});
    formatChecks.push(text=>{
      assert.match(text,/🔴 CPU: <b>91\.3%<\/b>/u);
      assert.match(text,/🟢 Memory: <b>25\.0%<\/b> · bot RSS 7\.8 MiB/u);
      assert.match(text,/🔴 Disk free: <b>7\.5%<\/b>/u);
      assert.match(text,/Database: <b>11\.8 MiB<\/b> · trend \+2\.2 MiB/u);
      assert.match(text,/fixture &lt;unavailable&gt; &amp; safe/u);
    });
    for(const incident of [
      {active:true,key:'ingest.stale',openedAt:'2026-09-04T09:30:00Z',observations:3,detail:'Atocha & <C1>'},
      {active:false,key:'resource.cpu',openedAt:'2026-09-04T09:30:00Z',recoveredAt:'2026-09-04T09:50:00Z'}
    ]){
      formatActions.push({op:'incident',incident});formatChecks.push(text=>{
        assert.match(text,incident.active?/ACTIVE INCIDENT/u:/RECOVERED/u);
        assert.match(text,/04 Sept, 11:30/u);
        if(incident.active){assert.match(text,/Confirmed observations: <b>3<\/b>/u);assert.match(text,/Atocha &amp; &lt;C1&gt;/u);}
        else assert.match(text,/Recovered: <b>04 Sept, 11:50<\/b>/u);
      });
    }
    // Real text paths for nonempty incidents/live trains and escaping even if
    // the historical database has no fresh state.
    for(const report of [
      {kind:'trains',line:{code:'C-1'},trains:[{trainId:'live:<&>',station:'Atocha & <C1>',status:'IN_TRANSIT_TO',delaySeconds:-59.6,capturedAt:'2026-09-04T09:30:00Z'}]},
      {kind:'incidents',incidents:[{is_open:true,incident_key:'quality.<bad>',last_observed_at:'2026-09-04T09:30:00Z',occurrence_count:1234}]},
      {kind:'status',generatedAt:'2026-09-04T09:30:00Z',openIncidents:0,openMonitorEpisodes:[{monitor_key:'<unsafe&monitor>'}],ingestion:null,canonical:null,latestFinalization:null,staticFeed:null}
    ]){
      formatActions.push({op:'report',report});formatChecks.push(text=>{
        if(report.kind==='trains'){assert.match(text,/C1 · live trains/u);assert.match(text,/live:&lt;&amp;&gt;/u);assert.match(text,/Atocha &amp; &lt;C1&gt;/u);assert.match(text,/−1m 00s/u);}
        else if(report.kind==='incidents'){assert.match(text,/quality · &lt;bad&gt;/u);assert.match(text,/1,234 observations/u);}
        else{assert.match(text,/&lt;unsafe&amp;monitor&gt;/u);assert.doesNotMatch(text,/[{}"]+/u);}
      });
    }
    const rendered=run('format-contract',now,formatActions,'telegram-format');
    assert.equal(rendered.length,formatChecks.length);
    rendered.forEach((text,i)=>formatChecks[i](text));
    assert.ok(rendered.every(text=>text.length<=4000),'bounded representative message text');
    const routeCommands=['/help','/status','/incidents','/daily '+date,'/line C1 '+date,
      '/station Atocha '+date,'/line not-a-line','/trains C1','/train '+journey,'/sql SELECT 1','/station a '+date];
    const routeActual=run('command-contract',now,routeCommands.map(text=>({op:'command',text})),'telegram-commands');
    const patterns=[/Atodotren operations bot/u,/System status/u,/Incidents|Incident episodes/u,
      /Verified daily aggregate[\s\S]*Technical/u,/C1[\s\S]*Stop-call aggregate/u,
      /Atocha[\s\S]*Stop-call aggregate/iu,/No matching line/u,/No fresh trains/u,/Journey/u,null,/Several stations match/u];
    for(const [i,pattern] of patterns.entries()){
      if(pattern){assert.match(routeActual[i].ok.text,pattern,routeCommands[i]);assert.equal(routeActual[i].ok.parseMode,'HTML');}
      else assert.deepEqual(routeActual[i],{error:'Unknown command /sql; use /help'});
    }
    for(const i of [3,4,5])assert.ok(routeActual[i].ok.chart.points.length>0);
    const choices=routeActual.at(-1).ok.buttons;
    assert.ok(choices.length>=2&&choices.length<=5);
    const chosen=choices[0][0].callback_data;
    assert.match(chosen,/^r:[A-Za-z0-9_-]{16}$/);
    const target=(await admin.query("SELECT entity_kind,callback_action,entity_id,report_date::text FROM operations.telegram_callback WHERE callback_id=$1",[chosen.slice(2)])).rows[0];
    assert.equal(target.entity_kind,'station');assert.equal(target.callback_action,'report');assert.equal(target.report_date,date);
    const callbackResponse=run('callback-contract',now,[
      {op:'callback',data:chosen},{op:'callback',data:'invalid'},{op:'callback',data:'r:nonexistent12345'}
    ],'telegram-commands');
    assert.match(callbackResponse[0].ok.text,/Stop-call aggregate|No aggregate data/u);
    assert.deepEqual(callbackResponse[1],{ok:{text:'⚪ This selection is invalid or expired.',parseMode:'HTML'}});
    assert.deepEqual(callbackResponse[2],{ok:{text:'⚪ This selection has expired. Run the command again.',parseMode:'HTML'}});
    const resourceActions=Array.from({length:14},()=>({op:'collect'}));
    resourceActions.push({op:'command',text:'/resources'});
    // Resource fixture uses the actual local filesystem and actual reporting
    // role. Don't compare live CPU/RSS values across unrelated processes.
    const resourceResults=run('resource-contract',now,resourceActions,'telegram-commands');
    const samples=resourceResults.slice(0,14).map(r=>r.ok);
    assert.equal(samples[0].sample.telegramProcessCpuRatio.available,false);
    assert.equal(samples.at(-1).sample.telegramProcessCpuRatio.available,true);
    assert.equal(samples.at(-1).trend.length,12);
    assert.ok(samples.every(r=>r.sample.databaseBytes.available&&r.sample.databaseBytes.value>0&&r.sample.telegramProcessRssBytes.value>0));
    assert.ok(samples.every(r=>r.sample.workerContainerMemoryRatio.available===false&&r.sample.hostCpuRatio.available===false));
    assert.match(resourceResults.at(-1).ok.text,/System resources/);
    const daily=actual[commands.length+4];
    assert.equal(daily.finalization.status,'verified');
    assert.ok(daily.metrics.scheduledStopOpportunities>0);
    assert.ok(daily.metrics.usableObservations>0);
    const pilot=actual.at(-1);
    assert.equal(pilot.serviceDays,1);assert.equal(pilot.measuredDatabaseGrowthBytes,500000);
    assert.ok(pilot.projectedVariableGrowth14DaysBytes>0);
    writeFileSync(join(output,'reporting-report.json'),JSON.stringify({actions:actions.length,day:date,verified:true,metrics:daily.metrics,lookup:candidates.length},null,2));
    await notifications(admin,today);
    console.log('NATIVE TELEGRAM REPORT CONTRACT OK: bounded parsing, real lookup, finalized and empty aggregates, operational views, train identity and pilot growth');
  }finally{await pool.end();await worker.end();await admin.end();await rm(directory,{recursive:true,force:true});}
}
await report();
