//! Version-pinned static matching data and bounded positive/negative cache.
use postgres::{Client,types::ToSql};
use serde_json::{Value,json};
use std::collections::{BTreeMap,BTreeSet};
use chrono::{NaiveDate,Datelike};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const LIMIT:usize=50_000;
const CHECK_MS:i64=300_000;
const VERSION:&str=include_str!("sql/static-version.sql");
const TRIPS:&str=include_str!("sql/static-trips.sql");
const CALENDAR:&str=include_str!("sql/static-calendar.sql");
const TARGETS:&str=include_str!("sql/static-targets.sql");
fn rows(pg:&mut Client,sql:&str,args:&[&(dyn ToSql+Sync)])->Result<Vec<Value>>{
 pg.query(sql,args)?.into_iter().map(|r|Ok(serde_json::from_str(&r.get::<_,String>(0))?)).collect()
}
#[derive(Clone,PartialEq,Eq)]
struct Version(i64,Option<i64>);
fn version(pg:&mut Client)->Result<Version>{
 let r=rows(pg,VERSION,&[])?.into_iter().next().ok_or("no Madrid static version")?;
 Ok(Version(r["active_feed_version_id"].as_str().ok_or("version")?.parse()?,r["previous_feed_version_id"].as_str().map(str::parse).transpose()?))
}
fn parse_time(t:&str)->Option<i32>{
 let p:Vec<_>=t.split(':').collect();
 if p.len()!=3||!(1..=2).contains(&p[0].len())||p[1].len()!=2||p[2].len()!=2||!p.iter().all(|s|s.bytes().all(|x|x.is_ascii_digit())){return None}
 let(h,m,s)=(p[0].parse::<i32>().ok()?,p[1].parse::<i32>().ok()?,p[2].parse::<i32>().ok()?);
 (m<60&&s<60).then_some(h*3600+m*60+s)
}
#[derive(Clone,PartialEq,Eq,PartialOrd,Ord)]
enum Lookup{Trip(String),Fallback(String,i32),Route(String),Stop(String)}
impl Lookup{
 fn key(&self)->String{match self{Self::Trip(t)=>json!(["trip",t]),Self::Fallback(r,s)=>json!(["fallback",r,s]),Self::Route(r)=>json!(["route",r]),Self::Stop(s)=>json!(["stop",s])}.to_string()}
}
fn arr(v:&Value)->&[Value]{v.as_array().map(Vec::as_slice).unwrap_or(&[])}
fn requested(v:&Value)->BTreeSet<Lookup>{
 let mut out=BTreeSet::new();
 for d in arr(&v["descriptors"]){
  if let Some(t)=d["tripId"].as_str(){out.insert(Lookup::Trip(t.into()));}
  if let(Some(r),Some(s))=(d["routeId"].as_str(),d["startTime"].as_str().and_then(parse_time)){out.insert(Lookup::Fallback(r.into(),s));}
 }
 for r in arr(&v["routes"]).iter().filter_map(Value::as_str){out.insert(Lookup::Route(r.into()));}
 for s in arr(&v["stops"]).iter().filter_map(Value::as_str){out.insert(Lookup::Stop(s.into()));}
 out
}
#[derive(Default,Clone)]
struct Data{candidates:BTreeMap<(String,String),Value>,calendars:BTreeMap<(String,String),Value>,routes:BTreeMap<String,Value>,stops:BTreeMap<String,Value>}
fn field(r:&Value,k:&str)->Result<String>{Ok(r[k].as_str().ok_or("missing static field")?.into())}
fn optional(to:&mut Value,k:&str,from:&Value,s:&str){if !from[s].is_null(){to[k]=from[s].clone();}}
fn load(pg:&mut Client,v:&Version,lookups:&BTreeSet<Lookup>)->Result<Data>{
 let(mut ids,mut fallback_routes,mut seconds,mut routes,mut stops)=(vec![],vec![],vec![],vec![],vec![]);
 for l in lookups{match l{Lookup::Trip(t)=>ids.push(t.clone()),Lookup::Fallback(r,s)=>{fallback_routes.push(r.clone());seconds.push(*s);},Lookup::Route(r)=>routes.push(r.clone()),Lookup::Stop(s)=>stops.push(s.clone())}}
 let mut data=Data::default();
 let trips=if ids.is_empty()&&fallback_routes.is_empty(){vec![]}else{rows(pg,TRIPS,&[&ids,&fallback_routes,&seconds,&v.0,&v.1])?};
 let services=trips.iter().map(|r|Ok((field(r,"feed_version_id")?.parse::<i64>()?,field(r,"service_id")?))).collect::<Result<BTreeSet<_>>>()?;
 if !services.is_empty(){
  let versions:Vec<_>=services.iter().map(|s|s.0).collect();let svc:Vec<_>=services.iter().map(|s|s.1.clone()).collect();
  for r in rows(pg,CALENDAR,&[&versions,&svc])?{
   let key=(field(&r,"feed_version_id")?,field(&r,"service_id")?);
   data.calendars.insert(key,json!({"startDate":r["start_date"],"endDate":r["end_date"],"weekdays":[r["sunday"],r["monday"],r["tuesday"],r["wednesday"],r["thursday"],r["friday"],r["saturday"]],"exceptions":r["exceptions"]}));
  }
 }
 for r in trips{
  let key=(field(&r,"feed_version_id")?,field(&r,"trip_id")?);
  let service=(key.0.clone(),field(&r,"service_id")?);
  if !data.calendars.contains_key(&service){return Err("static calendar missing".into())}
  let mut c=json!({"feedVersionId":r["feed_version_id"],"versionPosition":r["version_position"],"tripId":r["trip_id"],"routeId":r["route_id"],"serviceId":r["service_id"],"lineId":r["line_id"],"branchId":r["branch_id"],"servicePatternId":r["service_pattern_id"],"fixtureId":json!([key.0,key.1]).to_string()});
  optional(&mut c,"firstTimeSeconds",&r,"first_time_seconds");optional(&mut c,"shapeId",&r,"shape_id");
  c["stops"]=json!(arr(&r["stops"]).iter().map(|s|{let mut x=json!({"stopSequence":s[0],"stopId":s[1],"stationId":s[2]});if !s[3].is_null(){x["arrivalSeconds"]=s[3].clone();}x}).collect::<Vec<_>>());
  data.candidates.insert(key,c);
 }
 if !routes.is_empty()||!stops.is_empty(){
  for r in rows(pg,TARGETS,&[&routes,&stops,&v.0,&v.1])?{
   let id=field(&r,"source_id")?;
   if r["kind"]=="route"{data.routes.insert(id,json!({"feedVersionId":r["feed_version_id"],"lineId":r["stable_id"]}));}
   else{data.stops.insert(id,json!({"feedVersionId":r["feed_version_id"],"stationId":r["stable_id"]}));}
  }
 }
 Ok(data)
}
fn dates(v:&Value)->BTreeSet<String>{
 let mut out:BTreeSet<_>=arr(&v["inferenceDates"]).iter().filter_map(Value::as_str).map(str::to_owned).collect();
 for d in arr(&v["descriptors"]).iter().filter_map(|d|d["startDate"].as_str()){
  if d.len()==8&&d.bytes().all(|x|x.is_ascii_digit()){out.insert(format!("{}-{}-{}",&d[..4],&d[4..6],&d[6..]));}
 }
 out
}
fn service_runs(c:&Value,day:&str)->bool{
 if let Some(x)=c["exceptions"].get(day){return x.as_i64()==Some(1)}
 let(Some(start),Some(end))=(c["startDate"].as_str(),c["endDate"].as_str())else{return false};
 if day<start||day>end{return false}
 NaiveDate::parse_from_str(day,"%Y-%m-%d").ok().is_some_and(|d|c["weekdays"][d.weekday().num_days_from_sunday() as usize]==true)
}
impl Data{
 fn merge(&mut self,other:Data){self.candidates.extend(other.candidates);self.calendars.extend(other.calendars);self.routes.extend(other.routes);self.stops.extend(other.stops);}
 fn project(&self,v:&Version,req:&Value,incomplete:&BTreeSet<Lookup>)->Value{
  let days=dates(req);
  let candidates:Vec<_>=self.candidates.values().map(|c|{
   let mut c=c.clone();let key=(c["feedVersionId"].as_str().unwrap().to_owned(),c["serviceId"].as_str().unwrap().to_owned());
   let cal=&self.calendars[&key];
   if !days.is_empty(){c["serviceDates"]=json!(days.iter().filter(|d|service_runs(cal,d)).collect::<Vec<_>>());}
   c
  }).collect();
  let mut identity=json!({"activeFeedVersionId":v.0.to_string()});if let Some(p)=v.1{identity["previousFeedVersionId"]=json!(p.to_string());}
  json!({"versionIdentity":identity,"candidates":candidates,"alertRoutes":self.routes,"alertStops":self.stops,"incompleteLookupKeys":incomplete.iter().map(Lookup::key).collect::<Vec<_>>()})
 }
}
#[derive(Default)]
pub struct StaticCache{version:Option<Version>,checked:Option<i64>,covered:BTreeSet<Lookup>,data:Data,usable:bool}
impl StaticCache{
 fn observe_version(&mut self,v:Version,now:i64){
  if self.version.as_ref()!=Some(&v){self.version=Some(v);self.data=Data::default();self.covered.clear();self.usable=false;}
  self.checked=Some(now);
 }
 pub fn offline(&self,req:&Value)->Result<(Value,bool)>{self.fallback(req,&requested(req))}
 fn fallback(&self,req:&Value,wanted:&BTreeSet<Lookup>)->Result<(Value,bool)>{
  if !self.usable{return Err("no usable static index".into())}
  let incomplete=wanted.difference(&self.covered).cloned().collect();
  Ok((self.data.project(self.version.as_ref().ok_or("version")?,req,&incomplete),true))
 }
 pub fn load(&mut self,pg:&mut Client,req:&Value,now:i64,fail_version:bool,fail_load:bool)->Result<(Value,bool)>{
  let wanted=requested(req);
  if self.checked.map_or(true,|t|now<t||now-t>=CHECK_MS){
   let read=if fail_version{Err("injected version failure".into())}else{version(pg)};
   match read{Ok(v)=>self.observe_version(v,now),Err(_)=>return self.fallback(req,&wanted)}
  }
  let v=self.version.as_ref().ok_or("version")?;
  let mut missing:BTreeSet<_>=wanted.difference(&self.covered).cloned().collect();
  let reset=self.covered.len()+missing.len()>LIMIT;
  if reset{missing=wanted.clone();}
  if !missing.is_empty(){
   let loaded=if fail_load{Err("injected index failure".into())}else{load(pg,v,&missing)};
   let loaded=match loaded{Ok(d)=>d,Err(_)=>return self.fallback(req,&wanted)};
   let mut combined=if reset{Data::default()}else{self.data.clone()};combined.merge(loaded);
   if combined.candidates.len()>LIMIT||missing.len()>LIMIT{return Ok((combined.project(v,req,&BTreeSet::new()),false))}
   if reset{self.covered.clear();}
   self.data=combined;self.covered.extend(missing);
  }
  self.usable=true;
  Ok((self.data.project(v,req,&BTreeSet::new()),false))
 }
}
pub fn run(f:&Value)->Result<Value>{
 let mut pg=crate::evidence_writer::connect_local()?;let mut cache=StaticCache::default();let mut out=Vec::new();
 for req in arr(&f["requests"]){
  let r=cache.load(&mut pg,req,req["now"].as_i64().ok_or("now")?,req["failVersion"]==true,req["failLoad"]==true);
  match r{Ok((index,fallback))=>out.push(json!({"index":index,"fallback":fallback})),Err(_) if req["expectError"]==true=>out.push(json!({"error":true})),Err(e)=>return Err(e)}
 }
 Ok(json!(out))
}

