import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { canonicalizeJourneys } from '@atodotren/canonical-journeys';
import { prepareFeeds, runAuditIngest, shiftDate } from './resource-audit-workload.mjs';
import { createPostgresMeter, difference } from './postgres-meter.mjs';
import { cycleMs } from './database-transfer-workload.mjs';

// Experiment only: the production service is the oracle, including its
// reduction, locking, provenance, report counters and mutation guards.
const scope = `feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date
  AND start_time IS NOT DISTINCT FROM $4`;
const cursor = '(captured_at,id) <= ($5::timestamptz,$6::bigint)';
const fingerprint = filter => `encode(sha256(convert_to(coalesce(string_agg(
  to_jsonb(e)::text, E'\\n' ORDER BY captured_at,id) ${filter},''),'UTF8')),'hex')`;
const fullDigest = `SELECT count(*)::int AS n,${fingerprint('')} AS digest
  FROM ingest.stop_evidence e WHERE ${scope}`;
const prefixDigest = `SELECT count(*) FILTER (WHERE ${cursor})::int AS prefix_n,
  ${fingerprint('FILTER (WHERE '+cursor+')')} AS prefix_digest,
  count(*)::int AS n,${fingerprint('')} AS digest
  FROM ingest.stop_evidence e WHERE ${scope}`;

const fields = [
  ['stop_sequence','integer'],['renfe_arrival_at','timestamptz'],
  ['renfe_arrival_delay_seconds','integer'],['derived_delay_seconds','integer'],
  ['delay_discrepancy_seconds','integer'],['first_stopped_presence_at','timestamptz'],
  ['selected_delay_seconds','integer'],['selected_delay_source','text'],['evidence_status','text'],
  ['evidence_first_captured_at','timestamptz'],['evidence_selected_captured_at','timestamptz'],
  ['evidence_selected_source_at','timestamptz'],['evidence_selected_idempotency_key','text'],
  ['stop_relationship','text'],['canonical_algorithm_version','text'],['repair_version','integer'],
  ['matching_method','text'],['matching_version','text'],
];
const batchSql = `UPDATE core.journey_stop s SET
  ${fields.slice(1).filter(([name])=>!['first_stopped_presence_at','repair_version'].includes(name))
    .map(([name])=>name+'=v.'+name).join(',')},
  first_stopped_presence_at=coalesce(s.first_stopped_presence_at,v.first_stopped_presence_at),
  repair_version=greatest(s.repair_version,v.repair_version),
  repaired_at=CASE WHEN v.repair_version>0 THEN coalesce(s.repaired_at,clock_timestamp()) ELSE s.repaired_at END,
  updated_at=clock_timestamp()
  FROM jsonb_to_recordset($3::jsonb) AS v(${fields.map(([n,t])=>n+' '+t).join(',')})
  WHERE s.service_date=$1::date AND s.journey_id=$2::bigint AND s.stop_sequence=v.stop_sequence`;

function group(sql) {
  if (/FROM ingest\.stop_evidence/.test(sql)) return 'evidence';
  if (/UPDATE core\.journey_stop/.test(sql)) return 'stop-write';
  if (/INSERT INTO core\.journey_stop/.test(sql)) return 'materialize';
  if (/FROM core\.journey_stop/.test(sql)) return 'stop-read';
  if (/FROM gtfs_static\.trip AS trip/.test(sql)) return 'static';
  return 'other';
}

