//! Keyset-paged native replay of actual evidence, retaining only stop states and metadata.
use crate::{evidence_writer,evidence_reducer::{State,Counts,Evidence,Classification}};
use serde_json::{Value,json};
use std::collections::{BTreeMap,VecDeque};
use postgres::{IsolationLevel,GenericClient,Statement};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const PAGE:&str="SELECT jsonb_build_object(
 'classification',evidence_classification,'stopSequence',stop_sequence,
 'capturedAt',trunc(extract(epoch from captured_at)*1000)::bigint,
 'sourceTimestamp',source_timestamp,'idempotencyKey',ingest.sha256_to_hex(idempotency_key),
 'arrivalTime',renfe_arrival_time,'arrivalDelay',renfe_arrival_delay,
 'tripRelationship',trip_relationship,'stopRelationship',stop_relationship,'matchingMethod',matching_method,
 'matchingVersion',matching_version,'startDateSource',start_date_source,
 'cursor',jsonb_build_array(captured_at::text,id::text))::text
 FROM ingest.stop_evidence WHERE feed_version_id=$1::text::bigint AND source_trip_id=$2
 AND service_date=$3::text::date AND start_time IS NOT DISTINCT FROM $4
 AND ($5::text IS NULL OR (captured_at,id)>($5::text::timestamptz,$6::text::bigint))
 ORDER BY captured_at,id LIMIT 128";
#[derive(Default,Clone)]
struct Metadata{
    first:Option<String>,last:Option<String>,winner:Option<(bool,i64,String,String,String)>,provided:bool,first_at:Option<String>,last_at:Option<String>,last_relationship:Option<String>
}
impl Metadata{
    fn add(&mut self,e:&Evidence,row:&Value){
        self.first.get_or_insert_with(||e.idempotency_key.clone());self.last=Some(e.idempotency_key.clone());
        let at=row["cursor"][0].as_str().expect("capture");self.first_at.get_or_insert_with(||at.to_owned());self.last_at=Some(at.to_owned());self.last_relationship=row["tripRelationship"].as_str().map(str::to_owned);
        self.provided|=row["startDateSource"]=="provided";
        let method=row["matchingMethod"].as_str().expect("method");
        let exact=method.contains("exact");
        let stronger=self.winner.as_ref().map_or(true,|w|(exact,e.captured_at,e.idempotency_key.as_str())>(w.0,w.1,w.2.as_str()));
        if stronger{self.winner=Some((exact,e.captured_at,e.idempotency_key.clone(),method.to_owned(),row["matchingVersion"].as_str().unwrap().to_owned()));}
    }
    fn provenance(&self)->Value{
        match &self.winner{
            Some(w)=>json!({"startDateSource":if self.provided{"provided"}else{"inferred"},"matchingMethod":w.3,"matchingVersion":w.4,"matchingConfidence":if w.0{1.0}else{0.85}}),
            None=>Value::Null,
        }
    }
}