#[cfg(test)]
mod tests{
 use super::*;
 #[test]
 fn version_transition_invalidates_positive_and_negative_cache(){
  let mut cache=StaticCache::default();
  cache.observe_version(Version(10,Some(9)),0);
  let req=json!({"routes":["10R1"],"descriptors":[{"tripId":"missing"}]});
  cache.covered=requested(&req);
  cache.data.routes.insert("10R1".into(),json!({"feedVersionId":"10","lineId":"1"}));
  cache.usable=true;
  cache.observe_version(Version(10,Some(9)),CHECK_MS);
  let(index,fallback)=cache.offline(&req).unwrap();
  assert!(fallback);
  assert_eq!(index["alertRoutes"]["10R1"]["feedVersionId"],"10");
  assert_eq!(index["incompleteLookupKeys"],json!([]));
  cache.observe_version(Version(11,Some(10)),2*CHECK_MS);
  assert!(cache.offline(&req).is_err());
  assert!(cache.covered.is_empty());
  assert!(cache.data.routes.is_empty());
  assert!(cache.data.candidates.is_empty());
  assert!(cache.data.calendars.is_empty());
  assert!(cache.data.stops.is_empty());
 }
 #[test]
 fn calendar_exceptions_override_weekdays_and_date_range(){
  let calendar=json!({"startDate":"2026-08-01","endDate":"2026-08-31","weekdays":[false,true,true,true,true,true,false],"exceptions":{"2026-08-18":2,"2026-08-22":1,"2026-09-01":1}});
  assert!(service_runs(&calendar,"2026-08-17"));
  assert!(!service_runs(&calendar,"2026-08-18"));
  assert!(service_runs(&calendar,"2026-08-22"));
  assert!(!service_runs(&calendar,"2026-08-23"));
  assert!(service_runs(&calendar,"2026-09-01"));
  assert!(!service_runs(&calendar,"2026-09-02"));
 }
}
