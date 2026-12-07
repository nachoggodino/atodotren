import assert from 'node:assert/strict';

async function fingerprints(db) {
  return (await db.query(`
    SELECT service_date::text AS date, aggregate_algorithm_version AS version,
      analytics.canonical_source_checksum(service_date) AS source,
      analytics.daily_checksum(service_date,aggregate_algorithm_version) AS aggregate
    FROM operations.service_day_finalization WHERE status='verified'
    ORDER BY service_date,aggregate_algorithm_version
  `)).rows;
}

async function prune(db, asOf, algorithm) {
  const result = await db.query('SELECT operations.prune_pilot_ingest($1,$2) AS report',[asOf,algorithm]);
  assert.equal(result.rows[0].report.status,'completed');
  return result.rows[0].report;
}

// Insert a deliberately out-of-watermark observation without invoking the
// normal deduplicator. The transaction is rolled back after each edge case.
async function appendObservation(db, serviceDate, kind) {
  const result = await db.query(`
    INSERT INTO ingest.stop_evidence (
      captured_at,idempotency_key,evidence_key,evidence_checksum,feed_kind,
      feed_version_id,source_trip_id,service_date,start_time,start_date_source,
      stop_id,stop_sequence,station_id,renfe_arrival_time,renfe_arrival_delay,
      trip_relationship,stop_relationship,source_timestamp,
      matching_method,matching_version,evidence_classification
    )
    SELECT CASE WHEN $2::text='preclosure' THEN j.last_evidence_at+interval '1 millisecond'
                ELSE j.finalized_at+interval '1 second' END,
      sha256(convert_to($2,'UTF8')),e.evidence_key,e.evidence_checksum,e.feed_kind,
      e.feed_version_id,e.source_trip_id,
      CASE WHEN $2='unverified' THEN e.service_date+1 ELSE e.service_date END,
      e.start_time,e.start_date_source,e.stop_id,e.stop_sequence,e.station_id,
      e.renfe_arrival_time,e.renfe_arrival_delay,e.trip_relationship,e.stop_relationship,
      e.source_timestamp,e.matching_method,e.matching_version,e.evidence_classification
    FROM ingest.stop_evidence e
    JOIN core.journey j ON j.service_date=e.service_date AND j.feed_version_id=e.feed_version_id
      AND j.source_trip_id=e.source_trip_id AND j.start_time IS NOT DISTINCT FROM e.start_time
    WHERE e.service_date=$1 AND j.finalized_at>j.last_evidence_at+interval '1 millisecond'
    ORDER BY e.captured_at,e.id LIMIT 1
    RETURNING captured_at
  `,[serviceDate,kind]);
  assert.equal(result.rowCount,1,'Expected a closed journey for the retention edge fixture');
  return 'stop_evidence_'+new Date(result.rows[0].captured_at).toISOString().slice(0,10).replaceAll('-','');
}

export async function probePilotRetention(pool, serviceDate, nextMorning, algorithm) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const partition = 'stop_evidence_'+serviceDate.replaceAll('-','');
    const original = await fingerprints(db);
    const beforeGrace = new Date(nextMorning.getTime()+23*3600000);
    const afterGrace = new Date(nextMorning.getTime()+25*3600000);
    const early = await prune(db,beforeGrace,algorithm);
    assert.ok(!early.dropped.includes(partition),'Pilot must retain evidence within 24h of verification');

    const edgeCases = [];
    for (const kind of ['preclosure','unverified','late']) {
      await db.query('SAVEPOINT pilot_edge');
      try {
        const child = await appendObservation(db,serviceDate,kind);
        const asOf = kind==='preclosure' ? afterGrace : new Date(nextMorning.getTime()+49*3600000);
        const report = await prune(db,asOf,algorithm);
        if (kind==='unverified') {
          assert.ok(report.skipped.includes(child),'Unverified service dates must be retained');
        } else {
          assert.ok(report.dropped.includes(child),'A verified frozen snapshot does not retain unselected observations');
        }
        assert.deepEqual(await fingerprints(db),original);
        edgeCases.push({kind,partition:child,dropped:report.dropped.includes(child)});
      } finally {
        await db.query('ROLLBACK TO SAVEPOINT pilot_edge');
        await db.query('RELEASE SAVEPOINT pilot_edge');
      }
    }

    const expired = await prune(db,afterGrace,algorithm);
    assert.ok(expired.dropped.includes(partition),JSON.stringify(expired));
    assert.equal((await db.query('SELECT to_regclass($1) AS relation',['ingest.'+partition])).rows[0].relation,null);
    assert.deepEqual(await fingerprints(db),original,'Pilot must preserve canonical facts and historical aggregates');
    const result = {early,expired,edgeCases};
    console.log('STORAGE_PILOT '+JSON.stringify(result));
    return result;
  } finally { await db.query('ROLLBACK'); db.release(); }
}

// Real three-day fixture, after every immutable baseline stage has been
// measured. This database is disposable, and no later fixture uses its raw data.
export async function measurePilotRetention(pool, admin, asOf, algorithm) {
  const usage = async () => (await admin.query(`
    SELECT
      (SELECT COALESCE(sum(pg_total_relation_size(c.oid)),0)::text
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relkind='r' AND n.nspname='ingest') AS ingest_bytes,
      (SELECT count(*)::int FROM ingest.stop_evidence) AS evidence,
      (SELECT count(*)::int FROM ingest.filtered_payload) AS payloads,
      (SELECT count(*)::int FROM ingest.poll_run) AS polls,
      (SELECT count(*)::int FROM ingest.quarantined_entity) AS quarantined,
      (SELECT count(*)::int FROM ingest.evidence_state) AS states
  `)).rows[0];
  const before = await usage();
  assert.ok(before.evidence>0 && before.payloads>0 && before.polls>0 && before.states>0);
  const original = await fingerprints(pool);
  const summaries = async () => (await admin.query(`
    SELECT
      (SELECT COALESCE(sum(poll_count),0)::text FROM operations.daily_feed_coverage) AS polls,
      (SELECT COALESCE(sum(entity_count),0)::text FROM operations.daily_quarantine_summary) AS quarantined
  `)).rows[0];
  const originalSummaries = await summaries();
  const reports = [];
  for (let i=0;i<4;i+=1) reports.push(await prune(pool,asOf,algorithm));
  const after = await usage();
  assert.equal(after.evidence,0);
  assert.equal(after.payloads,0);
  assert.equal(after.polls,0);
  assert.equal(after.quarantined,0);
  assert.equal(after.states,0);
  assert.deepEqual(await fingerprints(pool),original);
  assert.deepEqual(await summaries(),originalSummaries);
  assert.ok(Number(after.ingest_bytes)<Number(before.ingest_bytes));
  const result={before,after,reclaimedBytes:Number(before.ingest_bytes)-Number(after.ingest_bytes),reports};
  console.log('STORAGE_PILOT_FULL '+JSON.stringify(result));
  return result;
}
