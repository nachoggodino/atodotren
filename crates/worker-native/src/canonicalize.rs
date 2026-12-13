//! Native canonicalization for the normal versioned maintenance path.
//! Explicit repairs and pre-0037 schemas are intentionally not supported here.
use crate::{evidence_writer,replay::{self,Checkpoints,Replay,Version},stop_writer};
use postgres::{GenericClient,IsolationLevel,Client,Statement,ToStatement,types::ToSql};
use serde_json::{Value,json};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const ALGO:&str="canonical-v1";
const DISCOVER:&str=include_str!("sql/canonical-discover.sql");
const TOPOLOGY:&str=include_str!("sql/canonical-topology.sql");
const LOOKUP:&str=include_str!("sql/canonical-lookup.sql");
const CLAIM:&str=include_str!("sql/canonical-claim.sql");
const RESET:&str=include_str!("sql/canonical-reset.sql");
const INSERT:&str=include_str!("sql/canonical-insert.sql");
const MATERIALIZE:&str=include_str!("sql/canonical-materialize.sql");
const UPDATE:&str=include_str!("sql/canonical-update.sql");
fn scalar(v:&Value)->Option<String>{match v{Value::Null=>None,Value::String(s)=>Some(s.clone()),other=>Some(other.to_string())}}
fn bind_query<S:ToStatement+?Sized>(tx:&mut impl GenericClient,sql:&S,args:&[Value])->Result<Vec<Value>>{
 let params:Vec<_>=args.iter().map(scalar).collect();
 let refs:Vec<_>=params.iter().map(|p|p as &(dyn ToSql+Sync)).collect();
 tx.query(sql,&refs)?.into_iter().map(|r|Ok(serde_json::from_str(&r.get::<_,String>(0))?)).collect()
}
fn execute<S:ToStatement+?Sized>(tx:&mut impl GenericClient,sql:&S,args:&[Value])->Result<u64>{
 let params:Vec<_>=args.iter().map(scalar).collect();
 let refs:Vec<_>=params.iter().map(|p|p as &(dyn ToSql+Sync)).collect();
 Ok(tx.execute(sql,&refs)?)
}
fn add(report:&mut Value,k:&str,n:u64){report[k]=json!(report[k].as_u64().unwrap_or(0)+n)}
fn new_report()->Value{json!({"journeysCreated":0,"journeysUpdated":0,"journeysClosed":0,"journeyStopsMaterialized":0,"statuses":{"pending":0,"reported_only":0,"observed_presence":0,"skipped":0,"canceled":0,"missing_evidence":0},"discrepancyCount":0,"ignoredStaleEvidence":0,"ignoredDuplicateEvidence":0,"unresolvedInput":0,"ambiguousInput":0,"errors":{}})}
fn day(k:&Value)->&Value{&k["service_date"]}
fn id_string(v:&Value)->Value{scalar(v).map(Value::String).unwrap_or(Value::Null)}
type Saved=(String,Option<Version>,Value,Replay,bool);
struct Statements{
 advisory:Statement,ensure:Statement,topology:Statement,lookup:Statement,claim:Statement,reset:Statement,
 insert:Statement,materialize:Statement,actual:Statement,finalize:Statement,update:Statement,
 replay:replay::ReplayStatements,stops:Statement
}
impl Statements{
 fn prepare(pg:&mut Client)->Result<Self>{Ok(Self{
  advisory:pg.prepare("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")?,
  ensure:pg.prepare("SELECT core.ensure_journey_partitions($1::text::date)")?,
  topology:pg.prepare(TOPOLOGY)?,lookup:pg.prepare(LOOKUP)?,claim:pg.prepare(CLAIM)?,reset:pg.prepare(RESET)?,
  insert:pg.prepare(INSERT)?,materialize:pg.prepare(MATERIALIZE)?,
  actual:pg.prepare("SELECT COALESCE(jsonb_agg(jsonb_build_array(stop_sequence,trunc(extract(epoch from scheduled_arrival_at)*1000)::bigint) ORDER BY stop_sequence),'[]'::jsonb)::text FROM core.journey_stop WHERE service_date=$1::text::date AND journey_id=$2::text::bigint")?,
  finalize:pg.prepare("UPDATE core.journey_stop SET finalized_at=$3::text::timestamptz WHERE service_date=$1::text::date AND journey_id=$2::text::bigint")?,
  update:pg.prepare(UPDATE)?,replay:replay::ReplayStatements::prepare(pg,true)?,stops:stop_writer::prepare(pg)?
 })}
}
fn process(tx:&mut impl GenericClient,k:&Value,cache:&mut Checkpoints,report:&mut Value,statements:&Statements)->Result<Option<Saved>>{
 let v=id_string(&k["feed_version_id"]);let trip=&k["source_trip_id"];let date=day(k);let start=&k["start_time"];
 let lock=format!("{}\u{1f}{}\u{1f}{}\u{1f}{}",v.as_str().ok_or("feed version")?,trip.as_str().ok_or("trip")?,date.as_str().ok_or("date")?,start.as_str().unwrap_or(""));
 tx.batch_execute("LOCK TABLE ONLY ingest.stop_evidence IN ACCESS SHARE MODE")?;
 tx.query(&statements.advisory,&[&lock])?;
 tx.query(&statements.ensure,&[&date.as_str().unwrap()])?;
 let Some(st)=bind_query(tx,&statements.topology,&[v.clone(),trip.clone(),date.clone()])?.into_iter().next() else{add(report,"unresolvedInput",1);return Ok(None)};
 if st["mapped_stops"]!=st["arrival_stops"]{add(report,"unresolvedInput",1);return Ok(None)}
 let mut input=json!({"args":[v,trip,date,start],"stops":st["topology"]});
 let(key,version,mut replay,_)=replay::load_replay_prepared(tx,&input,cache,&statements.replay,false)?;
 let lineage=replay.lineage();
 if lineage["firstAt"].is_null(){cache.forget(&key);return Ok(None)}
 let prov=replay.output(0)["provenance"].clone();
 let mut journey=bind_query(tx,&statements.lookup,&[date.clone(),st["network_id"].clone(),v.clone(),trip.clone(),start.clone(),st["line_id"].clone(),st["branch_id"].clone(),st["direction_id"].clone(),st["service_pattern_id"].clone(),st["scheduled_start_seconds"].clone(),st["scheduled_end_seconds"].clone()])?.into_iter().next();
 let mut repaired=Value::Null;
 if let Some(j)=journey.as_mut(){
  if !j["finalized_at"].is_null(){
   if j["opportunity_source"]!="static_timetable"{return Ok(None)}
   repaired=j["finalized_at"].clone();
   let id=id_string(&j["id"]);
   execute(tx,&statements.claim,&[date.clone(),id.clone(),json!(ALGO),json!(0),json!("late evidence claimed timetable opportunity"),start.clone(),lineage["firstAt"].clone(),lineage["lastAt"].clone(),v.clone()])?;
   execute(tx,&statements.reset,&[date.clone(),id,json!(ALGO),json!(0)])?;
  }
  add(report,"journeysUpdated",1);
 }else{
  journey=bind_query(tx,&statements.insert,&[date.clone(),st["network_id"].clone(),v.clone(),trip.clone(),start.clone(),prov["startDateSource"].clone(),st["line_id"].clone(),st["branch_id"].clone(),st["direction_id"].clone(),st["service_pattern_id"].clone(),st["scheduled_start_seconds"].clone(),st["scheduled_end_seconds"].clone(),st["timezone"].clone(),lineage["lastRelationship"].clone(),prov["matchingMethod"].clone(),prov["matchingVersion"].clone(),prov["matchingConfidence"].clone(),json!(ALGO),lineage["firstAt"].clone(),lineage["lastAt"].clone()])?.into_iter().next();
  add(report,"journeysCreated",1);
 }
 let id=id_string(&journey.ok_or("journey insert missing")?["id"]);
 let inserted=execute(tx,&statements.materialize,&[date.clone(),id.clone(),v.clone(),trip.clone(),st["timezone"].clone(),prov["matchingMethod"].clone(),prov["matchingVersion"].clone(),json!(ALGO),json!(0)])?;
 add(report,"journeyStopsMaterialized",inserted);
 let actual:Value=serde_json::from_str(&tx.query_one(&statements.actual,&[&date.as_str().unwrap(),&id.as_str().unwrap()])?.get::<_,String>(0))?;
 let topology_same=actual==input["stops"];
 if !topology_same{input["stops"]=actual.clone();replay=replay::load_replay_prepared(tx,&input,cache,&statements.replay,true)?.2;}
 let output=replay.output(0);
 add(report,"unresolvedInput",output["unresolved"].as_u64().unwrap_or(0));
 add(report,"ignoredStaleEvidence",output["counts"]["stale"].as_u64().unwrap_or(0));
 add(report,"ignoredDuplicateEvidence",output["counts"]["duplicate"].as_u64().unwrap_or(0));
 let mut states=output["states"].clone();let states_vec=states.as_array_mut().ok_or("states")?;
 let canceled=output["canceled"]==true;
 let cutoff=states_vec.iter().filter(|s|!s["firstPresenceAt"].is_null()).filter_map(|s|s["stopSequence"].as_i64()).max();
 let lifecycle=if canceled{if cutoff.is_none(){"canceled"}else{"partially_canceled"}}else if repaired.is_null(){"open"}else{"closed"};
 for s in states_vec{
  if canceled&&cutoff.map_or(true,|c|s["stopSequence"].as_i64().unwrap()>c){s["status"]=json!("canceled");s["selectedDelay"]=Value::Null;s["selectedDelaySource"]=Value::Null;}
  else if (canceled||!repaired.is_null())&&s["status"]=="pending"{s["status"]=json!("missing_evidence");}
  let status=s["status"].as_str().ok_or("status")?;
  add(&mut report["statuses"],status,1);
  if s["discrepancy"].as_i64().is_some_and(|x|x!=0){add(report,"discrepancyCount",1)}
 }
 stop_writer::persist_prepared(tx,&statements.stops,&json!({"serviceDate":date,"journeyId":id,"states":states,"algorithmVersion":ALGO,"repairVersion":0,"matchingMethod":prov["matchingMethod"],"matchingVersion":prov["matchingVersion"]}))?;
 let finalize=if canceled{lineage["lastAt"].clone()}else{repaired};
 if !finalize.is_null(){execute(tx,&statements.finalize,&[date.clone(),id.clone(),finalize.clone()])?;add(report,"journeysClosed",1);}
 execute(tx,&statements.update,&[date.clone(),id,lineage["lastRelationship"].clone(),json!(lifecycle),lineage["firstAt"].clone(),lineage["lastAt"].clone(),finalize.clone(),json!(ALGO),json!(0),prov["startDateSource"].clone(),prov["matchingMethod"].clone(),prov["matchingVersion"].clone(),prov["matchingConfidence"].clone(),start.clone(),version.as_ref().map(|v|json!(v.token())).unwrap_or(Value::Null)])?;
 Ok(Some((key,version,actual,replay,finalize.is_null()&&topology_same)))
}
fn classify_error(e:&(dyn std::error::Error+'static))->&'static str{
 let state=e.downcast_ref::<postgres::Error>().and_then(|e|e.code()).map(|s|s.code()).unwrap_or("");
 match state{"23503"|"23514"|"P0001"=>"lineage_or_constraint","42P01"|"3F000"=>"migration_missing",_=>"database"}
}
pub fn canonicalize(pg:&mut Client,cache:&mut Checkpoints,opts:&Value)->Result<Value>{
 canonicalize_interruptible(pg,cache,opts,&std::sync::atomic::AtomicBool::new(false))
}
pub fn canonicalize_interruptible(pg:&mut Client,cache:&mut Checkpoints,opts:&Value,stop:&std::sync::atomic::AtomicBool)->Result<Value>{
 let limit=opts["limit"].as_u64().unwrap_or(100);
 if !(1..=10000).contains(&limit){return Err("invalid limit".into())}
 let mut report=new_report();
 let unresolved=pg.query_one("SELECT count(*)::text FROM ingest.stop_evidence WHERE service_date IS NULL",&[])?.get::<_,String>(0).parse::<u64>()?;
 report["unresolvedInput"]=json!(unresolved);
 let keys=bind_query(pg,DISCOVER,&[opts["serviceDate"].clone(),json!(limit)])?;
 if keys.is_empty(){return Ok(report)}
 let statements=Statements::prepare(pg)?;
 for k in keys{
  if crate::shutdown::requested(stop){break}
  let mut tx=pg.build_transaction().isolation_level(IsolationLevel::RepeatableRead).start()?;
  match process(&mut tx,&k,cache,&mut report,&statements){
   Ok(Some((key,version,topology,replay,cacheable)))=>{
    tx.commit()?;
    if let Some(v)=version.filter(|_|cacheable){cache.remember(key,v,topology,replay);}else{cache.forget(&key);}
   },
   Ok(None)=>{tx.rollback()?;},
   Err(e)=>{tx.rollback()?;add(&mut report["errors"],classify_error(e.as_ref()),1);}
  }
 }
 Ok(report)
}
pub fn run(f:&Value)->Result<Value>{
 let mut pg=evidence_writer::connect_local()?;let mut cache=Checkpoints::default();let mut reports=vec![];
 for opts in f["options"].as_array().ok_or("options")?{reports.push(canonicalize(&mut pg,&mut cache,opts)?);}
 Ok(json!({"reports":reports}))
}