async function makeVariant(workerUrl,name) {
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:2,statement_timeout:60000});
  const checkpoints=new Map();
  let stats;
  const cached=name.includes('checkpoint');
  const batched=name.includes('batch');
  const query=async (client,sql,params,category=group(sql))=>{
    const before=meter.snapshot();
    const started=performance.now();
    const result=await client.query(sql,params);
    const delta=difference(meter.snapshot(),before);
    const current=stats.groups[category]??={calls:0,sentBytes:0,receivedBytes:0,dataRows:0,wallMs:0};
    current.calls++;
    for(const k of ['sentBytes','receivedBytes','dataRows'])current[k]+=delta[k];
    current.wallMs+=performance.now()-started;
    return result;
  };
  const proxy={
    query:(sql,params)=>query(pool,sql,params),
    async connect(){
      const client=await pool.connect();
      let pending=[];
      let stagedCheckpoint=null;
      const flush=async()=>{
        if(!pending.length)return;
        const [date,journey]=pending[0];
        assert.ok(pending.every(p=>p[0]===date&&p[1]===journey&&p.length===20));
        const values=pending.map(p=>Object.fromEntries(fields.map(([n],i)=>[n,p[i+2]])));
        const result=await query(client,batchSql,[date,journey,JSON.stringify(values)],'stop-write');
        assert.equal(result.rowCount,pending.length,'Batch must update every expected stop');
        pending=[];
      };
      return {
        async query(sql,params){
          if(batched&&/UPDATE core\.journey_stop SET renfe_arrival_at = \$4/.test(sql)){
            pending.push(params);
            return {rowCount:1,rows:[]}; // caller does not consume UPDATE results
          }
          if(sql==='ROLLBACK'){pending=[];stagedCheckpoint=null;}
          else await flush();
          if(cached&&sql==='BEGIN')return query(client,'BEGIN ISOLATION LEVEL REPEATABLE READ',params);
          if(cached&&/SELECT captured_at, ingest\.sha256_to_hex\(idempotency_key\)/.test(sql)&&sql.includes('FROM ingest.stop_evidence')){
            const key=JSON.stringify(params);
            const old=checkpoints.get(key);
            let digest,valid=false;
            if(old){
              digest=(await query(client,prefixDigest,[...params,...old.cursor],'checkpoint-validation')).rows[0];
              valid=digest.prefix_n===old.rows.length&&digest.prefix_digest===old.digest;
              if(!valid)stats.fallbacks++;
              else stats.hits++;
            }else{
              digest=(await query(client,fullDigest,params,'checkpoint-validation')).rows[0];
              stats.cold++;
            }
            const statement=sql.replace('SELECT captured_at,','SELECT captured_at, captured_at::text AS audit_cursor_at, id::text AS audit_cursor_id,')
              .replace('ORDER BY captured_at, id',valid?'AND NOT ('+cursor+') ORDER BY captured_at, id':'ORDER BY captured_at, id');
            const result=await query(client,statement,valid?[...params,...old.cursor]:params,'evidence');
            const last=result.rows.at(-1);
            const fresh=result.rows.map(({audit_cursor_at,audit_cursor_id,...row})=>row);
            const rows=valid?[...old.rows,...fresh]:fresh;
            assert.equal(rows.length,digest.n,'Validated prefix plus suffix must cover the snapshot');
            stats.evidenceRows+=fresh.length;
            if(rows.length)stagedCheckpoint={key,value:{rows,digest:digest.digest,cursor:last?[last.audit_cursor_at,last.audit_cursor_id]:old.cursor}};
            return {...result,rows,rowCount:rows.length};
          }
          const result=await query(client,sql,params);
          if(cached&&sql==='COMMIT'&&stagedCheckpoint){
            checkpoints.set(stagedCheckpoint.key,stagedCheckpoint.value);
            stagedCheckpoint=null;
          }
          if(!cached&&/SELECT captured_at, ingest\.sha256_to_hex\(idempotency_key\)/.test(sql)&&sql.includes('FROM ingest.stop_evidence'))stats.evidenceRows+=result.rowCount;
          return result;
        },
        release(){assert.equal(pending.length,0);client.release();},
      };
    },
  };
  return {
    name,
    async run(date){
      stats={groups:{},evidenceRows:0,hits:0,cold:0,fallbacks:0};
      const before=meter.snapshot(), cpu=process.cpuUsage(), start=performance.now();
      const report=await canonicalizeJourneys({pool:proxy,serviceDate:date,limit:100,rebuild:true});
      const {durationMs,...semanticReport}=report;
      assert.deepEqual(report.errors,{},name+': canonicalizer errors');
      const usage=process.cpuUsage(cpu);
      return {...stats,...difference(meter.snapshot(),before),wallMs:performance.now()-start,
        cpuMs:(usage.user+usage.system)/1000,rss:process.memoryUsage().rss,
        cachedRows:[...checkpoints.values()].reduce((n,c)=>n+c.rows.length,0),semanticReport};
    },
    async close(){try{await pool.end();}finally{await meter.close();}},
  };
}

async function canonicalSnapshot(admin,date) {
  const {rows}=await admin.query(`SELECT 'journey' AS family,id::text AS key,
    to_jsonb(j)-'revision'-'updated_at' AS value FROM core.journey j WHERE service_date=$1
    UNION ALL SELECT 'stop',journey_id::text||':'||stop_sequence,
    to_jsonb(s)-'revision'-'updated_at' FROM core.journey_stop s WHERE service_date=$1
    ORDER BY family,key`,[date]);
  return rows;
}

