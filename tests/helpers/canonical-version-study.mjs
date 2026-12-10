import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { probeConcurrentVersions } from './canonical-version-concurrency.mjs';
import { growReplayHistory } from './canonical-bounded-replay.mjs';
import { checksum, persistBatch } from '@atodotren/gtfs-realtime';
import { createPostgresMeter, difference } from './postgres-meter.mjs';
import { prepareFeeds, runAuditIngest, shiftDate } from './resource-audit-workload.mjs';

// Disposable benchmark only. No application schema or ingestion path changes.
// One row per resolved journey, updated transactionally by the actual insert
// statement. Strictly earlier/equal cursor insertions invalidate the prefix.
// Backfill, deletes and truncations invalidate via a global mutation epoch;
// partition DDL is detected by catalog identity, not a row scan.
const installSql=`
CREATE TABLE ingest.audit_evidence_version (
  feed_version_id bigint NOT NULL, source_trip_id text NOT NULL,
  service_date date NOT NULL,start_time text,
  last_capture timestamptz NOT NULL,last_id bigint NOT NULL,
  version bigint NOT NULL, prefix_epoch bigint NOT NULL DEFAULT 0,
  UNIQUE NULLS NOT DISTINCT(feed_version_id,source_trip_id,service_date,start_time)
);
CREATE TABLE ingest.audit_evidence_epoch(singleton boolean PRIMARY KEY CHECK(singleton),epoch bigint NOT NULL);
INSERT INTO ingest.audit_evidence_epoch VALUES(true,0);
CREATE FUNCTION ingest.audit_version_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ingest AS $$
BEGIN
  INSERT INTO ingest.audit_evidence_version AS v
    (feed_version_id,source_trip_id,service_date,start_time,last_capture,last_id,version)
  SELECT feed_version_id,source_trip_id,service_date,start_time,
    captured_at,id,observations
  FROM (
    SELECT DISTINCT ON (feed_version_id,source_trip_id,service_date,start_time)
      feed_version_id,source_trip_id,service_date,start_time,captured_at,id,
      count(*) OVER (PARTITION BY feed_version_id,source_trip_id,service_date,start_time) AS observations
    FROM audit_new WHERE service_date IS NOT NULL
    ORDER BY feed_version_id,source_trip_id,service_date,start_time,captured_at DESC,id DESC
  ) AS latest
  ORDER BY feed_version_id,source_trip_id,service_date,start_time
  ON CONFLICT(feed_version_id,source_trip_id,service_date,start_time) DO UPDATE SET
    prefix_epoch=v.prefix_epoch+CASE WHEN EXISTS(
      SELECT 1 FROM audit_new n WHERE n.feed_version_id=v.feed_version_id
      AND n.source_trip_id=v.source_trip_id AND n.service_date=v.service_date
      AND n.start_time IS NOT DISTINCT FROM v.start_time
      AND (n.captured_at,n.id)<=(v.last_capture,v.last_id)
    ) THEN 1 ELSE 0 END,
    last_capture=CASE WHEN (excluded.last_capture,excluded.last_id)>(v.last_capture,v.last_id)
      THEN excluded.last_capture ELSE v.last_capture END,
    last_id=CASE WHEN (excluded.last_capture,excluded.last_id)>(v.last_capture,v.last_id)
      THEN excluded.last_id ELSE v.last_id END,
    version=v.version+excluded.version;
  RETURN NULL;
END $$;
CREATE FUNCTION ingest.audit_version_invalidate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ingest AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    UPDATE ingest.audit_evidence_epoch SET epoch=epoch+1;
  ELSIF EXISTS(SELECT 1 FROM audit_old) THEN
    UPDATE ingest.audit_evidence_epoch SET epoch=epoch+1;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER audit_version_insert AFTER INSERT ON ingest.stop_evidence
REFERENCING NEW TABLE AS audit_new FOR EACH STATEMENT EXECUTE FUNCTION ingest.audit_version_insert();
CREATE TRIGGER audit_version_update AFTER UPDATE ON ingest.stop_evidence
REFERENCING OLD TABLE AS audit_old FOR EACH STATEMENT EXECUTE FUNCTION ingest.audit_version_invalidate();
CREATE TRIGGER audit_version_delete AFTER DELETE ON ingest.stop_evidence
REFERENCING OLD TABLE AS audit_old FOR EACH STATEMENT EXECUTE FUNCTION ingest.audit_version_invalidate();
CREATE TRIGGER audit_version_truncate AFTER TRUNCATE ON ingest.stop_evidence
FOR EACH STATEMENT EXECUTE FUNCTION ingest.audit_version_invalidate();
GRANT SELECT ON ingest.audit_evidence_version,ingest.audit_evidence_epoch TO atodotren_ingest_writer;
REVOKE ALL ON FUNCTION ingest.audit_version_insert(),ingest.audit_version_invalidate() FROM PUBLIC;
`;
const uninstallSql=`
DROP TRIGGER audit_version_insert ON ingest.stop_evidence;
DROP TRIGGER audit_version_update ON ingest.stop_evidence;
DROP TRIGGER audit_version_delete ON ingest.stop_evidence;
DROP TRIGGER audit_version_truncate ON ingest.stop_evidence;
DROP FUNCTION ingest.audit_version_insert(),ingest.audit_version_invalidate();
DROP TABLE ingest.audit_evidence_version,ingest.audit_evidence_epoch;
`;
const identitySql=`SELECT string_agg(relid::oid::text||':'||pg_relation_filenode(relid)::text,',' ORDER BY relid::oid) AS identity
  FROM pg_partition_tree('ingest.stop_evidence') WHERE isleaf`;
