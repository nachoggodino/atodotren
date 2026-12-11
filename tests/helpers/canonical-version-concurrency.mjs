import assert from 'node:assert/strict';
import { URL } from 'node:url';
import { Pool } from 'pg';

// Reader and writers use distinct connections and real commits. No production
// schema changes: the ledger and this fixture exist only in the transfer audit.
export async function probeConcurrentVersions({admin,date,versionSql,identitySql}) {
  const url=new URL(process.env.TEST_ADMIN_DATABASE_URL??'');
  assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
  assert.equal(url.pathname,'/atodotren_transfer');
  const pool=new Pool({connectionString:url.toString(),ssl:false,max:3,statement_timeout:15000});
  const reader=await pool.connect(),writer=await pool.connect(),second=await pool.connect();
  const names=(await admin.query("SELECT attname FROM pg_attribute WHERE attrelid='ingest.stop_evidence'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'id' ORDER BY attnum")).rows.map(r=>r.attname);
  const scope='feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4';
  const key=(await admin.query("SELECT feed_version_id,source_trip_id,service_date::text,start_time FROM ingest.audit_evidence_version WHERE service_date=$1 ORDER BY source_trip_id LIMIT 1",[date])).rows[0];
  const args=[key.feed_version_id,key.source_trip_id,key.service_date,key.start_time];
  const version=async c=>(await c.query(versionSql,args)).rows[0];
  const epoch=async c=>(await c.query('SELECT epoch::text FROM ingest.audit_evidence_epoch')).rows[0].epoch;
  const rawCount=async c=>Number((await c.query('SELECT count(*)::text AS n FROM ingest.stop_evidence WHERE '+scope,args)).rows[0].n);
  const identity=async c=>(await c.query(identitySql)).rows[0].identity;
  const fields=names.map(n=>n==='captured_at'?'$5::timestamptz':
    ['idempotency_key','evidence_checksum'].includes(n)?"sha256(convert_to(encode("+n+",'hex')||$6,'UTF8'))":n);
  const append=async(c,at,tag)=>{
    const sql='INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+fields.join(',')+
      ' FROM ingest.stop_evidence WHERE '+scope+' ORDER BY captured_at DESC,id DESC LIMIT 1';
    assert.equal((await c.query(sql,[...args,at,tag])).rowCount,1);
  };
  const maxCursor=async c=>(await c.query('SELECT captured_at::text AS at,id::text FROM ingest.stop_evidence WHERE '+scope+' ORDER BY captured_at DESC,id DESC LIMIT 1',args)).rows[0];
  try {
    const initial=await version(admin),initialRows=await rawCount(admin);
    const initialCursor=await maxCursor(admin);
    assert.equal(initial.last_capture,initialCursor.at);
    assert.equal(initial.last_id,initialCursor.id);
    // A repeatable-read reader cannot see the ledger without its associated
    // evidence, or see a committed suffix halfway through the old snapshot.
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.deepEqual(await version(reader),initial);
    await writer.query('BEGIN');
    await append(writer,initialCursor.at,'concurrent-equal-append');
    assert.deepEqual(await version(reader),initial);
    assert.equal(await rawCount(reader),initialRows);
    await writer.query('COMMIT');
    assert.deepEqual(await version(reader),initial);
    assert.equal(await rawCount(reader),initialRows);
    await reader.query('COMMIT');
    const appended=await version(admin);
    assert.equal(Number(appended.version),Number(initial.version)+1);
    assert.equal(appended.prefix_epoch,initial.prefix_epoch);
    assert.equal(await rawCount(admin),initialRows+1);
    // Two writers commit in a different order than their capture timestamps.
    // The later commit of an older capture must invalidate the prior prefix.
    await writer.query('BEGIN');
    const later=(await admin.query("SELECT ($1::timestamptz+interval '60 seconds')::text AS at",[initialCursor.at])).rows[0].at;
    await append(writer,later,'concurrent-newer');
    await second.query('BEGIN');
    const blocked=append(second,initialCursor.at,'concurrent-older').then(()=>null,e=>e);
    await writer.query('COMMIT');
    const err=await blocked;if(err)throw err;
    await second.query('COMMIT');
    const late=await version(admin);
    assert.equal(Number(late.version),Number(appended.version)+2);
    assert.equal(Number(late.prefix_epoch),Number(appended.prefix_epoch)+1);
    assert.equal(late.last_id,(await maxCursor(admin)).id);
    assert.equal(late.last_capture,(await maxCursor(admin)).at);
    // Capture a new snapshot, then mutate existing evidence through the parent.
    // A rollback restores the epoch, and a real commit advances it atomically.
    const beforeEpoch=await epoch(admin);
    await writer.query('BEGIN');
    await writer.query('UPDATE ingest.stop_evidence SET renfe_arrival_delay=renfe_arrival_delay+1 WHERE '+scope+" AND evidence_classification='reported_prediction'",args);
    assert.equal(await epoch(writer),String(Number(beforeEpoch)+1));
    assert.equal(await epoch(admin),beforeEpoch);
    await writer.query('ROLLBACK');
    assert.equal(await epoch(admin),beforeEpoch);
    await writer.query('BEGIN');
    await writer.query('UPDATE ingest.stop_evidence SET renfe_arrival_delay=renfe_arrival_delay+1 WHERE '+scope+" AND evidence_classification='reported_prediction'",args);
    await writer.query('COMMIT');
    assert.equal(await epoch(admin),String(Number(beforeEpoch)+1));
    // The existing retention function drops a child under parent ACCESS
    // EXCLUSIVE. Reproduce that lock/drop shape on a disposable empty child.
    // Parent readers must take ACCESS SHARE *before* validating catalog identity.
    // These are capture-date partitions, independent of the GTFS service
    // date. The web fixture uses real UTC capture time even after midnight
    // in Madrid. Choose a future, empty child within the production guard;
    // prefer the day after the study fixture when it fits.
    const extraDate=(await admin.query(`
      SELECT day::text AS date
      FROM (SELECT CURRENT_DATE + n AS day FROM generate_series(1,7) n) days
      WHERE NOT EXISTS (
        SELECT 1 FROM ingest.stop_evidence
        WHERE captured_at >= day::timestamptz AND captured_at < (day + 1)::timestamptz
      )
      ORDER BY (day = $1::date + 1) DESC, day DESC
      LIMIT 1
    `,[date])).rows[0]?.date;
    assert.ok(extraDate,'The disposable retention probe requires an empty future capture partition');
    const child='stop_evidence_'+extraDate.replaceAll('-','');
    assert.match(child,/^stop_evidence_\d{8}$/);
    await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[extraDate]);
    assert.equal(Number((await admin.query('SELECT count(*) AS n FROM ingest.'+child)).rows[0].n),0);
    const oldIdentity=await identity(admin);
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await reader.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS SHARE MODE');
    assert.equal(await identity(reader),oldIdentity);
    await writer.query('BEGIN');
    await assert.rejects(writer.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS EXCLUSIVE MODE NOWAIT'),{code:'55P03'});
    await writer.query('ROLLBACK');
    await reader.query('COMMIT');
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS EXCLUSIVE MODE NOWAIT');
    await writer.query('LOCK TABLE ONLY ingest.'+child+' IN ACCESS EXCLUSIVE MODE NOWAIT');
    await writer.query('DROP TABLE ingest.'+child);
    await writer.query('COMMIT');
    assert.notEqual(await identity(admin),oldIdentity);
    const droppedIdentity=await identity(admin);
    await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[extraDate]);
    assert.notEqual(await identity(admin),droppedIdentity);
    return {snapshotAtomic:true,concurrentAppend:true,lateCommitInvalidates:true,exactCursor:true,
      rollbackEpoch:true,committedMutation:true,retentionLock:true,dropInvalidates:true,recreateInvalidates:true};
  }finally {
    for(const c of [reader,writer,second]){
      try{await c.query('ROLLBACK');}finally{c.release();}
    }
    await pool.end();
  }
}