#[derive(Clone)]
pub(crate) struct Replay{
 states:BTreeMap<i64,State>,meta:Metadata,counts:Counts,canceled:bool,unresolved:u64,cursor:Option<(String,String)>
}
impl Replay{
 fn empty(journey:&Value)->Result<Self>{
  let mut states=BTreeMap::new();
  for s in journey["stops"].as_array().ok_or("stops")?{
   let seq=s[0].as_i64().ok_or("seq")?;
   states.insert(seq,State::empty(seq,s[1].as_i64().ok_or("arrival")?));
  }
  Ok(Self{states,meta:Metadata::default(),counts:Counts::default(),canceled:false,unresolved:0,cursor:None})
 }
 pub(crate) fn output(&self,pages:u64)->Value{
  let states:Vec<_>=self.states.values().cloned().map(|mut s|{s.materialize_signature();s}).collect();
  json!({"states":states,"counts":self.counts,"unresolved":self.unresolved,"canceled":self.canceled,"cursor":self.cursor,
    "firstId":self.meta.first,"lastId":self.meta.last,"provenance":self.meta.provenance(),"pages":pages})
 }
}
#[derive(Clone,PartialEq,Eq)]
pub(crate) struct Version{version:String,prefix:String,partition:Option<String>}
struct Entry{version:Version,topology:Value,replay:Replay,bytes:usize}
#[derive(Default)]
pub(crate) struct Checkpoints{entries:BTreeMap<String,Entry>,lru:VecDeque<String>,bytes:usize}
impl Checkpoints{
 pub(crate) fn forget(&mut self,key:&str){if let Some(e)=self.entries.remove(key){self.bytes-=e.bytes;}self.lru.retain(|k|k!=key);}
 fn get(&mut self,key:&str,v:&Version,topology:&Value)->Option<(Replay,bool)>{
  let e=self.entries.get(key)?;
  if e.version.prefix!=v.prefix||e.version.partition!=v.partition||&e.topology!=topology{self.forget(key);return None}
  let result=(e.replay.clone(),e.version.version==v.version);
  self.lru.retain(|k|k!=key);self.lru.push_back(key.to_owned());Some(result)
 }
 pub(crate) fn remember(&mut self,key:String,v:Version,topology:Value,replay:Replay){
  self.forget(&key);
  if replay.states.len()>256||replay.cursor.is_none(){return}
  // Serialized accounting estimate, not a process RSS guarantee.
  let bytes=key.len()+v.version.len()+v.prefix.len()+v.partition.as_ref().map_or(0,String::len)+topology.to_string().len()+replay.output(0).to_string().len()+replay.meta.winner.as_ref().map_or(0,|w|w.2.len()+w.3.len()+w.4.len()+16);
  if bytes>1024*1024{return}
  while self.entries.len()>=128||self.bytes+bytes>1024*1024{
   let Some(old)=self.lru.front().cloned()else{break};self.forget(&old);
  }
  self.bytes+=bytes;self.lru.push_back(key.clone());self.entries.insert(key,Entry{version:v,topology,replay,bytes});
 }
}
const VERSION:&str="SELECT version::text,prefix_version::text,
 (SELECT string_agg(relid::oid::text||':'||pg_relation_filenode(relid)::text,',' ORDER BY relid::oid)
 FROM pg_partition_tree('ingest.stop_evidence') WHERE isleaf) AS partition_identity
 FROM ingest.journey_evidence_version
 WHERE service_date=$3::text::date AND feed_version_id=$1::text::bigint AND source_trip_id=$2 AND start_time IS NOT DISTINCT FROM $4";
pub fn run(f:&Value)->Result<Value>{run_mode(f,false)}
pub fn run_checkpoint(f:&Value)->Result<Value>{run_mode(f,true)}
fn run_mode(f:&Value,checkpoint:bool)->Result<Value>{
 let mut pg=evidence_writer::connect_local()?;
 let mut tx=pg.build_transaction().isolation_level(IsolationLevel::RepeatableRead).read_only(true).start()?;
 tx.batch_execute("LOCK TABLE ONLY ingest.stop_evidence IN ACCESS SHARE MODE")?;
 let mut out=Vec::new();let mut cache=Checkpoints::default();
 let statements=ReplayStatements::prepare(&mut tx,checkpoint)?;
 for journey in f["journeys"].as_array().ok_or("journeys")?{
  let (key,version,replay,pages)=load_replay_prepared(&mut tx,journey,&mut cache,&statements,false)?;
  let topology=&journey["stops"];
  out.push(replay.output(pages));
  if let Some(ver)=version{cache.remember(key,ver,topology.clone(),replay);}else{cache.forget(&key);}
 }
 tx.rollback()?;Ok(json!(out))
}
#[cfg(test)]
mod tests{
 use super::*;
 fn sample()->Replay{
  let mut r=Replay::empty(&json!({"stops":[[1,1000]]})).unwrap();
  r.cursor=Some(("2026-01-01 00:00:00+00".into(),"1".into()));r
 }
 fn version(v:&str,p:&str,part:&str)->Version{Version{version:v.into(),prefix:p.into(),partition:Some(part.into())}}
 #[test]
 fn invalidation_and_append(){
  let mut c=Checkpoints::default();let topology=json!([[1,1000]]);
  c.remember("k".into(),version("1","1","p"),topology.clone(),sample());
  assert!(c.get("k",&version("1","1","p"),&topology).unwrap().1);
  assert!(!c.get("k",&version("2","1","p"),&topology).unwrap().1);
  assert!(c.get("k",&version("3","2","p"),&topology).is_none());
  c.remember("k".into(),version("1","1","p"),topology.clone(),sample());
  assert!(c.get("k",&version("1","1","q"),&topology).is_none());
  c.remember("k".into(),version("1","1","p"),topology.clone(),sample());
  assert!(c.get("k",&version("1","1","p"),&json!([[1,2000]])).is_none());
 }
 #[test]
 fn bounded_lru(){
  let mut c=Checkpoints::default();
  for i in 0..140{c.remember(i.to_string(),version("1","1","p"),json!([[1,1000]]),sample());}
  assert_eq!(c.entries.len(),128);assert!(!c.entries.contains_key("0"));assert!(c.entries.contains_key("139"));assert!(c.bytes<=1024*1024);
 }
}

