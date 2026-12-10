import assert from 'node:assert/strict';

// Only disposable CI data. Measure actual storage against equally packed
// legacy copies, including indexes, and probe the real encoder.
const hourly = ['daily_stop_call_hour','daily_segment_hour','daily_journey_hour'];
const schedule = 'daily_schedule_contribution_storage';
const counts = ['scheduled_opportunities','valid_delay_observations','punctual_count',
  'early_count','zero_to_two_count','over_two_to_five_count','over_five_to_ten_count',
  'over_ten_to_fifteen_count','over_fifteen_count','canceled_count','skipped_count',
  'missing_evidence_count','pending_count','reported_only_count','observed_presence_count',
  'discrepancy_count'];
const quote = name => '"' + name.replaceAll('"','""') + '"';
const col = (alias,name) => alias+'.'+quote(name);
const sparse = expression => '(SELECT array_agg(NULLIF(v,0) ORDER BY n) FROM unnest('+expression+') WITH ORDINALITY AS b(v,n))';
const normalHistogram = expression => 'array_ndims('+expression+')=1 AND array_lower('+expression+',1)=1 AND array_length('+expression+',1)=72 AND array_position('+expression+',NULL::integer) IS NULL';

async function columns(db, source) {
  return (await db.query(`SELECT attname AS name,format_type(atttypid,atttypmod) AS type
    FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`,[source])).rows;
}
async function size(db, table) {
  return (await db.query(`SELECT pg_relation_size($1::regclass)::float8 AS heap,
    pg_indexes_size($1::regclass)::float8 AS indexes,
    pg_total_relation_size($1::regclass)::float8 AS total`,[table])).rows[0];
}
async function copyIndexes(db,source,target) {
  const {rows}=await db.query(`SELECT indisunique,pg_get_indexdef(indexrelid) AS definition
    FROM pg_index WHERE indrelid=$1::regclass ORDER BY indexrelid`,[source]);
  for(const row of rows) {
    const tail=row.definition.slice(row.definition.indexOf(' USING '));
    assert.ok(tail.startsWith(' USING '),row.definition);
    await db.query('CREATE '+(row.indisunique?'UNIQUE ':'')+'INDEX ON '+target+tail);
  }
}
async function compare(db, source, projection, identity, cols) {
  const key=identity.map(n=>col('original',n)+'='+col('restored',n)).join(' AND ');
  const fields=alias=>cols.map(c=>col(alias,c.name)+(c.type.startsWith('numeric')?'::text':'')).join(',');
  const result=(await db.query(`SELECT count(*)::int AS rows,
    count(*) FILTER (WHERE ROW(${fields('original')}) IS DISTINCT FROM ROW(${fields('restored')}))::int AS mismatches
    FROM ${source} original FULL JOIN (${projection}) restored ON ${key}`)).rows[0];
  const expected=(await db.query('SELECT count(*)::int AS rows FROM '+source)).rows[0].rows;
  assert.equal(result.rows,expected,'Reconstruction must preserve cardinality');
  assert.equal(result.mismatches,0,'Reconstruction must preserve every column and numeric scale');
  return result.rows;
}
function restore(cols, expressions) {
  return cols.map(c=>'('+ (expressions[c.name]??col('f',c.name))+')::'+c.type+' AS '+quote(c.name)).join(',');
}
async function hourlyCandidates(db, name) {
  const source='analytics.'+name, cols=await columns(db,source);
  const physical=source+'_storage';
  const identity=cols.filter(c=>['network_id','service_date','station_id','segment_id','line_id','branch_id','direction','scheduled_hour','scheduled_start_hour','upstream_scheduled_hour'].includes(c.name)).map(c=>c.name);
  const baseline='h_base', compact='h_sparse', narrow='h_narrow';
  await db.query('CREATE TEMP TABLE '+baseline+' (LIKE '+source+' INCLUDING ALL EXCLUDING INDEXES) ON COMMIT DROP');
  await db.query('INSERT INTO '+baseline+' SELECT * FROM '+source);
  await copyIndexes(db,physical,baseline);
  const base=await size(db,baseline);
  for(const [table,shrink] of [[compact,false],[narrow,true]]) {
    const fields=cols.map(c=>{
      const value=col('f',c.name);
      if(c.name==='delay_histogram') return 'CASE WHEN '+normalHistogram(value)+' THEN '+sparse(value)+' ELSE '+value+' END AS '+quote(c.name);
      if(shrink&&counts.includes(c.name)) return value+'::integer AS '+quote(c.name);
      return value;
    });
    fields.push('('+normalHistogram('f.delay_histogram')+') AS sparse_histogram');
    await db.query('CREATE TEMP TABLE '+table+' ON COMMIT DROP AS SELECT '+fields.join(',')+' FROM '+source+' f');
    await copyIndexes(db,physical,table);
    await compare(db,source,'SELECT '+restore(cols,{delay_histogram:'CASE WHEN f.sparse_histogram THEN analytics.expand_schedule_histogram(f.delay_histogram) ELSE f.delay_histogram END'})+' FROM '+table+' f',identity,cols);
  }
  const result={family:name,rows:(await db.query('SELECT count(*)::int AS rows FROM '+source)).rows[0].rows,
    baseline:base,sparse:await size(db,compact),sparseAndNarrow:await size(db,narrow),actual:await size(db,physical)};
  await db.query('DROP TABLE '+[baseline,compact,narrow].join(','));
  return result;
}
async function scheduleCandidates(db) {
  const logical='analytics.daily_schedule_contribution', physical='analytics.'+schedule;
  const cols=await columns(db,logical);
  const fields=cols.map(c=>c.name==='delay_histogram'
    ?'CASE WHEN '+normalHistogram('f.delay_histogram')+' THEN '+sparse('f.delay_histogram')+' ELSE f.delay_histogram END AS delay_histogram'
    :col('f',c.name));
  fields.push('COALESCE(('+normalHistogram('f.delay_histogram')+'),false) AS histogram_compact');
  // Equally packed original sparse schema, with the original 13-column key.
  await db.query('CREATE TEMP TABLE s_base ON COMMIT DROP AS SELECT '+fields.join(',')+' FROM '+logical+' f');
  await db.query('CREATE UNIQUE INDEX ON s_base (service_date,id)');
  await db.query('CREATE UNIQUE INDEX ON s_base (service_date,family,weekday_class,network_id,feed_version_id,service_pattern_id,line_id,branch_id,direction,station_id,segment_id,scheduled_seconds,aggregate_algorithm_version) NULLS NOT DISTINCT');
  await db.query('CREATE INDEX ON s_base (aggregate_algorithm_version,service_date)');
  await compare(db,logical,'SELECT '+restore(cols,{delay_histogram:'CASE WHEN f.histogram_compact THEN analytics.expand_schedule_histogram(f.delay_histogram) ELSE f.delay_histogram END'})+' FROM s_base f',['service_date','id'],cols);
  const baseline=await size(db,'s_base');
  const facts=(await db.query(`SELECT coalesce(sum(pg_relation_size(relid)),0)::float8 AS heap,
    coalesce(sum(pg_indexes_size(relid)),0)::float8 AS indexes,
    coalesce(sum(pg_total_relation_size(relid)),0)::float8 AS total
    FROM pg_partition_tree($1::regclass) WHERE isleaf`,[physical])).rows[0];
  const dictionary=await size(db,'analytics.schedule_slot');
  const rowCounts=(await db.query(`SELECT count(*)::int AS rows,
    count(*) FILTER (WHERE single_compact)::int AS compact_rows,
    count(*) FILTER (WHERE NOT single_compact)::int AS fallback_rows,
    count(DISTINCT slot_id)::int AS slots FROM `+physical)).rows[0];
  assert.ok(rowCounts.compact_rows>0 && rowCounts.fallback_rows>0);
  const result={family:schedule,...rowCounts,baseline,facts,dictionary,
    totals:{baseline:baseline.total,actual:facts.total+dictionary.total}};
  await db.query('DROP TABLE s_base');
  return result;
}

