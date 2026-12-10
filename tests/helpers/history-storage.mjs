import assert from 'node:assert/strict';

// Only disposable CI data. All candidates are temporary relations, never
// application migrations. Compare equally packed copies including indexes.
const hourly = ['daily_stop_call_hour','daily_segment_hour','daily_journey_hour'];
const schedule = 'daily_schedule_contribution_storage';
const counts = ['scheduled_opportunities','valid_delay_observations','punctual_count',
  'early_count','zero_to_two_count','over_two_to_five_count','over_five_to_ten_count',
  'over_ten_to_fifteen_count','over_fifteen_count','canceled_count','skipped_count',
  'missing_evidence_count','pending_count','reported_only_count','observed_presence_count',
  'discrepancy_count'];
const dimensions = ['family','network_id','feed_version_id','service_pattern_id',
  'line_id','branch_id','direction','station_id','segment_id','scheduled_seconds'];
const labelColumns = ['weekday_class','day_class','calendar_classification_version',
  'histogram_version','aggregate_algorithm_version'];
const bucketRules = {
  punctual_count:'d<=120', early_count:'d<0', zero_to_two_count:'d BETWEEN 0 AND 120',
  over_two_to_five_count:'d>120 AND d<=300',over_five_to_ten_count:'d>300 AND d<=600',
  over_ten_to_fifteen_count:'d>600 AND d<=900',over_fifteen_count:'d>900'
};
const quote = name => '"' + name.replaceAll('"','""') + '"';
const col = (alias,name) => alias+'.'+quote(name);
const list = names => names.map(quote).join(',');
const sparse = expression => '(SELECT array_agg(NULLIF(v,0) ORDER BY n) FROM unnest('+expression+') WITH ORDINALITY AS b(v,n))';
const normalHistogram = expression => 'array_ndims('+expression+')=1 AND array_lower('+expression+',1)=1 AND array_length('+expression+',1)=72 AND array_position('+expression+',NULL::integer) IS NULL';
const jsonKey = alias => 'jsonb_build_array('+dimensions.map(n=>col(alias,n)).join(',')+')';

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
  const source='analytics.'+schedule, cols=await columns(db,source);
  const base='s_base', dictionary='s_slots', normalized='s_facts', compact='s_compact', narrow='s_narrow';
  await db.query('CREATE TEMP TABLE '+base+' (LIKE '+source+' INCLUDING ALL EXCLUDING INDEXES) ON COMMIT DROP');
  await db.query('INSERT INTO '+base+' OVERRIDING SYSTEM VALUE SELECT * FROM '+source);
  await copyIndexes(db,source,base);
  const baseline=await size(db,base);
  await db.query('CREATE TEMP TABLE '+dictionary+' ON COMMIT DROP AS SELECT DISTINCT '+list(dimensions)+' FROM '+source);
  await db.query('ALTER TABLE '+dictionary+' ADD COLUMN slot_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY');
  await db.query('CREATE UNIQUE INDEX ON '+dictionary+' ('+list(dimensions)+') NULLS NOT DISTINCT');
  await db.query('ANALYZE '+dictionary);
  const remaining=cols.filter(c=>!dimensions.includes(c.name));
  await db.query('CREATE TEMP TABLE '+normalized+' ON COMMIT DROP AS SELECT d.slot_id,'+
    remaining.map(c=>col('f',c.name)).join(',')+' FROM '+source+' f JOIN '+dictionary+' d ON '+jsonKey('f')+'='+jsonKey('d'));
  const dimensionsRestored=Object.fromEntries(dimensions.map(n=>[n,col('d',n)]));
  const projection=(table,expressions={})=>'SELECT '+restore(cols,{...dimensionsRestored,...expressions})+
    ' FROM '+table+' f JOIN '+dictionary+' d USING(slot_id)';
  const addIndexes=async table=>{
    await db.query('CREATE UNIQUE INDEX ON '+table+' (service_date,id)');
    await db.query('CREATE UNIQUE INDEX ON '+table+' (service_date,slot_id,weekday_class,aggregate_algorithm_version) NULLS NOT DISTINCT');
    await db.query('CREATE INDEX ON '+table+' (aggregate_algorithm_version,service_date)');
  };
  await addIndexes(normalized);
  const rows=await compare(db,source,projection(normalized),['service_date','id'],cols);
  const dictionaryBytes=await size(db,dictionary);
  const normalizedBytes=await size(db,normalized);

  // Only elide derived fields when every value can be reconstructed exactly.
  // Nonstandard histograms, multiple observations and any mismatch fall back.
  // Keep the original flags/counts describing quality and cancellation.
  const derived={
    minimum_delay_seconds:'CASE WHEN f.valid_delay_observations=1 THEN f.signed_delay_sum::integer END',
    maximum_delay_seconds:'CASE WHEN f.valid_delay_observations=1 THEN f.signed_delay_sum::integer END',
    squared_delay_sum:'f.signed_delay_sum::numeric*f.signed_delay_sum::numeric',
    delay_histogram:sparse("analytics.histogram_30s(CASE WHEN f.valid_delay_observations=1 THEN ARRAY[f.signed_delay_sum::integer] ELSE ARRAY[]::integer[] END)"),
    source_coverage:'(f.valid_delay_observations::numeric/f.scheduled_opportunities::numeric)::numeric(9,8)'
  };
  for(const [name,rule] of Object.entries(bucketRules)) derived[name]='CASE WHEN f.valid_delay_observations=1 AND '+rule.replaceAll(/\bd\b/g,'f.signed_delay_sum')+' THEN 1 ELSE 0 END';
  // A single observation is an integer; avoid evaluating a narrowing cast on
  // a multi-observation fallback row. CASE prevents evaluation of that branch.
  const eligible='CASE WHEN f.scheduled_opportunities=1 AND f.valid_delay_observations IN (0,1) AND f.histogram_compact AND f.histogram_version=\'h30-v1\' AND f.signed_delay_sum BETWEEN -2147483648 AND 2147483647 AND (f.valid_delay_observations=1 OR f.signed_delay_sum=0) THEN '+
    Object.entries(derived).map(([name,value])=>col('f',name)+' IS NOT DISTINCT FROM ('+value+')').join(' AND ')+' ELSE false END';
  const compactFields=remaining.map(c=>derived[c.name]!==undefined?'CASE WHEN eligible THEN NULL ELSE '+col('f',c.name)+' END AS '+quote(c.name):col('f',c.name));
  await db.query('CREATE TEMP TABLE '+compact+' ON COMMIT DROP AS SELECT f.slot_id,'+compactFields.join(',')+
    ',eligible AS single_compact FROM '+normalized+' f CROSS JOIN LATERAL (SELECT '+eligible+' AS eligible) check_row');
  await addIndexes(compact);
  const derivedRestored=Object.fromEntries(Object.entries(derived).map(([name,value])=>[name,'CASE WHEN f.single_compact THEN '+value+' ELSE '+col('f',name)+' END']));
  await compare(db,source,projection(compact,derivedRestored),['service_date','id'],cols);
  const compactBytes=await size(db,compact);
  const singleRows=(await db.query('SELECT count(*)::int AS rows FROM '+compact+' WHERE single_compact')).rows[0].rows;
  assert.ok(singleRows>0,'Expected at least one exactly representable contribution');
  // Dictionary-encoded labels support any original strings (not fixed enums).
  // Count narrowing is lossless for this sample; production needs a range guard.
  const labels='s_labels';
  const labelSql=labelColumns.map(n=>"SELECT '"+n+"'::text AS kind,"+quote(n)+' AS value FROM '+compact+' WHERE '+quote(n)+' IS NOT NULL').join(' UNION ');
  await db.query('CREATE TEMP TABLE '+labels+' ON COMMIT DROP AS '+labelSql);
  await db.query('ALTER TABLE '+labels+' ADD COLUMN label_id smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY');
  await db.query('CREATE UNIQUE INDEX ON '+labels+' (kind,value)');
  const labelJoins=labelColumns.map((n,i)=>" LEFT JOIN "+labels+" l"+i+" ON l"+i+".kind='"+n+"' AND l"+i+".value="+col('f',n)).join('');
  const narrowFields=remaining.map(c=>{
    const i=labelColumns.indexOf(c.name);
    if(i>=0) return 'l'+i+'.label_id AS '+quote(c.name);
    if(counts.includes(c.name)) return col('f',c.name)+'::integer AS '+quote(c.name);
    return col('f',c.name);
  });
  await db.query('CREATE TEMP TABLE '+narrow+' ON COMMIT DROP AS SELECT f.slot_id,'+narrowFields.join(',')+',f.single_compact FROM '+compact+' f'+labelJoins);
  await addIndexes(narrow);
  const restoreLabels=Object.fromEntries(labelColumns.map((n,i)=>[n,'l'+i+'.value']));
  const decodeJoins=labelColumns.map((n,i)=>' LEFT JOIN '+labels+' l'+i+' ON l'+i+'.label_id='+col('f',n)).join('');
  // Restore histogram_version from label dictionary; the derived expressions
  // do not depend on encoded labels.
  await compare(db,source,'SELECT '+restore(cols,{...dimensionsRestored,...derivedRestored,...restoreLabels})+
    ' FROM '+narrow+' f JOIN '+dictionary+' d USING(slot_id)'+decodeJoins,['service_date','id'],cols);
  const labelBytes=await size(db,labels);
  const narrowBytes=await size(db,narrow);
  const result={family:schedule,rows,slots:(await db.query('SELECT count(*)::int AS rows FROM '+dictionary)).rows[0].rows,
    compactRows:singleRows,baseline,normalized:normalizedBytes,compact:compactBytes,narrow:narrowBytes,dictionary:dictionaryBytes,labels:labelBytes,
    totals:{baseline:baseline.total,normalized:normalizedBytes.total+dictionaryBytes.total,
      compact:compactBytes.total+dictionaryBytes.total,narrow:narrowBytes.total+dictionaryBytes.total+labelBytes.total}};
  await db.query('DROP TABLE '+[base,dictionary,normalized,compact,narrow,labels].join(','));
  return result;
}

export async function auditHistoryStorage(db) {
  assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'atodotren_audit');
  await db.query('BEGIN');
  try {
    const hourlies=[];
    for(const family of hourly) hourlies.push(await hourlyCandidates(db,family));
    const contributions=await scheduleCandidates(db);
    const result={hourlies,contributions,scope:'physical temporary copies; exact row equality; no schema or retention changes'};
    console.log('HISTORY_STORAGE '+JSON.stringify(result));
    return result;
  } finally {await db.query('ROLLBACK');}
}