// Prepared once for a batch on the same PostgreSQL connection. Statements
// must never be reused after reconnecting to a different connection.
pub(crate) struct ReplayStatements{page:Statement,version:Option<Statement>}
impl ReplayStatements{
 pub(crate) fn prepare(tx:&mut impl GenericClient,checkpoint:bool)->Result<Self>{
  Ok(Self{page:tx.prepare(PAGE)?,version:if checkpoint{Some(tx.prepare(VERSION)?)}else{None}})
 }
}
pub(crate) fn load_replay_prepared(tx:&mut impl GenericClient,journey:&Value,cache:&mut Checkpoints,statements:&ReplayStatements,force_full:bool)->Result<(String,Option<Version>,Replay,u64)>{
  let args=journey["args"].as_array().ok_or("args")?;
  let v=args[0].as_str().ok_or("feed version")?;
  let trip=args[1].as_str().ok_or("trip")?;
  let day=args[2].as_str().ok_or("day")?;
  let start=args[3].as_str();
  let topology=&journey["stops"];
  let key=json!([v,trip,day,start,"canonical-v1"]).to_string();
  let version=if let Some(stmt)=&statements.version{tx.query_opt(stmt,&[&v,&trip,&day,&start])?.map(|r|Version{version:r.get(0),prefix:r.get(1),partition:r.get(2)})}else{None};
  let (mut replay,unchanged)=match version.as_ref().filter(|_|!force_full).and_then(|ver|cache.get(&key,ver,topology)){
   Some(x)=>x,None=>(Replay::empty(journey)?,false)
  };
  let mut pages=0;
  if !unchanged{loop{
   let capture=replay.cursor.as_ref().map(|c|c.0.as_str());
   let id=replay.cursor.as_ref().map(|c|c.1.as_str());
   let rows=tx.query(&statements.page,&[&v,&trip,&day,&start,&capture,&id])?;
   let n=rows.len();pages+=1;
   for row in rows{
    let row:Value=serde_json::from_str(&row.get::<_,String>(0))?;
    let e:Evidence=serde_json::from_value(row.clone())?;
    replay.meta.add(&e,&row);
    if matches!(e.classification,Classification::TripCancellation){replay.canceled=true;}
    else if let Some(seq)=e.stop_sequence{
     if let Some(s)=replay.states.get_mut(&seq){s.apply(&e,&mut replay.counts);}else{replay.unresolved+=1;}
    }
    replay.cursor=Some((row["cursor"][0].as_str().unwrap().to_owned(),row["cursor"][1].as_str().unwrap().to_owned()));
   }
   if n<128{break}
  }}

 Ok((key,version,replay,pages))
}
impl Replay{
 pub(crate) fn lineage(&self)->Value{json!({"firstAt":self.meta.first_at,"lastAt":self.meta.last_at,"lastRelationship":self.meta.last_relationship})}
}
impl Version{pub(crate) fn token(&self)->&str{&self.version}}
