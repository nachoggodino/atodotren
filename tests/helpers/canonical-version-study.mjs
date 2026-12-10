import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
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
    max(captured_at),max(id),count(*)
  FROM audit_new WHERE service_date IS NOT NULL GROUP BY 1,2,3,4
  ORDER BY 1,2,3,4
  ON CONFLICT(feed_version_id,source_trip_id,service_date,start_time) DO UPDATE SET
    prefix_epoch=v.prefix_epoch+CASE WHEN EXISTS(
      SELECT 1 FROM audit_new n WHERE n.feed_version_id=v.feed_version_id
      AND n.source_trip_id=v.source_trip_id AND n.service_date=v.service_date
      AND n.start_time IS NOT DISTINCT FROM v.start_time
      AND (n.captured_at,n.id)<=(v.last_capture,v.last_id)
    ) THEN 1 ELSE 0 END,
    last_capture=greatest(v.last_capture,excluded.last_capture),
    last_id=greatest(v.last_id,excluded.last_id),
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
// Study a bounded grouping of the existing raw INSERTs after their original
// evidence_state decisions. Only the test adapter delays these writes, and
// always flushes them in the same transaction before the poll is committed.
// No change to normalization, evidence-state ordering or reported counts.
function groupedEvidencePool(pool){
  return {
    query:(...args)=>pool.query(...args),
    async connect(){
      const client=await pool.connect();
      let pending=[],template=null;
      const flush=async()=>{
        if(!pending.length)return;
        const sql=template;
        const start=sql.indexOf(') VALUES (');
        const end=sql.indexOf(') ON CONFLICT',start);
        assert.ok(start>=0&&end>start,'Unexpected raw INSERT contract');
        const prefix=sql.slice(0,start+9);
        const tuple=sql.slice(start+9,end+1);
        assert.ok(tuple.startsWith('(')&&tuple.endsWith(')'));
        const width=pending[0].length;
        assert.ok(pending.every(p=>p.length===width));
        const tuples=pending.map((p,i)=>tuple.replace(/\$(\d+)/g,(_,n)=>'
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:2,statement_timeout:60000});
  try{
    // Match partition creation and connection setup outside measurement.
    await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
    const workload=prepareFeeds({date,scenario:'running',trains:120,count:12});
    await admin.query('SELECT pg_stat_statements_reset()');
    const before=meter.snapshot(),start=performance.now(),cpu=process.cpuUsage();
    const wal=(await admin.query('SELECT pg_current_wal_insert_lsn()::text AS lsn')).rows[0].lsn;
    const report=await runAuditIngest({pool:grouped?groupedEvidencePool(pool):pool,directory,label,workload});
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
export async function auditEvidenceVersion({admin,workerUrl,directory,date}){
  assert.equal((await admin.query('SELECT current_database() AS name')).rows[0].name,'atodotren_transfer');
  const controlDate=shiftDate(date,3),versionDate=shiftDate(date,4),groupedDate=shiftDate(date,5),groupedVersionDate=shiftDate(date,6);
  const control=await ingestMeasure(admin,workerUrl,directory,controlDate,'version-control');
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
    const storage=(await admin.query(`SELECT count(*)::int AS rows,pg_total_relation_size('ingest.audit_evidence_version')::float8 AS bytes
      FROM ingest.audit_evidence_version`)).rows[0];
    const result={control,candidate,groupedControl,groupedCandidate,reads,probe,storage,
      scope:'diagnostic statement trigger on existing and bounded grouped raw inserts; no production migration; measures extra WAL, SQL execution and wire bytes; no claim of partition drop or concurrent-writer correctness'};
    console.log('CANONICAL_VERSION_STUDY '+JSON.stringify(result));
    return result;
  }finally{await admin.query(uninstallSql);}
}
+(Number(n)+i*width)));
        await client.query(prefix+tuples.join(',')+sql.slice(end+1),pending.flat());
        pending=[];template=null;
      };
      return {
        async query(sql,params){
          if(typeof sql==='string'&&sql.includes('INSERT INTO ingest.stop_evidence (')){
            assert.ok(template===null||template===sql);
            template=sql;
            pending.push(params);
            if(pending.length>=128)await flush();
            return {rowCount:1,rows:[]}; // persistEvidence does not use this row count
          }
          if(sql==='ROLLBACK'){pending=[];template=null;}
          else if(sql==='COMMIT'||(typeof sql==='string'&&sql.includes('INSERT INTO ingest.poll_run')))await flush();
          return client.query(sql,params);
        },
        release(){assert.equal(pending.length,0);client.release();},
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
    const report=await runAuditIngest({pool,directory,label,workload});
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
export async function auditEvidenceVersion({admin,workerUrl,directory,date}){
  assert.equal((await admin.query('SELECT current_database() AS name')).rows[0].name,'atodotren_transfer');
  const controlDate=shiftDate(date,3),versionDate=shiftDate(date,4);
  const control=await ingestMeasure(admin,workerUrl,directory,controlDate,'version-control');
  // Create the version-day partitions before installing the trigger, keeping
  // the measured workloads symmetric. DDL is not measured.
  await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[versionDate]);
  await admin.query(installSql);
  try{
    const candidate=await ingestMeasure(admin,workerUrl,directory,versionDate,'version-candidate');
    assert.equal(candidate.evidenceInserted,control.evidenceInserted);
    assert.equal(candidate.evidenceRepeated,control.evidenceRepeated);
    const reads=await readMeasure(admin,workerUrl,versionDate);
    const probe=await probeVersion(admin,versionDate);
    const storage=(await admin.query(`SELECT count(*)::int AS rows,pg_total_relation_size('ingest.audit_evidence_version')::float8 AS bytes
      FROM ingest.audit_evidence_version`)).rows[0];
    const result={control,candidate,reads,probe,storage,
      scope:'diagnostic statement trigger on current single-row ingest; no production migration; measures extra WAL, SQL execution and wire bytes; no claim of partition drop or concurrent-writer correctness'};
    console.log('CANONICAL_VERSION_STUDY '+JSON.stringify(result));
    return result;
  }finally{await admin.query(uninstallSql);}
}
