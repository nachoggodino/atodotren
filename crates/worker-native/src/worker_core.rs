//! Single-process differential worker core. No production network or database access.
use crate::{decoder,static_index::StaticCache,normalizer::{normalize_one,checksum},persist::{persist_batch,SNAPSHOTS},evidence_writer,spool::Spool};
use serde_json::{Value,json};
use postgres::GenericClient;
use std::{path::Path,fs};
use chrono::{DateTime,Duration};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
fn arr(v:&Value)->&[Value]{v.as_array().map(Vec::as_slice).unwrap_or(&[])}
pub(crate) fn identities(feed:&Value,captured:&str)->Result<Value>{
 let (mut descriptors,mut routes,mut stops)=(vec![],vec![],vec![]);
 for e in arr(&feed["entities"]){
  if e["kind"]=="alert"{
   for t in arr(&e["targets"]){
    if let Some(v)=t.get("trip"){descriptors.push(v.clone());}
    if let Some(v)=t.get("routeId"){routes.push(v.clone());}
    if let Some(v)=t.get("stopId"){stops.push(v.clone());}
   }
  }else if let Some(t)=e.get("trip"){descriptors.push(t.clone());}
 }
 let date=DateTime::parse_from_rfc3339(captured)?.with_timezone(&chrono::Utc).date_naive();
 let dates:Vec<_>=(-4..=1).map(|d|(date+Duration::days(d)).to_string()).collect();
 Ok(json!({"descriptors":descriptors,"routes":routes,"stops":stops,"inferenceDates":dates}))
}
fn add(v:&mut Value,key:&str,count:u64){v[key]=json!(v[key].as_u64().unwrap_or(0)+count);}
pub fn run(f:&Value,path:&str,spool_path:&Path,committed:bool)->Result<Value>{
 let mut pg=evidence_writer::connect_local()?;
 let mut read_pg=evidence_writer::connect_local()?;
 if committed{
  if arr(&f["feeds"]).iter().any(|spec|spec["outage"]!=false){return Err("committed corpus requires successful feed inputs".into())}
  return run_inner(f,path,spool_path,&mut pg,&mut read_pg)
 }
 let mut tx=pg.transaction()?;
 let result=run_inner(f,path,spool_path,&mut tx,&mut read_pg)?;
 tx.rollback()?;Ok(result)
}
fn run_inner(f:&Value,path:&str,spool_path:&Path,tx:&mut impl GenericClient,read_pg:&mut postgres::Client)->Result<Value>{
 let mut cache=StaticCache::default();
 let mut spool=Spool::open(spool_path,64*1024*1024,48*3600*1000)?;
 let mut totals=json!({"polls":0,"postgres":0,"spooled":0,"replayed":0,"matchedMadrid":0,"nonMadrid":0,"unmatched":0,"invalid":0,"evidenceInserted":0,"evidenceRepeated":0});
 let mut digests=Vec::new();
 let dir=Path::new(path).parent().ok_or("fixture path")?;
 for spec in arr(&f["feeds"]){
  let outage=spec["outage"]==true;
  if !outage{
   // The synthetic audit uses savepoints and rolls back; committed mode
   // uses real per-poll commits in an independent disposable database.
   while let Some((seq,env))=spool.peek()?{
    let mut poll_tx=tx.transaction()?;
    persist_batch(&mut poll_tx,&env["poll"],env.get("batch"))?;
    poll_tx.commit()?;spool.acknowledge(seq)?;add(&mut totals,"replayed",1);
   }
  }
  let kind=spec["kind"].as_str().ok_or("kind")?;
  let captured=spec["capturedAt"].as_str().ok_or("capturedAt")?;
  let stamp=DateTime::parse_from_rfc3339(captured)?.timestamp_millis();
  let bytes=fs::read(dir.join(spec["file"].as_str().ok_or("file")?))?;
  let feed=decoder::decode(&bytes,kind).map_err(|e|format!("decode: {e}"))?;
  let request=identities(&feed,captured)?;
  let(index,_)=cache.load(read_pg,&request,stamp,outage,outage)?;
  let batch=normalize_one(&feed,captured,&index)?;
  let mut poll=json!({"feedKind":kind,"startedAt":captured,"completedAt":captured,"capturedAt":captured,"feedHeaderTimestamp":feed["headerTimestamp"],"httpStatus":200,"resultClass":"success","responseBytes":bytes.len(),"entityTotal":feed["entityTotal"],"matchedMadridCount":batch["matchedMadridCount"],"nonMadridCount":batch["nonMadridCount"],"unmatchedCount":batch["unmatchedCount"],"invalidCount":batch["invalidCount"],"responseDurationMs":0,"persistenceDurationMs":0});
  poll["idempotencyKey"]=json!(checksum(&poll));
  for (key,bkey) in [("matchedMadrid","matchedMadridCount"),("nonMadrid","nonMadridCount"),("unmatched","unmatchedCount"),("invalid","invalidCount")]{add(&mut totals,key,batch[bkey].as_u64().unwrap());}
  add(&mut totals,"polls",1);
  digests.push(checksum(&batch));
  if outage{
   let result=spool.enqueue(json!({"poll":poll,"batch":batch}))?;
   if !result.stored{return Err("spool lost envelope".into())}
   add(&mut totals,"spooled",1);
  }else{
   let mut poll_tx=tx.transaction()?;
   let result=persist_batch(&mut poll_tx,&poll,Some(&batch))?;poll_tx.commit()?;
   add(&mut totals,"postgres",1);
   for k in ["evidenceInserted","evidenceRepeated"]{add(&mut totals,k,result[k].as_u64().unwrap());}
  }
 }
 if spool.stats()?.pending_count!=0{return Err("unreplayed spool".into())}
 let mut output=json!({"totals":totals,"digests":digests});
 for(k,sql)in SNAPSHOTS{output[k]=serde_json::from_str::<Value>(&tx.query_one(sql,&[])?.get::<_,String>(0))?;}
 Ok(output)
}
