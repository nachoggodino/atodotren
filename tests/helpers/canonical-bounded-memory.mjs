import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import { Pool } from 'pg';
import { CanonicalCheckpointCache, canonicalizeJourneys } from '@atodotren/canonical-journeys';
import { createPostgresMeter, difference } from './postgres-meter.mjs';

const url=new URL(process.env.CANONICAL_MEMORY_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
assert.equal(url.pathname,'/atodotren_transfer');
const date=process.env.CANONICAL_MEMORY_DATE;
assert.match(date,/^\d{4}-\d{2}-\d{2}$/);
const mode=process.argv[2];
assert.ok(['full','bounded'].includes(mode));
assert.equal(typeof globalThis.gc,'function');
globalThis.gc();
const before=process.memoryUsage();
const meter=await createPostgresMeter(url.toString());
const pool=new Pool({connectionString:meter.url,ssl:false,max:1,statement_timeout:60000});
const checkpointCache=mode==='bounded'?new CanonicalCheckpointCache():undefined;
let active,sample;
function observe(){
  const m=process.memoryUsage();
  for(const k of ['heapUsed','rss'])sample.memoryPeak[k]=Math.max(sample.memoryPeak[k],m[k]);
}
async function query(sql,params){
  observe();
  const result=await active.query(sql,params);
  if(/SELECT captured_at, ingest\.sha256_to_hex\(idempotency_key\)/.test(sql)&&sql.includes('FROM ingest.stop_evidence')){
    sample.rowsFetched+=result.rowCount;
    sample.maxPageRows=Math.max(sample.maxPageRows,result.rowCount);
  }
  observe();
  return result;
}
const proxy={
  query,
  async connect(){
    return {
      async query(sql,params){
        if(sql.startsWith('BEGIN'))return query('SAVEPOINT memory_key');
        if(sql==='COMMIT')return query('RELEASE SAVEPOINT memory_key');
        if(sql==='ROLLBACK'){
          await query('ROLLBACK TO SAVEPOINT memory_key');
          return query('RELEASE SAVEPOINT memory_key');
        }
        return query(sql,params);
      },
      release(){},
    };
  },
};
async function fingerprint(){
  const {rows}=await active.query(`
    SELECT count(*)::int AS rows,encode(sha256(convert_to(string_agg(payload,E'\\n' ORDER BY payload),'UTF8')),'hex') AS digest
    FROM (
      SELECT 'journey|'||(to_jsonb(j)-'updated_at')::text AS payload FROM core.journey j WHERE service_date=$1
      UNION ALL
      SELECT 'stop|'||(to_jsonb(s)-'updated_at')::text FROM core.journey_stop s WHERE service_date=$1
    ) AS canonical
  `,[date]);
  return rows[0];
}
try{
  const rounds=[];
  for(const label of ['cold','warm']){
    active=await pool.connect();
    try{
      await active.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      sample={label,rowsFetched:0,maxPageRows:0,memoryPeak:{heapUsed:0,rss:0}};
      observe();
      const start=meter.snapshot(),cpu=process.cpuUsage(),started=performance.now();
      const report=await canonicalizeJourneys({pool:proxy,serviceDate:date,limit:500,rebuild:true,checkpointCache});
      observe();
      assert.deepEqual(report.errors,{});
      assert.equal(report.journeysUpdated,120);
      const usage=process.cpuUsage(cpu);
      const semanticReport={...report};delete semanticReport.durationMs;
      Object.assign(sample,difference(meter.snapshot(),start),{
        cpuMs:(usage.user+usage.system)/1000,wallMs:performance.now()-started,
        peakCheckpointBytes:checkpointCache?.snapshot().bytes??0,cache:checkpointCache?.snapshot(),
        semanticReport,
      });
      // The fingerprint is outside the measured canonicalizer path and is
      // computed in SQL to avoid retaining an oracle array on the Node heap.
      sample.fingerprint=await fingerprint();
      await active.query('ROLLBACK');
    }catch(error){await active.query('ROLLBACK');throw error;}
    finally{active.release();active=undefined;}
    globalThis.gc();
    rounds.push({...sample,afterGc:process.memoryUsage()});
  }
  console.log('CANONICAL_MEMORY_RESULT '+JSON.stringify({mode,before,rounds,
    processMaxRssBytes:process.resourceUsage().maxRSS*1024}));
}finally{try{await pool.end();}finally{await meter.close();}}
