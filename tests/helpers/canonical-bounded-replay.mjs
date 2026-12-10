import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { emptyStop, applyStopEvidence, applyCancellation, selectJourneyProvenance } from '@atodotren/canonical-journeys';
import { createPostgresMeter, difference } from './postgres-meter.mjs';

// Test-only reduction experiment. Keep the reducer's *pre-cancellation* state,
// cumulative counters, provenance winner and exact cursor, never raw history.
// PostgreSQL validates the complete prefix in the same repeatable-read snapshot.
const pageSize=128, maxBytes=1024*1024, maxStops=256;
const scope='feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4';
const beforeCursor='(captured_at,id)<=($5::timestamptz,$6::bigint)';
const digest=filter=>`encode(sha256(convert_to(coalesce(string_agg(to_jsonb(e)::text,E'\\n' ORDER BY captured_at,id) ${filter},''),'UTF8')),'hex')`;
const validate=`SELECT count(*)::int AS n,${digest('')} AS digest,
  count(*) FILTER(WHERE ${beforeCursor})::int AS prefix_n,
  ${digest('FILTER(WHERE '+beforeCursor+')')} AS prefix_digest
  FROM ingest.stop_evidence e WHERE ${scope}`;
const evidenceSql=`SELECT captured_at,captured_at::text AS cursor_at,id::text AS cursor_id,
  ingest.sha256_to_hex(idempotency_key) AS idempotency_key,stop_sequence,renfe_arrival_time,
  renfe_arrival_delay,trip_relationship,stop_relationship,source_timestamp,
  matching_method,matching_version,evidence_classification,start_date_source
  FROM ingest.stop_evidence WHERE ${scope}`;
const pageSql=evidenceSql+` AND ($5::timestamptz IS NULL OR NOT (${beforeCursor})) ORDER BY captured_at,id LIMIT ${pageSize}`;
const allSql=evidenceSql+' ORDER BY captured_at,id';
const toEvidence=r=>({classification:r.evidence_classification,stopSequence:r.stop_sequence,
  capturedAt:r.captured_at,sourceTimestamp:r.source_timestamp===null?null:Number(r.source_timestamp),
  idempotencyKey:r.idempotency_key,arrivalTime:r.renfe_arrival_time===null?null:Number(r.renfe_arrival_time),
  arrivalDelay:r.renfe_arrival_delay,stopRelationship:r.stop_relationship});
const toProvenance=r=>({capturedAt:r.captured_at,idempotencyKey:r.idempotency_key,
  startDateSource:r.start_date_source,matchingMethod:r.matching_method,matchingVersion:r.matching_version});
function compareProvenance(a,b){
  return Number(b.matchingMethod.includes('exact'))-Number(a.matchingMethod.includes('exact'))||
    b.capturedAt.getTime()-a.capturedAt.getTime()||b.idempotencyKey.localeCompare(a.idempotencyKey);
}
function initial(stops){
  return {states:new Map(stops.map(s=>[s.stop_sequence,emptyStop(s.stop_sequence,s.scheduled_arrival_at)])),
    count:0,counters:{stale:0,duplicate:0},unresolved:0,canceled:false,provided:false,
    winner:null,first:null,last:null,cursor:[null,null],digest:null};
}
function clone(s){return {...s,states:new Map([...s.states].map(([k,v])=>[k,{...v}])),counters:{...s.counters}};}
function reduce(s,row){
  const p=toProvenance(row);
  if(!s.winner||compareProvenance(p,s.winner)<0)s.winner=p;
  s.provided||=p.startDateSource==='provided';
  s.first??=row.captured_at;
  s.last={capturedAt:row.captured_at,relationship:row.trip_relationship};
  s.cursor=[row.cursor_at,row.cursor_id];
  s.count++;
  const e=toEvidence(row);
  if(e.classification==='trip_cancellation')s.canceled=true;
  else if(e.stopSequence!==null){
    const state=s.states.get(e.stopSequence);
    if(state)applyStopEvidence(state,e,s.counters);
    else s.unresolved++;
  }
}
function result(s){
  const states=[...s.states.values()].map(v=>({...v}));
  const lifecycle=s.canceled?applyCancellation(states):'open';
  const p=selectJourneyProvenance([s.winner]);
  return {states,lifecycle,counters:s.counters,unresolved:s.unresolved,first:s.first,last:s.last,
    provenance:{...p,startDateSource:s.provided?'provided':'inferred'}};
}
function reference(stops,rows){
  const s=initial(stops);
  for(const row of rows)reduce(s,row);
  const expected=result(s);
  // Independently use the original batch provenance function on every row,
  // rather than trusting the streaming winner-selection comparator.
  expected.provenance=selectJourneyProvenance(rows.map(toProvenance));
  return expected;
}
function encodedBytes(key,s){
  return Buffer.byteLength(JSON.stringify([key,{...s,states:[...s.states]}]));
}