const versionSql=`SELECT version::text,prefix_epoch::text,last_capture::text,last_id::text
  FROM ingest.audit_evidence_version WHERE feed_version_id=$1 AND source_trip_id=$2
  AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4`;
const hashSql=`SELECT count(*)::text AS n,encode(sha256(convert_to(coalesce(string_agg(to_jsonb(e)::text,E'\\n'
  ORDER BY captured_at,id),''),'UTF8')),'hex') AS digest
  FROM ingest.stop_evidence e WHERE feed_version_id=$1 AND source_trip_id=$2
  AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4`;
async function stats(admin){
  return (await admin.query(`SELECT coalesce(sum(calls),0)::float8 AS calls,
    coalesce(sum(total_exec_time),0)::float8 AS exec_ms,
    coalesce(sum(wal_bytes),0)::float8 AS wal_bytes,
    coalesce(sum(shared_blks_hit+shared_blks_read),0)::float8 AS blocks
    FROM pg_stat_statements WHERE userid=(SELECT oid FROM pg_roles WHERE rolname='atodotren_worker')
      AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rows[0];
}
// Historical one-row SQL retained only as the diagnostic reference.
// The grouped path now executes the exact production writer, unmodified.
const legacyEvidenceInsert = `
    INSERT INTO ingest.stop_evidence (
      captured_at, idempotency_key, evidence_key, evidence_checksum, feed_kind,
      feed_version_id, source_trip_id, service_date, start_time, start_date_source,
      stop_id, stop_sequence, station_id, renfe_arrival_time, renfe_arrival_delay,
      trip_relationship, stop_relationship, source_timestamp,
      matching_method, matching_version, evidence_classification
    ) VALUES (
      $1, ingest.sha256_from_hex($2), ingest.evidence_key_from_text($3), ingest.sha256_from_hex($4), $5, $6, $7, $8, $9, $10,
      $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21
    ) ON CONFLICT (captured_at, idempotency_key) DO NOTHING
  `;
function singleEvidencePool(pool){
  return {
    query:(...args)=>pool.query(...args),
    async connect(){
      const client=await pool.connect();
      return {
        async query(sql,params){
          if(typeof sql==='string'&&sql.includes('INSERT INTO ingest.stop_evidence (')){
            assert.ok(params.length%21===0);
            let rowCount=0;
            for(let i=0;i<params.length;i+=21){
              const r=await client.query(legacyEvidenceInsert,params.slice(i,i+21));
              rowCount+=r.rowCount;
            }
            return {rowCount,rows:[]};
          }
          return client.query(sql,params);
        },
        release(){client.release();},
      };
    },
  };
}

async function ingestMeasure(admin,workerUrl,directory,date,label,grouped=false){
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:2,statement_timeout:60000});
  try{
    // Match partition creation and connection setup outside measurement.
    await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
    const workload=prepareFeeds({date,scenario:'running',trains:120,count:12});
    await admin.query('SELECT pg_stat_statements_reset()');
    const before=meter.snapshot(),start=performance.now(),cpu=process.cpuUsage();
    const wal=(await admin.query('SELECT pg_current_wal_insert_lsn()::text AS lsn')).rows[0].lsn;
    const report=await runAuditIngest({pool:grouped?pool:singleEvidencePool(pool),directory,label,workload});
    const walBytes=(await admin.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::pg_lsn)::float8 AS bytes',[wal])).rows[0].bytes;
    const usage=process.cpuUsage(cpu);
    const result={...difference(meter.snapshot(),before),wallMs:performance.now()-start,
      cpuMs:(usage.user+usage.system)/1000,walBytes,sql:await stats(admin),evidenceInserted:report.evidenceInserted,
      evidenceRepeated:report.evidenceRepeated};
    console.log('CANONICAL_VERSION_INGEST '+JSON.stringify({label,...result}));
    return result;
  }finally{try{await pool.end();}finally{await meter.close();}}
}
async function readMeasure(admin,workerUrl,date){
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:1,statement_timeout:60000});
  try{
    const keys=(await admin.query(`SELECT feed_version_id,source_trip_id,service_date::text,start_time
      FROM ingest.audit_evidence_version WHERE service_date=$1 ORDER BY feed_version_id,source_trip_id,start_time`,[date])).rows;
    assert.equal(keys.length,120);
    const read=async kind=>{
      const c=await pool.connect();
      try{
        await admin.query('SELECT pg_stat_statements_reset()');
        const before=meter.snapshot(),start=performance.now();
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        if(kind==='version'){
          await c.query(identitySql);
          await c.query('SELECT epoch FROM ingest.audit_evidence_epoch');
        }
        let count=0;
        for(const key of keys){
          const args=[key.feed_version_id,key.source_trip_id,key.service_date,key.start_time];
          const r=await c.query(kind==='hash'?hashSql:versionSql,args);
          count+=Number(kind==='hash'?r.rows[0].n:r.rows[0].version);
        }
        await c.query('COMMIT');
        return {...difference(meter.snapshot(),before),wallMs:performance.now()-start,sql:await stats(admin),count};
      }catch(error){await c.query('ROLLBACK');throw error;}
      finally{c.release();}
    };
    const hash=await read('hash'),version=await read('version');
    assert.equal(version.count,hash.count);
    return {hash,version};
  }finally{try{await pool.end();}finally{await meter.close();}}
}
// An append-only prefix can be validated by cardinality rather than a hash
// if all destructive mutations invalidate an epoch in the same transaction.
// No additional writes on the normal ingestion path. A partition identity
// check is still necessary before trusting a retained checkpoint.
async function measureIndexedPrefix(admin,workerUrl,date) {
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:1,statement_timeout:60000});
  const scope='feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4';
  const prefix=scope+' AND (captured_at,id)<=($5::timestamptz,$6::bigint)';
  const countSql='SELECT count(*)::text AS n FROM ingest.stop_evidence WHERE '+prefix;
  const fullHashSql=hashSql.replace(' AND start_time IS NOT DISTINCT FROM $4',' AND start_time IS NOT DISTINCT FROM $4 AND (captured_at,id)<=($5::timestamptz,$6::bigint)');
  try {
    const keys=(await admin.query("SELECT feed_version_id,source_trip_id,service_date::text,start_time,last_capture::text,last_id::text,version::text FROM ingest.audit_evidence_version WHERE service_date=$1 ORDER BY source_trip_id",[date])).rows;
    assert.equal(keys.length,120);
    const run=async kind=>{
      const c=await pool.connect();
      try{
        await admin.query('SELECT pg_stat_statements_reset()');
        const before=meter.snapshot(),started=performance.now();
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await c.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS SHARE MODE');
        await c.query(identitySql);
        await c.query('SELECT epoch FROM ingest.audit_evidence_epoch');
        let n=0;
        for(const k of keys){
          const args=[k.feed_version_id,k.source_trip_id,k.service_date,k.start_time];
          const row=(await c.query(kind==='version'?versionSql:kind==='count'?countSql:fullHashSql,
            kind==='version'?args:[...args,k.last_capture,k.last_id])).rows[0];
          assert.equal(Number(kind==='version'?row.version:row.n),Number(k.version));
          n+=Number(k.version);
        }
        await c.query('COMMIT');
        return {...difference(meter.snapshot(),before),wallMs:performance.now()-started,sql:await stats(admin),n};
      }catch(e){await c.query('ROLLBACK');throw e;}
      finally{c.release();}
    };
    // Two alternating orders reduce warm-cache/order bias.
    const samples=[];
    for(const order of [['hash','count','version'],['version','count','hash']]){
      const sample={};
      for(const kind of order)sample[kind]=await run(kind);
      samples.push(sample);
    }
    const plan=(await admin.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+countSql,
      [keys[0].feed_version_id,keys[0].source_trip_id,keys[0].service_date,keys[0].start_time,keys[0].last_capture,keys[0].last_id])).rows[0]['QUERY PLAN'];
    const result={samples,observations:samples[0].count.n,plan,
      scope:'indexed prefix count; no normal-ingest version writes required if destructive mutation epoch and parent lock are enforced'};
    console.log('CANONICAL_PREFIX_STUDY '+JSON.stringify(result));
    return result;
  }finally{try{await pool.end();}finally{await meter.close();}}
}

async function probeVersion(admin,date){
  const names=(await admin.query(`SELECT attname FROM pg_attribute WHERE attrelid='ingest.stop_evidence'::regclass
    AND attnum>0 AND NOT attisdropped AND attname<>'id' ORDER BY attnum`)).rows.map(r=>r.attname);
  const key=(await admin.query(`SELECT feed_version_id,source_trip_id,service_date::text,start_time
    FROM ingest.audit_evidence_version WHERE service_date=$1 ORDER BY source_trip_id LIMIT 1`,[date])).rows[0];
  const args=[key.feed_version_id,key.source_trip_id,key.service_date,key.start_time];
  const get=async()=> (await admin.query(versionSql,args)).rows[0];
  const globalEpoch=async()=>Number((await admin.query('SELECT epoch FROM ingest.audit_evidence_epoch')).rows[0].epoch);
  const insert=async(offset,tag)=>{
    const fields=names.map(n=>n==='captured_at'?'captured_at+make_interval(secs=>$5::integer)':
      ['idempotency_key','evidence_checksum'].includes(n)?"sha256(convert_to(encode("+n+",'hex')||$6,'UTF8'))":n);
    await admin.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+fields.join(',')+
      ' FROM ingest.stop_evidence WHERE feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3 AND start_time IS NOT DISTINCT FROM $4 ORDER BY captured_at DESC,id DESC LIMIT 1',
      [...args,offset,tag]);
  };
  const old=await get();
  await admin.query('BEGIN');
  try{
    await insert(60,'version-append');
    const appended=await get();
    assert.equal(Number(appended.version),Number(old.version)+1);
    assert.equal(appended.prefix_epoch,old.prefix_epoch);
    await insert(-120,'version-late');
    const late=await get();
    assert.equal(Number(late.prefix_epoch),Number(old.prefix_epoch)+1);
    const epoch=await globalEpoch();
    await admin.query(`UPDATE ingest.stop_evidence SET renfe_arrival_delay=coalesce(renfe_arrival_delay,0)+1
      WHERE feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3 AND start_time IS NOT DISTINCT FROM $4
      AND evidence_classification='reported_prediction'`,args);
    assert.equal(await globalEpoch(),epoch+1);
    await admin.query(`DELETE FROM ingest.stop_evidence WHERE feed_version_id=$1 AND source_trip_id=$2
      AND service_date=$3 AND start_time IS NOT DISTINCT FROM $4`,args);
    assert.equal(await globalEpoch(),epoch+2);
  }finally{await admin.query('ROLLBACK');}
  assert.deepEqual(await get(),old,'Rollback must restore the version atomically');
  return {appendPreservesPrefix:true,lateInvalidates:true,mutationInvalidates:true,rollbackRestores:true};
}
async function probeGroupedPersistence(admin,workerUrl,date){
  const pool=new Pool({connectionString:workerUrl,ssl:false,max:1,statement_timeout:60000});
  const active=await pool.connect();
  try{
    const seed=(await admin.query(`SELECT feed_version_id,source_trip_id,stop_id,stop_sequence,station_id,
      matching_method,matching_version FROM ingest.stop_evidence WHERE service_date=$1
      AND evidence_classification='reported_prediction' ORDER BY captured_at,id LIMIT 1`,[date])).rows[0];
    assert.ok(seed);
    const capturedAt=date+'T10:30:00.000Z';
    const make=(i,delay=30,at=capturedAt)=>({
      kind:'stop_evidence',idempotencyKey:checksum(['grouped-probe',date,i,delay,at]),
      evidenceKey:'grouped-probe-'+date+'-'+i,evidenceChecksum:checksum([delay]),
      capturedAt:at,feedKind:'trip_updates',feedVersionId:seed.feed_version_id,
      sourceTripId:seed.source_trip_id,serviceDate:date,startDateSource:'provided',
      stopId:seed.stop_id,stopSequence:seed.stop_sequence,stationId:seed.station_id,
      arrivalDelay:delay,tripRelationship:'SCHEDULED',stopRelationship:'SCHEDULED',
      sourceTimestamp:Math.floor(Date.parse(at)/1000),matchingMethod:seed.matching_method,
      matchingVersion:seed.matching_version,classification:'reported_prediction',
    });
    const first=Array.from({length:256},(_,i)=>make(i));
    const operations=[...first,make(0),make(0,31),make(0,32,date+'T10:29:00.000Z')];
    const keys=first.map(o=>o.evidenceKey);
    const poll={idempotencyKey:checksum(['grouped-probe-poll',date]),feedKind:'trip_updates',
      startedAt:capturedAt,completedAt:capturedAt,capturedAt,resultClass:'success',
      responseBytes:0,entityTotal:operations.length,matchedMadridCount:operations.length,
      nonMadridCount:0,unmatchedCount:0,invalidCount:0,responseDurationMs:0,persistenceDurationMs:0};
    const batch={feedKind:'trip_updates',capturedAt,headerTimestamp:Math.floor(Date.parse(capturedAt)/1000),
      operations,filteredEntities:[],matchedMadridCount:operations.length,nonMadridCount:0,unmatchedCount:0,invalidCount:0};
    const snapshot=async()=>({
      evidence:(await active.query(`SELECT to_jsonb(e)-'id' AS value FROM ingest.stop_evidence e
        WHERE evidence_key IN (SELECT ingest.evidence_key_from_text(k) FROM unnest($1::text[]) k)
        ORDER BY captured_at,id`,[keys])).rows,
      state:(await active.query(`SELECT to_jsonb(s) AS value FROM ingest.evidence_state s
        WHERE evidence_key IN (SELECT ingest.evidence_key_from_text(k) FROM unnest($1::text[]) k)
        ORDER BY evidence_key`,[keys])).rows,
      polls:(await active.query(`SELECT evidence_changed_count,evidence_repeated_count
        FROM ingest.poll_run WHERE captured_at=$1 AND idempotency_key=$2`,[capturedAt,poll.idempotencyKey])).rows,
    });
    const outer={
      async connect(){return {
        async query(sql,params){
          if(sql==='BEGIN')return active.query('SAVEPOINT grouped_probe');
          if(sql==='COMMIT')return active.query('RELEASE SAVEPOINT grouped_probe');
          if(sql==='ROLLBACK'){
            await active.query('ROLLBACK TO SAVEPOINT grouped_probe');
            return active.query('RELEASE SAVEPOINT grouped_probe');
          }
          return active.query(sql,params);
        },
        release(){},
      };},
    };
    const run=async grouped=>{
      await active.query('BEGIN');
      try{
        const report=await persistBatch(grouped?outer:singleEvidencePool(outer),poll,batch);
        const data=await snapshot();
        assert.equal(report.evidenceInserted,257);
        assert.equal(report.evidenceRepeated,2);
        assert.equal(data.evidence.length,257);
        assert.equal(data.state.length,256);
        assert.equal(data.polls.length,1);
        return {report,data};
      }finally{await active.query('ROLLBACK');}
    };
    const original=await run(false),grouped=await run(true);
    assert.deepEqual(grouped,original,'Grouped persistence must preserve all fields and dedup order');
    const before=await snapshot();
    const bad={...make(255,99),stopSequence:2147483647};
    await assert.rejects(persistBatch({connect:async()=>({query:(...args)=>active.query(...args),release(){}})},
      poll,{...batch,operations:[...first,bad]}));
    assert.deepEqual(await snapshot(),before,'A failing raw batch must roll back earlier groups and evidence state');
    return {exactRows:grouped.data.evidence.length,exactStateRows:grouped.data.state.length,rollback:true};
  }finally{active.release();await pool.end();}
}

export async function auditEvidenceVersion({admin,workerUrl,directory,date}){
  assert.equal((await admin.query('SELECT current_database() AS name')).rows[0].name,'atodotren_transfer');
  const controlDate=shiftDate(date,3),versionDate=shiftDate(date,4),groupedDate=shiftDate(date,5),groupedVersionDate=shiftDate(date,6);
  await admin.query('ALTER TABLE ingest.stop_evidence DISABLE TRIGGER journey_evidence_version_insert');
  const control=await ingestMeasure(admin,workerUrl,directory,controlDate,'version-control');
  const persistenceProbe=await probeGroupedPersistence(admin,workerUrl,controlDate);
  const groupedControl=await ingestMeasure(admin,workerUrl,directory,groupedDate,'version-grouped-control',true);
  assert.equal(groupedControl.evidenceInserted,control.evidenceInserted);
  assert.equal(groupedControl.evidenceRepeated,control.evidenceRepeated);
  // Create the version-day partitions before installing the trigger, keeping
  // the measured workloads symmetric. DDL is not measured.
  await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[versionDate]);
  await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[groupedVersionDate]);
  await admin.query(installSql);
  try{
    const candidate=await ingestMeasure(admin,workerUrl,directory,versionDate,'version-candidate');
    assert.equal(candidate.evidenceInserted,control.evidenceInserted);
    assert.equal(candidate.evidenceRepeated,control.evidenceRepeated);
    const groupedCandidate=await ingestMeasure(admin,workerUrl,directory,groupedVersionDate,'version-grouped-candidate',true);
    assert.equal(groupedCandidate.evidenceInserted,groupedControl.evidenceInserted);
    assert.equal(groupedCandidate.evidenceRepeated,groupedControl.evidenceRepeated);
    const reads=await readMeasure(admin,workerUrl,groupedVersionDate);
    const probe=await probeVersion(admin,versionDate);
    const shortPrefix=await measureIndexedPrefix(admin,workerUrl,groupedVersionDate);
    await growReplayHistory(admin,groupedVersionDate,120,300);
    const longPrefix=await measureIndexedPrefix(admin,workerUrl,groupedVersionDate);
    const concurrency=await probeConcurrentVersions({admin,date:groupedVersionDate,versionSql,identitySql,shiftDate});
    const storage=(await admin.query(`SELECT count(*)::int AS rows,pg_total_relation_size('ingest.audit_evidence_version')::float8 AS bytes
      FROM ingest.audit_evidence_version`)).rows[0];
    const result={control,candidate,groupedControl,groupedCandidate,reads,probe,storage,persistenceProbe,concurrency,shortPrefix,longPrefix,
      scope:'diagnostic statement trigger on historical single-row and actual product grouped raw inserts; no production migration; measures extra WAL, SQL execution and wire bytes; explicit concurrent snapshot, late commit and partition identity probes; no product migration'};
    console.log('CANONICAL_VERSION_STUDY '+JSON.stringify(result));
    return result;
  }finally{
    await admin.query(uninstallSql);
    await admin.query('ALTER TABLE ingest.stop_evidence ENABLE TRIGGER journey_evidence_version_insert');
  }
}