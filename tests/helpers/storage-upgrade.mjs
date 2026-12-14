import { seedLegacyHistory } from './legacy-history-fixture.mjs';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { canonicalizeJourneys, closeJourneys } from '@atodotren/canonical-journeys';
import { DEFAULT_AGGREGATE_ALGORITHM_VERSION as algorithm } from '@atodotren/worker/analytics';
import { auditDatabaseUrl, prepareDatabase, migrateAuditDatabase, buildTransferFixture, importFixture,
  installFixtureClock, prepareFeeds, shiftDate } from './resource-audit-workload.mjs';

export async function auditStorageUpgrade(admin, directory) {
  const database = 'atodotren_audit_upgrade';
  const legacyMigrations = join(directory,'pre-storage-migrations');
  await mkdir(legacyMigrations);
  const names = (await readdir(resolve('migrations'))).filter(name=>/^\d{4}_.*\.sql$/.test(name) && name.slice(0,4)<='0024');
  assert.equal(names.length,24);
  for(const name of names) await copyFile(resolve('migrations',name),join(legacyMigrations,name));
  await admin.query('CREATE DATABASE '+database);
  const old = await prepareDatabase(database,legacyMigrations);
  const seed = new Pool({connectionString:auditDatabaseUrl('TEST_WORKER_DATABASE_URL',database),ssl:false,max:2,statement_timeout:120000});
  const oldMonth='2026-10-01', openDay='2026-11-01';
  const oldDay='2026-10-31', legacyAlgorithm='aggregate-legacy';
  try {
    await installFixtureClock(old);
    // Only the disposable historical fixture uses the old text representation.
    // These identity adapters allow the current worker to seed the pre-0033 schema.
    await old.query(await readFile(resolve('tests/helpers/legacy-evidence-storage.sql'), 'utf8'));
    const zip=await buildTransferFixture(directory,'-upgrade',{start:'20261031',end:'20261101'});
    await importFixture(seed,directory,'',zip);
    async function finalize(date) {
      const pool=new Pool({connectionString:auditDatabaseUrl('TEST_WORKER_DATABASE_URL',database),ssl:false,max:2,
        statement_timeout:120000,options:'-c atodotren.audit_today='+date});
      try {
        await seedLegacyHistory({pool,directory,label:'upgrade-'+date,workload:prepareFeeds({date,scenario:'running',trains:12,count:1})});
        const canonical=await canonicalizeJourneys({pool,serviceDate:date,limit:100});
        assert.deepEqual(canonical.errors,{});
        const nextMorning=new Date(shiftDate(date,1)+'T04:00:00Z');
        const closed=await closeJourneys({pool,serviceDate:date,now:nextMorning,limit:100});
        assert.deepEqual(closed.errors,{});
        await pool.query('SELECT operations.materialize_expected_service_day($1,$2,$3,7200)',[date,algorithm,nextMorning]);
        await pool.query('SELECT analytics.recompute_daily($1,$2)',[date,algorithm]);
        await pool.query('SELECT operations.summarize_operations_date($1)',[date]);
        const verified=(await pool.query('SELECT operations.finalize_service_day($1,$2,$3,7200) AS report',[date,algorithm,nextMorning])).rows[0].report;
        assert.equal(verified.status,'verified',JSON.stringify(verified));
      } finally {await pool.end();}
    }
    await finalize(oldDay);
    const sealed=(await old.query('SELECT operations.seal_month($1,$2,$3,48) AS report',[oldMonth,algorithm,new Date('2026-11-04T12:00:00Z')])).rows[0].report;
    assert.equal(sealed.status,'sealed',JSON.stringify(sealed));
    await finalize(openDay);

    // One deliberately unmatched legacy scope represents old monthly facts
    // without classification, not a bypass of the real verified seal above.
    const columns=(await old.query(`
      SELECT attname FROM pg_attribute WHERE attrelid='analytics.monthly_stop_schedule'::regclass
        AND attnum>0 AND NOT attisdropped ORDER BY attnum`)).rows.map(r=>r.attname);
    await old.query('INSERT INTO analytics.monthly_stop_schedule ('+columns.join(',')+') SELECT '+
      columns.map(c=>c==='aggregate_algorithm_version'?'$1':c).join(',')+
      ' FROM analytics.monthly_stop_schedule WHERE calendar_month=$2::date AND aggregate_algorithm_version=$3 LIMIT 1',
      [legacyAlgorithm,oldMonth,algorithm]);
    async function fingerprints() {
      return (await old.query(`
        SELECT analytics.schedule_contribution_checksum($1::date,$2) AS open_checksum,
          analytics.daily_checksum($1::date,$2) AS open_daily_checksum,
          analytics.daily_checksum($5::date,$2) AS sealed_daily_checksum,
          (SELECT count(*)::int FROM analytics.daily_schedule_contribution WHERE service_date=$1::date) AS open_rows,
          (SELECT max(id)::text FROM analytics.daily_schedule_contribution WHERE service_date=$1::date) AS last_id,
          analytics.monthly_checksum($3::date,$2) AS sealed_checksum,
          analytics.monthly_checksum($3::date,$4) AS legacy_checksum`,[openDay,algorithm,oldMonth,legacyAlgorithm,oldDay])).rows[0];
    }
    const logicalFingerprint=async ()=>(await old.query(`
      SELECT count(*)::int AS rows,
        encode(sha256(convert_to(string_agg(payload,E'\\n' ORDER BY payload),'UTF8')),'hex') AS checksum
      FROM (SELECT (to_jsonb(t)-'id')::text AS payload
        FROM analytics.daily_schedule_contribution t
        WHERE service_date=$1::date AND aggregate_algorithm_version=$2) facts`,[openDay,algorithm])).rows[0];
    const originalLogical=await logicalFingerprint();
    const before=await fingerprints();
    assert.equal(before.sealed_checksum,sealed.checksum);
    assert.ok(before.open_rows>0);
    const rawFingerprint = async () => (await old.query(
      "SELECT source_rows,source_checksum FROM operations.partition_signature('stop_evidence',$1)",[openDay])).rows[0];
    const rawBefore=await rawFingerprint();
    assert.ok(Number(rawBefore.source_rows)>0);
    await old.query('DROP FUNCTION ingest.sha256_from_hex(text), ingest.sha256_to_hex(text), ingest.evidence_key_from_text(text)');
    await old.query('DROP DOMAIN ingest.evidence_feed_kind, ingest.evidence_matching_method, ingest.evidence_classification');
    const migrated=await migrateAuditDatabase(database);
    assert.ok(migrated.applied.includes('0033_binary_evidence_identity.sql'));
    assert.ok(migrated.applied.includes('0034_compact_hourly_history.sql'));
    assert.ok(migrated.applied.includes('0035_normalized_schedule_history.sql'));
    assert.ok(migrated.applied.includes('0037_journey_evidence_versions.sql'));
    assert.deepEqual(await rawFingerprint(),rawBefore,'Binary migration must preserve evidence checksums');
    const hashWidths=(await old.query('SELECT min(octet_length(idempotency_key)) AS idempotency, min(octet_length(evidence_checksum)) AS checksum, min(octet_length(evidence_key)) AS key FROM ingest.stop_evidence')).rows[0];
    assert.deepEqual(hashWidths,{idempotency:32,checksum:32,key:32});
    const categoryWidths=(await old.query('SELECT pg_column_size(feed_kind) AS feed, pg_column_size(start_date_source) AS date, pg_column_size(matching_method) AS matching, pg_column_size(evidence_classification) AS classification FROM ingest.stop_evidence LIMIT 1')).rows[0];
    assert.deepEqual(categoryWidths,{feed:4,date:4,matching:4,classification:4});
    assert.ok(migrated.applied.includes('0028_deduplicate_monthly_schedule_facts.sql'));
    assert.deepEqual(await fingerprints(),before,'Upgrade must preserve open and both historical checksums');
    // Independently verify the new write path against the original pre-upgrade
    // contributions. IDs are regenerated by a recomputation in either schema.
    await old.query('BEGIN');
    try {
      await old.query("INSERT INTO analytics.dirty_scope(service_date,family,reason) VALUES ($1,'schedule','storage-recompute') ON CONFLICT (service_date,family) DO UPDATE SET generation=analytics.dirty_scope.generation+1",[openDay]);
      await old.query('SET LOCAL ROLE atodotren_worker');
      const report=(await old.query('SELECT analytics.recompute_schedule_contribution($1,$2) AS report',[openDay,algorithm])).rows[0].report;
      assert.equal(report.status,'succeeded',JSON.stringify(report));
      await old.query('RESET ROLE');
      assert.deepEqual(await logicalFingerprint(),originalLogical,'New encoder must reproduce pre-upgrade logical facts on recomputation');
    } finally {await old.query('ROLLBACK');}
    assert.deepEqual(await fingerprints(),before,'Recompute probe must restore the verified checksums');
    const storage=(await old.query(`
      SELECT (SELECT count(*)::int FROM analytics.monthly_stop_schedule_legacy) AS stop,
        (SELECT count(*)::int FROM analytics.monthly_segment_schedule_legacy) AS segment,
        (SELECT count(*)::int FROM analytics.monthly_journey_schedule_legacy) AS journey,
        (SELECT count(*)::int FROM analytics.monthly_schedule_legacy_scope WHERE aggregate_algorithm_version=$1) AS fallback,
        (SELECT count(*)::int FROM analytics.monthly_schedule_legacy_scope WHERE aggregate_algorithm_version=$2) AS redundant
    `,[legacyAlgorithm,algorithm])).rows[0];
    assert.deepEqual(storage,{stop:1,segment:0,journey:0,fallback:1,redundant:0});
    const readers = [];
    for (const role of ['atodotren_ingest_writer','atodotren_backup_reader']) {
      await old.query('BEGIN');
      try {
        await old.query('SET LOCAL ROLE '+role);
        const facts=(await old.query(`
          SELECT (SELECT count(*)::int FROM analytics.daily_schedule_contribution
                    WHERE service_date=$1::date AND array_length(delay_histogram,1)=72) AS daily,
            (SELECT count(*)::int FROM analytics.monthly_stop_schedule
                    WHERE calendar_month=$2::date AND aggregate_algorithm_version=$3
                      AND array_length(delay_histogram,1)=72) AS stop,
            (SELECT count(*)::int FROM analytics.monthly_segment_schedule
                    WHERE calendar_month=$2::date AND aggregate_algorithm_version=$3
                      AND array_length(delay_histogram,1)=72) AS segment,
            (SELECT count(*)::int FROM analytics.monthly_journey_schedule
                    WHERE calendar_month=$2::date AND aggregate_algorithm_version=$3
                      AND array_length(delay_histogram,1)=72) AS journey
        `,[openDay,oldMonth,algorithm])).rows[0];
        assert.equal(facts.daily,before.open_rows);
        assert.ok(facts.stop>0 && facts.segment>0 && facts.journey>0);
        readers.push({role,...facts});
      } finally {await old.query('ROLLBACK');}
    }
    const result={openRows:before.open_rows,openChecksum:before.open_checksum,
      historicalChecksum:before.sealed_checksum,legacyChecksum:before.legacy_checksum,storage,readers};
    console.log('STORAGE_UPGRADE '+JSON.stringify(result));
    return result;
  } finally {await seed.end();await old.end();}
}