// Insert a genuinely out-of-order row in the disposable DB. It does not go
// through the ingest dedup state: this deliberately models delayed persistence
// and is not a claim that the current key discovery handles a late-only write.
async function insertLateEvidence(admin,date,tag,offset) {
  const {rows}=await admin.query(`SELECT attname FROM pg_attribute
    WHERE attrelid='ingest.stop_evidence'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'id'
    ORDER BY attnum`);
  const names=rows.map(r=>r.attname);
  const select=names.map(n=>{
    if(n==='captured_at')return "captured_at + make_interval(secs=>$3::integer)";
    if(n==='idempotency_key'||n==='evidence_checksum')return "sha256(convert_to(encode("+n+",'hex')||$2,'UTF8'))";
    if(n==='renfe_arrival_delay')return 'coalesce(renfe_arrival_delay,0)+600';
    return n;
  });
  const result=await admin.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+select.join(',')+
    " FROM ingest.stop_evidence WHERE service_date=$1 AND evidence_classification='reported_prediction' ORDER BY captured_at,id LIMIT 1",
    [date,tag,offset]);
  assert.equal(result.rowCount,1);
}

export async function auditCanonicalization({admin,workerUrl,directory,date}) {
  assert.equal((await admin.query('SELECT current_database() AS name')).rows[0].name,'atodotren_transfer');
  const testDate=shiftDate(date,1);
  const seed=new Pool({connectionString:workerUrl,ssl:false,max:2});
  const workload=prepareFeeds({date:testDate,scenario:'running',trains:12,count:24});
  const variants=[];
  const samples=[];
  const runRound=async(label)=>{
    const before=await canonicalSnapshot(admin,testDate);
    const results={};
    const baseline=await variants[0].run(testDate);
    const expected=await canonicalSnapshot(admin,testDate);
    assert.ok(expected.length>0);
    results.baseline=baseline;
    const previous=new Map(before.filter(r=>r.family==='stop').map(r=>[r.key,JSON.stringify(r.value)]));
    const changedStops=expected.filter(r=>r.family==='stop'&&previous.get(r.key)!==JSON.stringify(r.value)).length;
    for(const variant of variants.slice(1)){
      const sample=await variant.run(testDate);
      assert.deepEqual(sample.semanticReport,baseline.semanticReport,variant.name+': report differs');
      assert.deepEqual(await canonicalSnapshot(admin,testDate),expected,variant.name+': canonical rows differ');
      results[variant.name]=sample;
    }
    const row={label,changedStops,stopRows:expected.filter(r=>r.family==='stop').length,results};
    samples.push(row);
    console.log('CANONICAL_EXPERIMENT '+JSON.stringify(row));
  };
  try{
    // One warm-up batch creates the same 12 journeys and immutable presence
    // before comparing alternate replay implementations against existing rows.
    const ingestBatch=async(start,count)=>runAuditIngest({pool:seed,directory,label:'canonical-'+start,
      workload:{...workload,start:workload.start+start*cycleMs,feeds:workload.feeds.slice(start,start+count),count}});
    await ingestBatch(0,4);
    const initial=await canonicalizeJourneys({pool:seed,serviceDate:testDate,limit:100});
    assert.deepEqual(initial.errors,{});
    assert.equal(initial.journeysCreated,12);
    for(const name of ['baseline','checkpoint','batch','checkpoint-batch'])variants.push(await makeVariant(workerUrl,name));
    await runRound('warm-up');
    for(let start=4;start<24;start+=4){
      await ingestBatch(start,4);
      await runRound('cycle-'+(start+4));
      if(start===12){
        await insertLateEvidence(admin,testDate,'older-capture',-1);
        await runRound('late-capture');
        assert.ok(samples.at(-1).results.checkpoint.fallbacks>0,'Older captured row must invalidate checkpoint');
        await insertLateEvidence(admin,testDate,'equal-capture',0);
        await runRound('equal-capture');
        assert.ok(samples.at(-1).results.checkpoint.fallbacks>0,'Equal historical capture must invalidate checkpoint');
      }
    }
    const totals=Object.fromEntries(variants.map(({name})=>[name,Object.fromEntries(
      ['receivedBytes','sentBytes','dataRows','wallMs','cpuMs','evidenceRows','hits','fallbacks'].map(k=>[k,samples.reduce((n,r)=>n+r.results[name][k],0)]))]));
    const report={version:1,testDate,cycles:24,trains:12,semanticEquality:true,scope:'forced replay; variants run sequentially after baseline on identical current evidence; no live concurrency; checkpoint caches raw rows and replays all of them',samples,totals};
    console.log('CANONICAL_EXPERIMENT_TOTAL '+JSON.stringify({totals,rounds:samples.length,semanticEquality:true}));
    return report;
  }finally{await Promise.all(variants.map(v=>v.close()));await seed.end();}
}