// Exercise the real encoder, not just its prototype, including values that
// must use the full representation. The surrounding transaction rolls back.
async function probeScheduleEncoding(db) {
  const logical='analytics.daily_schedule_contribution';
  const columnsWithoutId=(await columns(db,logical)).filter(c=>c.name!=='id');
  await db.query(`CREATE TEMP TABLE schedule_contribution_stage ON COMMIT DROP AS
    SELECT seed.*, cases.probe_case FROM (SELECT * FROM ${logical} LIMIT 1) seed
    CROSS JOIN generate_series(1,6) AS cases(probe_case)`);
  await db.query(`
    UPDATE pg_temp.schedule_contribution_stage f SET
      id=NULL, aggregate_algorithm_version='aggregate-storage-probe-'||f.probe_case,
      scheduled_opportunities=greatest(cardinality(c.delays),1),
      valid_delay_observations=cardinality(c.delays),
      punctual_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d<=120),
      early_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d<0),
      zero_to_two_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d BETWEEN 0 AND 120),
      over_two_to_five_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d>120 AND d<=300),
      over_five_to_ten_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d>300 AND d<=600),
      over_ten_to_fifteen_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d>600 AND d<=900),
      over_fifteen_count=(SELECT count(*) FROM unnest(c.delays) d WHERE d>900),
      canceled_count=0, skipped_count=0, missing_evidence_count=(cardinality(c.delays)=0)::integer,
      pending_count=0, reported_only_count=cardinality(c.delays), observed_presence_count=0,
      discrepancy_count=0, signed_delay_sum=coalesce((SELECT sum(d) FROM unnest(c.delays) d),0),
      squared_delay_sum=CASE WHEN f.probe_case=4 THEN 10000.00::numeric
        ELSE coalesce((SELECT sum(d::numeric*d::numeric) FROM unnest(c.delays) d),0) END,
      minimum_delay_seconds=(SELECT min(d) FROM unnest(c.delays) d),
      maximum_delay_seconds=(SELECT max(d) FROM unnest(c.delays) d),
      delay_histogram=analytics.histogram_30s(c.delays),
      source_coverage=(cardinality(c.delays)::numeric/greatest(cardinality(c.delays),1))::numeric(9,8)
    FROM (VALUES (1,ARRAY[-301]),(2,ARRAY[1800]),(3,ARRAY[100,200]),
      (4,ARRAY[100]),(5,ARRAY[100]),(6,ARRAY[]::integer[])) c(probe_case,delays)
    WHERE f.probe_case=c.probe_case`);
  await db.query('UPDATE pg_temp.schedule_contribution_stage SET delay_histogram[1]=NULL WHERE probe_case=5');
  const inserted=(await db.query('SELECT analytics.store_schedule_contributions() AS rows')).rows[0];
  assert.equal(Number(inserted.rows),6);
  await compare(db,'pg_temp.schedule_contribution_stage',
    "SELECT * FROM "+logical+" WHERE aggregate_algorithm_version LIKE 'aggregate-storage-probe-%'",
    ['aggregate_algorithm_version'],columnsWithoutId);
  const flags=(await db.query(`SELECT single_compact FROM analytics.daily_schedule_contribution_storage
    WHERE aggregate_algorithm_version LIKE 'aggregate-storage-probe-%'
    ORDER BY aggregate_algorithm_version`)).rows.map(r=>r.single_compact);
  assert.deepEqual(flags,[true,true,false,false,false,true]);
  await db.query('SAVEPOINT schedule_overflow');
  try {
    await db.query('TRUNCATE pg_temp.schedule_contribution_stage');
    await db.query(`INSERT INTO pg_temp.schedule_contribution_stage
      SELECT seed.*,7 FROM (SELECT * FROM ${logical} WHERE aggregate_algorithm_version='aggregate-v1' LIMIT 1) seed`);
    await db.query("UPDATE pg_temp.schedule_contribution_stage SET id=NULL, aggregate_algorithm_version='aggregate-storage-overflow', scheduled_opportunities=2147483648");
    await assert.rejects(db.query('SELECT analytics.store_schedule_contributions()'),{code:'22003'});
  } finally {await db.query('ROLLBACK TO SAVEPOINT schedule_overflow');}
  await db.query('DROP TABLE pg_temp.schedule_contribution_stage');
  return {exactRows:6,compact:3,fallback:3,overflowRejected:true};
}

export async function auditHistoryStorage(db) {
  assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'atodotren_audit');
  await db.query('BEGIN');
  try {
    const hourlies=[];
    for(const family of hourly) hourlies.push(await hourlyCandidates(db,family));
    const contributions=await scheduleCandidates(db);
    const edgeCases=await probeScheduleEncoding(db);
    const result={hourlies,contributions,edgeCases,scope:'packed legacy reference versus actual normalized relations; exact logical row equality; original retention policy'};
    console.log('HISTORY_STORAGE '+JSON.stringify(result));
    return result;
  } finally {await db.query('ROLLBACK');}
}