export async function createBoundedReplayStudy(admin,workerUrl,date,{full=false,limit=16}={}){
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:1,statement_timeout:60000});
  const cache=new Map();
  let bytes=0,entryLimit=limit;
  const samples=[];
  const evict=()=>{const key=cache.keys().next().value;bytes-=cache.get(key).bytes;cache.delete(key);};
  const clear=()=>{cache.clear();bytes=0;};
  function put(key,state,topology){
    if(cache.has(key)){bytes-=cache.get(key).bytes;cache.delete(key);}
    const size=encodedBytes(key,state)+Buffer.byteLength(topology);
    if(size>maxBytes||state.states.size>maxStops)return;
    while(cache.size>=entryLimit||bytes+size>maxBytes)evict();
    cache.set(key,{state,topology,bytes:size});bytes+=size;
    assert.ok(cache.size<=entryLimit&&bytes<=maxBytes);
  }
  async function run(label){
    const client=await pool.connect();
    const before=meter.snapshot(),cpu=process.cpuUsage(),started=performance.now();
    const sample={label,hits:0,misses:0,fallbacks:0,rowsFetched:0,oracleRows:0,maxPageRows:0,peakCheckpointBytes:bytes,peakEntries:cache.size};
    const memoryPeak={heapUsed:0,rss:0};
    const observe=()=>{const m=process.memoryUsage();for(const k of Object.keys(memoryPeak))memoryPeak[k]=Math.max(memoryPeak[k],m[k]);};
    observe();
    try{
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const journeys=(await client.query('SELECT id,feed_version_id,source_trip_id,service_date::text,start_time FROM core.journey WHERE service_date=$1 ORDER BY id',[date])).rows;
      for(const j of journeys){
        const args=[j.feed_version_id,j.source_trip_id,j.service_date,j.start_time];
        const key=JSON.stringify(args);
        const stops=(await client.query('SELECT stop_sequence,scheduled_arrival_at FROM core.journey_stop WHERE service_date=$1 AND journey_id=$2 ORDER BY stop_sequence',[date,j.id])).rows;
        if(full){
          const raw=(await client.query(allSql,args)).rows;
          sample.rowsFetched+=raw.length;
          sample.oracleRows+=raw.length;
          sample.maxPageRows=Math.max(sample.maxPageRows,raw.length);
          observe();
          if(raw.length)reference(stops,raw);
          observe();
          continue;
        }
        const topology=JSON.stringify(stops);
        const old=cache.get(key);
        const check=(await client.query(validate,[...args,...(old?.state.cursor??[null,null])])).rows[0];
        if(!check.n)continue;
        const valid=old&&old.topology===topology&&check.prefix_n===old.state.count&&check.prefix_digest===old.state.digest;
        if(valid)sample.hits++;
        else if(old)sample.fallbacks++;
        else sample.misses++;
        const state=valid?clone(old.state):initial(stops);
        while(state.count<check.n){
          const rows=(await client.query(pageSql,[...args,...state.cursor])).rows;
          assert.ok(rows.length>0&&rows.length<=pageSize);
          sample.rowsFetched+=rows.length;
          sample.maxPageRows=Math.max(sample.maxPageRows,rows.length);
          for(const row of rows)reduce(state,row);
          observe();
        }
        assert.equal(state.count,check.n);
        state.digest=check.digest;
        put(key,state,topology);
        sample.peakCheckpointBytes=Math.max(sample.peakCheckpointBytes,bytes);
        sample.peakEntries=Math.max(sample.peakEntries,cache.size);
        // Oracle runs outside the metered connection; fixture has no writers
        // during a round. Check every reduced field, counter and provenance.
        if(admin){
          const raw=(await admin.query(allSql,args)).rows;
          sample.oracleRows+=raw.length;
          assert.deepEqual(result(state),reference(stops,raw),label+': bounded replay mismatch '+key);
        }else{
          sample.oracleRows+=check.n;
          result(state);
        }
        observe();
      }
      await client.query('COMMIT');
      const usage=process.cpuUsage(cpu);
      Object.assign(sample,difference(meter.snapshot(),before),{cpuMs:(usage.user+usage.system)/1000,
        wallMs:performance.now()-started,cacheBytes:bytes,entries:cache.size,rss:process.memoryUsage().rss,memoryPeak});
      samples.push(sample);
      console.log('CANONICAL_BOUNDED_SAMPLE '+JSON.stringify(sample));
      return sample;
    }catch(error){await client.query('ROLLBACK');throw error;}
    finally{client.release();}
  }
  return {run,clear,setLimit(limit){entryLimit=limit;while(cache.size>limit)evict();},samples,
    async close(){try{await pool.end();}finally{await meter.close();}}};
}

// Grow raw evidence without growing timetable cardinality. A thousand
// predictions per journey deliberately exceeds the earlier short fixture.
export async function growReplayHistory(admin,date,trains=12,perTrain=1000){
  const names=(await admin.query(`SELECT attname FROM pg_attribute WHERE attrelid='ingest.stop_evidence'::regclass
    AND attnum>0 AND NOT attisdropped AND attname<>'id' ORDER BY attnum`)).rows.map(r=>r.attname);
  const fields=names.map(n=>{
    if(n==='captured_at')return 'seed.captured_at+make_interval(secs=>3600+g.n)';
    if(n==='source_timestamp')return 'seed.source_timestamp+3600+g.n';
    if(['idempotency_key','evidence_checksum'].includes(n))return "sha256(convert_to(encode(seed."+n+",'hex')||'bounded-stress-'||g.n,'UTF8'))";
    if(n==='renfe_arrival_delay')return 'coalesce(seed.renfe_arrival_delay,0)+g.n%31';
    return 'seed.'+n;
  });
  const result=await admin.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+fields.join(',')+
    " FROM (SELECT DISTINCT ON (source_trip_id) * FROM ingest.stop_evidence WHERE service_date=$1 AND evidence_classification='reported_prediction' ORDER BY source_trip_id,captured_at DESC,id DESC) seed CROSS JOIN generate_series(1,$2::integer) g(n)",[date,perTrain]);
  assert.equal(result.rowCount,trains*perTrain);
  return result.rowCount;
}
