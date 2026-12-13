//! Native implementation of the production in-memory matching contract.
use chrono::{NaiveDate,Duration,TimeZone,LocalResult};
use chrono_tz::Europe::Madrid;
use serde::{Deserialize,Serialize};
use std::collections::{HashMap,HashSet};
use serde_json::{Value,json};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Fixture{candidates:Vec<Candidate>,#[serde(default)] incomplete_lookup_keys:HashSet<String>,#[serde(default)] known_national_trip_ids:HashSet<String>,#[serde(default)] queries:Vec<Query>,#[serde(default)] instants:Vec<(String,i64)>}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Candidate{fixture_id:String,version_position:Version,trip_id:String,route_id:String,first_time_seconds:Option<i64>,service_dates:Option<Vec<String>>,stops:Vec<Stop>}
#[derive(Deserialize,PartialEq,Clone,Copy)]
#[serde(rename_all="lowercase")]
enum Version{Active,Previous}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Stop{stop_sequence:i64,stop_id:String,arrival_seconds:Option<i64>}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Descriptor{trip_id:Option<String>,route_id:Option<String>,start_time:Option<String>,start_date:Option<String>}
#[derive(Deserialize,Default)]
#[serde(rename_all="camelCase")]
struct Hint{stop_sequence:Option<i64>,stop_id:Option<String>,arrival_time:Option<i64>}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Query{descriptor:Descriptor,#[serde(default)]stops:Vec<Hint>,fallback_instant_seconds:Option<i64>}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct Matched<'a>{disposition:&'static str,#[serde(skip_serializing_if="Option::is_none")]candidate:Option<&'a str>,#[serde(skip_serializing_if="Option::is_none")]inferred_service_date:Option<&'a str>}
struct VersionMatch<'a>{result:Matched<'a>,distance:Option<i64>}
pub(crate) type Cache=HashMap<(String,i64),i64>;
fn parse_time(s:&str)->Option<i64>{
 let parts:Vec<_>=s.split(':').collect();
 if parts.len()!=3||!(1..=2).contains(&parts[0].len())||parts[1].len()!=2||parts[2].len()!=2||!parts.iter().all(|p|p.bytes().all(|c|c.is_ascii_digit())){return None}
 let h=parts[0].parse::<i64>().ok()?;let m=parts[1].parse::<i64>().ok()?;let s=parts[2].parse::<i64>().ok()?;
 (m<60&&s<60).then_some(h*3600+m*60+s)
}
fn date(s:&str)->Option<String>{
 (s.len()==8&&s.bytes().all(|c|c.is_ascii_digit())).then(||format!("{}-{}-{}",&s[..4],&s[4..6],&s[6..]))
}
pub fn service_instant(day:&str,seconds:i64,cache:&mut Cache)->Result<i64>{
 let key=(day.to_owned(),seconds);
 if let Some(v)=cache.get(&key){return Ok(*v)}
 let d=NaiveDate::parse_from_str(day,"%Y-%m-%d")?;
 let local=d.and_hms_opt(0,0,0).ok_or("midnight")?.checked_add_signed(Duration::seconds(seconds)).ok_or("overflow")?;
 let v=match Madrid.from_local_datetime(&local){
  LocalResult::Single(t)=>t.timestamp(),
  LocalResult::Ambiguous(a,b)=>a.timestamp().max(b.timestamp()),
  LocalResult::None=>{
   // Europe/Madrid's modern DST gap is one hour. Reject dates outside this
   // policy rather than silently selecting an arbitrary offset.
   Madrid.from_local_datetime(&(local+Duration::hours(1))).single().ok_or("unresolved Madrid time")?.timestamp()
  }
 };
 cache.insert(key,v);Ok(v)
}
fn resolve<'a>(c:&'a Candidate,h:&Hint)->(Option<&'a Stop>,bool){
 if let Some(seq)=h.stop_sequence{
  return (c.stops.iter().find(|s|s.stop_sequence==seq&&h.stop_id.as_ref().map_or(true,|id|id==&s.stop_id)),false)
 }
 let Some(id)=&h.stop_id else{return(None,false)};
 let mut matches=c.stops.iter().filter(|s|&s.stop_id==id);
 let first=matches.next();if matches.next().is_some(){(None,true)}else{(first,false)}
}
fn hints_match(c:&Candidate,hints:&[Hint])->bool{
 hints.iter().all(|h|if let Some(seq)=h.stop_sequence{
   c.stops.iter().find(|s|s.stop_sequence==seq).is_some_and(|s|h.stop_id.as_ref().map_or(true,|id|id==&s.stop_id))
 }else if let Some(id)=&h.stop_id{c.stops.iter().any(|s|&s.stop_id==id)}else{true})
}
fn temporal<'a>(c:&'a Candidate,q:&Query,cache:&mut Cache)->Result<Option<(Option<i64>,Option<&'a str>)>>{
 if let Some(d)=q.descriptor.start_date.as_deref().and_then(date){
  return Ok(c.service_dates.as_ref().map_or(true,|ds|ds.contains(&d)).then_some((Some(0),None)))
 }
 let Some(dates)=&c.service_dates else{return Ok(Some((None,None)))};
 if dates.is_empty(){return Ok(None)}
 let mut anchors:Vec<(i64,i64)>=q.stops.iter().filter_map(|h|Some((h.arrival_time?,resolve(c,h).0?.arrival_seconds?))).collect();
 if anchors.is_empty()&&q.fallback_instant_seconds.is_none(){return Ok(Some((None,None)))}
 if anchors.is_empty(){if let(Some(i),Some(s))=(q.fallback_instant_seconds,c.first_time_seconds){anchors.push((i,s));}}
 if anchors.is_empty(){return Ok(None)}
 let mut scores=Vec::with_capacity(dates.len());
 for d in dates{
  let mut best=i64::MAX;
  for &(instant,scheduled) in &anchors{best=best.min((instant-service_instant(d,scheduled,cache)?).abs());}
  scores.push((best,d.as_str()));
 }
 scores.sort_unstable();
 let Some(&(distance,day))=scores.first()else{return Ok(None)};
 if distance>64800||scores.get(1).is_some_and(|s|s.0==distance){return Ok(None)}
 Ok(Some((Some(distance),Some(day))))
}
pub(crate) struct Index<'a>{f:&'a Fixture,exact:HashMap<&'a str,Vec<usize>>,fallback:HashMap<(&'a str,i64),Vec<usize>>}
impl<'a> Index<'a>{
 pub(crate) fn new(f:&'a Fixture)->Self{
  let(mut exact,mut fallback):(HashMap<&str,Vec<usize>>,HashMap<(&str,i64),Vec<usize>>)= (HashMap::new(),HashMap::new());
  for(i,c)in f.candidates.iter().enumerate(){exact.entry(&c.trip_id).or_default().push(i);if let Some(s)=c.first_time_seconds{fallback.entry((&c.route_id,s)).or_default().push(i);}}
  Self{f,exact,fallback}
 }
 fn evaluate(&self,ids:&[usize],version:Version,q:&Query,cache:&mut Cache,fallback:bool)->Result<Option<VersionMatch<'a>>>{
  let mut found=None;
  for i in ids{
   let c=&self.f.candidates[*i];
   if c.version_position!=version||(fallback&&!hints_match(c,&q.stops)){continue}
   if let Some((distance,inferred))=temporal(c,q,cache)?{
    if found.is_some(){return Ok(Some(VersionMatch{result:Matched{disposition:"ambiguous",candidate:None,inferred_service_date:None},distance:None}))}
    let disposition=match(version,fallback){(Version::Active,false)=>"active-exact-trip",(Version::Previous,false)=>"previous-exact-trip",(Version::Active,true)=>"active-unique-fallback",(Version::Previous,true)=>"previous-unique-fallback"};
    found=Some(VersionMatch{result:Matched{disposition,candidate:Some(&c.fixture_id),inferred_service_date:inferred},distance});
   }
  }
  Ok(found)
 }
 fn within(&self,version:Version,q:&Query,cache:&mut Cache)->Result<Option<VersionMatch<'a>>>{
  if let Some(ids)=q.descriptor.trip_id.as_deref().and_then(|id|self.exact.get(id)){
   if let Some(r)=self.evaluate(ids,version,q,cache,false)?{return Ok(Some(r))}
  }
  if let(Some(route),Some(s))=(q.descriptor.route_id.as_deref(),q.descriptor.start_time.as_deref().and_then(parse_time)){
   if let Some(ids)=self.fallback.get(&(route,s)){return self.evaluate(ids,version,q,cache,true)}
  }
  Ok(None)
 }
 fn matching(&self,q:&Query,cache:&mut Cache)->Result<Matched<'a>>{
  let unresolved=|disposition|Matched{disposition,candidate:None,inferred_service_date:None};
  let d=&q.descriptor;
  if d.trip_id.as_ref().is_some_and(|id|self.f.incomplete_lookup_keys.contains(&json!(["trip",id]).to_string()))||
   d.route_id.as_ref().zip(d.start_time.as_deref().and_then(parse_time)).is_some_and(|(r,s)|self.f.incomplete_lookup_keys.contains(&json!(["fallback",r,s]).to_string())){return Ok(unresolved("unmatched"))}
  let active=self.within(Version::Active,q,cache)?;
  if active.as_ref().is_some_and(|x|x.result.disposition=="ambiguous"){return Ok(active.unwrap().result)}
  let previous=self.within(Version::Previous,q,cache)?;
  if let(Some(a),Some(p))=(&active,&previous){
   if p.distance.is_some_and(|d|a.distance.map_or(true,|ad|d<ad)){return Ok(previous.unwrap().result)}
  }
  if let Some(a)=active{return Ok(a.result)}
  if let Some(p)=previous{return Ok(p.result)}
  Ok(unresolved(if d.route_id.as_ref().is_some_and(|r|!r.starts_with("10"))||d.trip_id.as_ref().is_some_and(|id|self.f.known_national_trip_ids.contains(id)){"non-madrid"}else{"unmatched"}))
 }
}
pub fn run(f:&Value)->Result<Value>{
 let f:Fixture=serde_json::from_value(f.clone())?;
 let idx=Index::new(&f);let mut cache=Cache::new();
 let mut matches=Vec::new();
 for q in &f.queries{matches.push(idx.matching(q,&mut cache)?);}
 let instants=f.instants.iter().map(|(d,s)|service_instant(d,*s,&mut cache)).collect::<Result<Vec<_>>>()?;
 Ok(json!({"matches":matches,"instants":instants}))
}

impl<'a> Index<'a>{
 pub(crate) fn match_json(&self,descriptor:&Value,stops:&[Value],fallback:Option<i64>,cache:&mut Cache)->Result<(&'static str,Option<&'a str>,Option<&'a str>)>{
  let q:Query=serde_json::from_value(json!({"descriptor":descriptor,"stops":stops,"fallbackInstantSeconds":fallback}))?;
  let r=self.matching(&q,cache)?;
  Ok((r.disposition,r.candidate,r.inferred_service_date))
 }
}
