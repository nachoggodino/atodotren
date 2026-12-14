//! Native port of evidence-writer.ts; preserves dedup order, raw batching and binary key functions.
use postgres::{Client,GenericClient,NoTls,config::Host,types::ToSql};
use serde_json::{Value,json};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const BATCH_SIZE:usize=128;
pub(crate) const ACCEPT:&str="INSERT INTO ingest.evidence_state(evidence_key,evidence_checksum,last_idempotency_key,updated_at)
VALUES(ingest.evidence_key_from_text($1),ingest.sha256_from_hex($2),ingest.sha256_from_hex($3),$4::text::timestamptz)
ON CONFLICT(evidence_key) DO UPDATE SET evidence_checksum=EXCLUDED.evidence_checksum,
last_idempotency_key=EXCLUDED.last_idempotency_key,updated_at=EXCLUDED.updated_at
WHERE ingest.evidence_state.evidence_checksum IS DISTINCT FROM EXCLUDED.evidence_checksum
AND ingest.evidence_state.updated_at<=EXCLUDED.updated_at";
const COLS:[(&str,&str);21]=[
 ("capturedAt","timestamptz"),("idempotencyKey","sha"),("evidenceKey","key"),("evidenceChecksum","sha"),
 ("feedKind","ingest.evidence_feed_kind"),("feedVersionId","bigint"),("sourceTripId","text"),("serviceDate","date"),("startTime","text"),
 ("startDateSource","ingest.evidence_date_source"),("stopId","text"),("stopSequence","integer"),("stationId","bigint"),("arrivalTime","bigint"),
 ("arrivalDelay","integer"),("tripRelationship","text"),("stopRelationship","text"),("sourceTimestamp","bigint"),
 ("matchingMethod","ingest.evidence_matching_method"),("matchingVersion","text"),("classification","ingest.evidence_classification")
];
fn scalar(v:&Value)->Result<Option<String>>{
    match v {Value::Null=>Ok(None),Value::String(s)=>Ok(Some(s.clone())),Value::Number(n)=>Ok(Some(n.to_string())),_=>Err("invalid evidence field".into())}
}
fn query_for(n:usize)->String{
    let tuples=(0..n).map(|i|{
        let p=COLS.iter().enumerate().map(|(j,(_,kind))|{
            let p=format!("{}{}",'$',i*COLS.len()+j+1);
            match *kind{"sha"=>format!("ingest.sha256_from_hex({p})"),"key"=>format!("ingest.evidence_key_from_text({p})"),"text"=>p,_=>format!("{p}::text::{kind}")}
        }).collect::<Vec<_>>().join(",");
        format!("({p})")
    }).collect::<Vec<_>>().join(",");
    format!("INSERT INTO ingest.stop_evidence(captured_at,idempotency_key,evidence_key,evidence_checksum,feed_kind,feed_version_id,source_trip_id,service_date,start_time,start_date_source,stop_id,stop_sequence,station_id,renfe_arrival_time,renfe_arrival_delay,trip_relationship,stop_relationship,source_timestamp,matching_method,matching_version,evidence_classification) VALUES {tuples} ON CONFLICT(captured_at,idempotency_key) DO NOTHING")
}
pub(crate) fn flush(tx:&mut impl GenericClient,ops:&[&Value])->Result<()>{
    if ops.is_empty(){return Ok(())}
    assert!(ops.len()<=BATCH_SIZE);
    let params=ops.iter().flat_map(|op|COLS.iter().map(|(key,_)|scalar(&op[*key]))).collect::<Result<Vec<_>>>()?;
    let refs=params.iter().map(|p|p as &(dyn ToSql+Sync)).collect::<Vec<_>>();
    tx.execute(&query_for(ops.len()),&refs)?;
    Ok(())
}
pub fn persist_evidence(tx:&mut impl GenericClient,ops:&[Value])->Result<(u64,u64)>{
    let stmt=tx.prepare(ACCEPT)?;
    let mut pending=Vec::with_capacity(BATCH_SIZE);
    let(mut inserted,mut repeated)=(0,0);
    for op in ops{
        if op["kind"]!="stop_evidence"{return Err("only stop evidence supported".into())}
        let key=op["evidenceKey"].as_str().ok_or("evidence key")?;
        let checksum=op["evidenceChecksum"].as_str().ok_or("evidence checksum")?;
        let id=op["idempotencyKey"].as_str().ok_or("idempotency key")?;
        let at=op["capturedAt"].as_str().ok_or("capturedAt")?;
        if tx.execute(&stmt,&[&key,&checksum,&id,&at])?>0{
            inserted+=1;pending.push(op);
            if pending.len()==BATCH_SIZE{flush(tx,&pending)?;pending.clear();}
        }else{repeated+=1;}
    }
    flush(tx,&pending)?;Ok((inserted,repeated))
}
pub fn connect_local()->Result<Client>{
    let mut config:postgres::Config=std::env::var("TEST_WORKER_DATABASE_URL")?.parse()?;
    if !matches!(config.get_dbname(),Some("atodotren_audit"|"atodotren_audit_retention"|"atodotren_audit_upgrade"|"atodotren_transfer")) || config.get_user()!=Some("atodotren_worker") ||
       config.get_hosts().len()!=1 || config.get_hostaddrs().iter().any(|a|!a.is_loopback()) || !matches!(&config.get_hosts()[0],Host::Tcp(h) if h=="127.0.0.1"){
        return Err("refusing non-disposable database".into())
    }
    config.connect_timeout(std::time::Duration::from_secs(3));
    let mut pg=config.connect(NoTls)?;
    pg.query_one("SELECT set_config('statement_timeout','30000',false)",&[])?;
    Ok(pg)
}
const SNAPSHOT:&str="SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.stop_evidence e";
const STATE:&str="SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY evidence_key),'[]'::jsonb)::text FROM ingest.evidence_state e";
pub fn run(f:&Value)->Result<Value>{
    let mut pg=connect_local()?;
    let mut tx=pg.transaction()?;
    let mut counts=Vec::new();
    for batch in f["batches"].as_array().ok_or("batches")?{
        let (inserted,repeated)=persist_evidence(&mut tx,batch.as_array().ok_or("operations")?)?;
        counts.push(json!({"inserted":inserted,"repeated":repeated}));
    }
    let evidence:Value=serde_json::from_str(&tx.query_one(SNAPSHOT,&[])?.get::<_,String>(0))?;
    let state:Value=serde_json::from_str(&tx.query_one(STATE,&[])?.get::<_,String>(0))?;
    tx.rollback()?;
    Ok(json!({"counts":counts,"evidence":evidence,"state":state}))
}
