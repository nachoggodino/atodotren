//! Native normalization of the decoder/matcher contracts. Hashes retain the
//! existing JS canonical representation, including undefined object properties.
use crate::{decoder,matching::{self,Cache,Fixture,Index}};
use serde_json::{Value,json};
use sha2::{Sha256,Digest};
use std::{collections::{HashMap,BTreeSet},fs,path::Path};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
fn s(v:&Value)->&str{v.as_str().expect("expected string")}
fn arr(v:&Value)->&[Value]{v.as_array().map(Vec::as_slice).unwrap_or(&[])}
fn copy(to:&mut Value,key:&str,from:&Value,src:&str){if let Some(v)=from.get(src){to[key]=v.clone()}}
fn merge(to:&mut Value,from:&Value){for(k,v)in from.as_object().unwrap(){to[k]=v.clone();}}
pub(crate) fn canonical(v:&Value)->String{
 match v{
  Value::Object(o)=>format!("{{{}}}",o.iter().map(|(k,v)|format!("{}:{}",serde_json::to_string(k).unwrap(),canonical(v))).collect::<Vec<_>>().join(",")),
  Value::Array(a)=>format!("[{}]",a.iter().map(canonical).collect::<Vec<_>>().join(",")),
  Value::Number(n)=>if let Some(x)=n.as_i64(){x.to_string()}else if let Some(x)=n.as_u64(){x.to_string()}else{ryu_js::Buffer::new().format_finite(n.as_f64().unwrap()).to_owned()},
  _=>v.to_string()
 }
}
fn digest(c:&str)->String{format!("{:x}",Sha256::digest(c.as_bytes()))}
pub(crate) fn checksum(v:&Value)->String{digest(&canonical(v))}
fn semantic(v:&Value,required_keys:&[&str])->String{
 let keys:BTreeSet<_>=v.as_object().unwrap().keys().map(String::as_str).chain(required_keys.iter().copied()).collect();
 format!("{{{}}}",keys.into_iter().map(|k|format!("{}:{}",serde_json::to_string(k).unwrap(),v.get(k).map(canonical).unwrap_or_else(||"undefined".into()))).collect::<Vec<_>>().join(","))
}
fn evidence(mut op:Value)->Value{
 let hash=checksum(&json!({"evidenceKey":op["evidenceKey"],"arrivalTime":op["arrivalTime"],"arrivalDelay":op["arrivalDelay"],"tripRelationship":op["tripRelationship"],"stopRelationship":op["stopRelationship"],"classification":op["classification"]}));
 op["idempotencyKey"]=json!(checksum(&json!([op["evidenceKey"],hash,op["capturedAt"]])));
 op["evidenceChecksum"]=json!(hash);op
}
fn q(feed:&Value,captured:&str,invalid:Value)->Value{
 let mut identity=json!({"feedKind":feed["feedKind"],"headerTimestamp":feed["headerTimestamp"],"capturedAt":captured});
 merge(&mut identity,&invalid);
 let mut op=json!({"kind":"quarantine","idempotencyKey":checksum(&identity),"capturedAt":captured,"feedKind":feed["feedKind"],"feedHeaderTimestamp":feed["headerTimestamp"]});
 merge(&mut op,&invalid);op
}
fn invalid_entity(e:&Value,reason:&str,fields:Value,with_route:bool)->Value{
 let mut i=json!({"entityId":e["entityId"],"reasonCode":reason,"diagnosticFields":fields});
 copy(&mut i,"tripId",&e["trip"],"tripId");if with_route{copy(&mut i,"routeId",&e["trip"],"routeId");}i
}
fn resolve<'a>(c:&'a Value,h:&Value)->(Option<&'a Value>,bool){
 let stops=arr(&c["stops"]);
 if let Some(seq)=h.get("stopSequence"){return(stops.iter().find(|x|&x["stopSequence"]==seq&&h.get("stopId").map_or(true,|id|&x["stopId"]==id)),false)}
 let Some(id)=h.get("stopId")else{return(None,false)};
 let mut hits=stops.iter().filter(|x|&x["stopId"]==id);let first=hits.next();
 if hits.next().is_some(){(None,true)}else{(first,false)}
}
fn provided(d:&Value)->Option<String>{
 let v=d["startDate"].as_str()?;
 (v.len()==8&&v.bytes().all(|c|c.is_ascii_digit())).then(||format!("{}-{}-{}",&v[..4],&v[4..6],&v[6..]))
}
fn common(c:&Value,e:&Value,kind:&str,captured:&str,method:&str,date:&Option<String>,source:&str)->Value{
 let mut v=json!({"kind":"stop_evidence","capturedAt":captured,"feedKind":kind,"feedVersionId":c["feedVersionId"],"sourceTripId":c["tripId"],"startDateSource":source,"tripRelationship":e["trip"]["scheduleRelationship"],"matchingMethod":method,"matchingVersion":"madrid-v1"});
 if let Some(d)=date{v["serviceDate"]=json!(d);}
 copy(&mut v,"startTime",&e["trip"],"startTime");copy(&mut v,"sourceTimestamp",e,"timestamp");v
}
fn base(c:&Value,e:&Value,d:&Option<String>)->String{format!("{}:{}:{}:{}",s(&c["feedVersionId"]),s(&c["tripId"]),d.as_deref().unwrap_or("-"),e["trip"]["startTime"].as_str().unwrap_or("-"))}
struct Normalized{ops:Vec<Value>,filtered:Option<Value>,disposition:&'static str,invalid:bool}
fn none(disposition:&'static str)->Normalized{Normalized{ops:vec![],filtered:None,disposition,invalid:false}}
fn ambiguous(feed:&Value,e:&Value,captured:&str)->Normalized{Normalized{ops:vec![q(feed,captured,invalid_entity(e,"matching.ambiguous",json!({}),true))],filtered:None,disposition:"ambiguous",invalid:true}}
fn trip_entity(feed:&Value,e:&Value,captured:&str,at:i64,idx:&Index<'_>,candidates:&HashMap<&str,&Value>,cache:&mut Cache)->Result<Normalized>{
 let (method,cid,inferred)=idx.match_json(&e["trip"],arr(&e["stopUpdates"]),Some(e["timestamp"].as_i64().unwrap_or(at)),cache)?;
 let Some(cid)=cid else{return Ok(if method=="ambiguous"{ambiguous(feed,e,captured)}else{none(method)})};
 let c=candidates[cid];let explicit=provided(&e["trip"]);
 let source=if explicit.is_some(){"provided"}else if inferred.is_some(){"inferred"}else{"missing"};
 let date=explicit.or_else(||inferred.map(str::to_owned));let b=base(c,e,&date);
 let mut ops=Vec::new();let mut bad=false;
 if e["trip"]["scheduleRelationship"]=="CANCELED"{
  let mut v=common(c,e,"trip_updates",captured,method,&date,source);
  v["evidenceKey"]=json!(format!("{b}:trip-cancellation"));v["stopRelationship"]=json!("NOT_APPLICABLE");v["classification"]=json!("trip_cancellation");ops.push(evidence(v));
 }
 for update in arr(&e["stopUpdates"]){
  let (stop,ambiguity)=resolve(c,update);
  let Some(stop)=stop else{
   if ambiguity||update.get("stopSequence").is_some()||update.get("stopId").is_some(){
    bad=true;let mut fields=json!({});copy(&mut fields,"stopSequence",update,"stopSequence");
    let mut i=invalid_entity(e,if ambiguity{"matching.stop_ambiguous"}else{"matching.stop_unknown"},fields,true);
    i["tripId"]=c["tripId"].clone();copy(&mut i,"stopId",update,"stopId");ops.push(q(feed,captured,i));
   }continue
  };
  let skipped=update["relationship"]=="SKIPPED";
  if !skipped&&update.get("arrivalTime").is_none()&&update.get("arrivalDelay").is_none(){continue}
  if let(Some(d),Some(scheduled),Some(arrival),Some(delay))=(&date,stop["arrivalSeconds"].as_i64(),update["arrivalTime"].as_i64(),update["arrivalDelay"].as_i64()){
   let derived=arrival-matching::service_instant(d,scheduled,cache)?;let lead=arrival-at;let discrepancy=delay-derived;
   if lead>72000&&discrepancy.abs()>72000{
    let mut i=invalid_entity(e,"quality.arrival_time_far_future",json!({"arrivalLeadSeconds":lead,"derivedDelaySeconds":derived,"providedDelaySeconds":delay,"discrepancySeconds":discrepancy}),true);i["tripId"]=c["tripId"].clone();i["stopId"]=stop["stopId"].clone();ops.push(q(feed,captured,i));
   }
  }
  let class=if skipped{"stop_skipped"}else{"reported_prediction"};
  let mut v=common(c,e,"trip_updates",captured,method,&date,source);
  v["evidenceKey"]=json!(format!("{b}:stop:{}:{class}",stop["stopSequence"]));
  for k in ["stopId","stopSequence","stationId"]{copy(&mut v,k,stop,k);}
  for k in ["arrivalDelay","arrivalTime"]{copy(&mut v,k,update,k);}
  v["stopRelationship"]=update["relationship"].clone();v["classification"]=json!(class);ops.push(evidence(v));
 }
 let mut filtered=json!({"entityId":e["entityId"],"trip":e["trip"],"stopUpdates":e["stopUpdates"]});copy(&mut filtered,"timestamp",e,"timestamp");
 Ok(Normalized{ops,filtered:Some(filtered),disposition:method,invalid:bad})
}
fn vehicle_entity(feed:&Value,e:&Value,captured:&str,at:i64,idx:&Index<'_>,candidates:&HashMap<&str,&Value>,cache:&mut Cache)->Result<Normalized>{
 let mut hint=json!({});copy(&mut hint,"stopSequence",e,"currentStopSequence");copy(&mut hint,"stopId",e,"stopId");
 let (method,cid,inferred)=idx.match_json(&e["trip"],std::slice::from_ref(&hint),Some(e["timestamp"].as_i64().unwrap_or(at)),cache)?;
 let Some(cid)=cid else{return Ok(if method=="ambiguous"{ambiguous(feed,e,captured)}else{none(method)})};
 let c=candidates[cid];let (stop,amb)=resolve(c,&hint);
 if amb{
  let mut i=json!({"entityId":e["entityId"],"tripId":c["tripId"],"reasonCode":"matching.stop_ambiguous","diagnosticFields":{}});copy(&mut i,"stopId",e,"stopId");
  return Ok(Normalized{ops:vec![q(feed,captured,i)],filtered:None,disposition:"ambiguous",invalid:true})
 }
 let explicit=provided(&e["trip"]);
 // Vehicle date resolution prefers the matched inference. If no dates
 // were known, retain missing; if temporal matching used first departure,
 // it is the same existing TS match contract.
 let source=if explicit.is_some(){"provided"}else if inferred.is_some(){"inferred"}else{"missing"};
 let date=explicit.or_else(||inferred.map(str::to_owned));let b=base(c,e,&date);
 let state_key=format!("{b}:vehicle:{}",e["vehicleId"].as_str().unwrap_or(s(&e["entityId"])));
 let projection=if e.get("latitude").is_some(){"raw_position"}else if e.get("currentStopSequence").is_some(){"stop_sequence"}else if e.get("stopId").is_some(){"stop_id"}else{"none"};
 let mut sem=json!({"stateKey":state_key,"currentStatus":e["currentStatus"],"feedHeaderTimestamp":feed["headerTimestamp"]});
 for k in ["latitude","longitude","bearing","speed"]{copy(&mut sem,k,e,k);}
 if let Some(stop)=stop{
  copy(&mut sem,"currentStopSequence",stop,"stopSequence");copy(&mut sem,"currentStopId",stop,"stopId");
  // The label belongs only to the uniquely matched current/approaching stop.
  // Missing assignments must clear the prior value; never propagate to other stops.
  copy(&mut sem,"reportedPlatformCode",e,"reportedPlatformCode");
 }
 else{copy(&mut sem,"currentStopSequence",e,"currentStopSequence");copy(&mut sem,"currentStopId",e,"stopId");}
 copy(&mut sem,"vehicleTimestamp",e,"timestamp");
 let canonical_sem=semantic(&sem,&["latitude","longitude","bearing","speed","currentStopSequence","currentStopId","vehicleTimestamp"]);
 let mut state=json!({"kind":"vehicle_state","idempotencyKey":digest(&format!("[{},{}]",canonical_sem,canonical(&json!(captured)))),"capturedAt":captured,"sourceTripId":c["tripId"],"feedVersionId":c["feedVersionId"],"entityId":e["entityId"],"projectionInput":projection,"contentChecksum":digest(&canonical_sem)});
 merge(&mut state,&sem);
 if let Some(d)=&date{state["serviceDate"]=json!(d);}
 copy(&mut state,"startTime",&e["trip"],"startTime");
 for k in ["lineId","branchId","servicePatternId","shapeId"]{copy(&mut state,k,c,k);}
 copy(&mut state,"vehicleId",e,"vehicleId");
 if let Some(stop)=stop{copy(&mut state,"currentStationId",stop,"stationId");}
 if projection!="none"{state["projectionConfidence"]=json!(match projection{"raw_position"=>0.5,"stop_sequence"=>0.8,_=>0.6});}
 let mut ops=vec![state];
 if e["currentStatus"]=="STOPPED_AT"&&e.get("timestamp").is_some(){
  if let Some(stop)=stop{
   let mut v=common(c,e,"vehicle_positions",captured,method,&date,source);
   v["evidenceKey"]=json!(format!("{b}:stop:{}:observed-presence",stop["stopSequence"]));
   for k in ["stopId","stopSequence","stationId"]{copy(&mut v,k,stop,k);}
   v["stopRelationship"]=json!("STOPPED_AT");v["classification"]=json!("observed_presence");ops.push(evidence(v));
  }
 }
 let mut filtered=json!({"entityId":e["entityId"],"trip":e["trip"],"currentStatus":e["currentStatus"]});
 for k in ["vehicleId","timestamp","latitude","longitude","currentStopSequence","stopId"]{copy(&mut filtered,k,e,k);}
 Ok(Normalized{ops,filtered:Some(filtered),disposition:method,invalid:false})
}
fn alert_entity(feed:&Value,e:&Value,captured:&str,idx:&Index<'_>,candidates:&HashMap<&str,&Value>,f:&Value,cache:&mut Cache)->Result<Normalized>{
 let mut targets=Vec::new();
 for(order,t)in arr(&e["targets"]).iter().enumerate(){
  let route=t["routeId"].as_str().and_then(|id|f["alertRoutes"].get(id));
  let stop=t["stopId"].as_str().and_then(|id|f["alertStops"].get(id));
  let trip=if t.get("trip").is_some(){idx.match_json(&t["trip"],&[],None,cache)?.1.map(|id|candidates[id])}else{None};
  if(t.get("routeId").is_some()&&route.is_none())||(t.get("stopId").is_some()&&stop.is_none())||(t.get("trip").is_some()&&trip.is_none()){continue}
  let version=trip.or(route).or(stop).and_then(|x|x.get("feedVersionId"));
  let Some(version)=version else{continue};
  let mut target=json!({"order":order,"feedVersionId":version});
  copy(&mut target,"routeId",t,"routeId");copy(&mut target,"stopId",t,"stopId");
  if let Some(r)=route{copy(&mut target,"lineId",r,"lineId");}
  if let Some(x)=stop{copy(&mut target,"stationId",x,"stationId");}
  if let Some(x)=trip{copy(&mut target,"tripId",x,"tripId");}
  targets.push(target);
 }
 if targets.is_empty(){return Ok(none("non-madrid"))}
 let mut sem=json!({"targets":targets});
 for k in ["activePeriods","cause","effect","headerText","descriptionText","url"]{copy(&mut sem,k,e,k);}
 let checksum= digest(&semantic(&sem,&["url"]));
 let mut op=json!({"kind":"service_alert","idempotencyKey":crate::normalizer::checksum(&json!([e["entityId"],checksum])),"sourceAlertId":e["entityId"],"feedHeaderTimestamp":feed["headerTimestamp"],"capturedAt":captured,"contentChecksum":checksum});
 merge(&mut op,&sem);
 let mut filtered=json!({"entityId":e["entityId"]});merge(&mut filtered,&sem);
 Ok(Normalized{ops:vec![op],filtered:Some(filtered),disposition:"active-exact-trip",invalid:false})
}
pub fn run(f:&Value,path:&str)->Result<Value>{run_mode(f,path,false)}
pub fn run_stream(f:&Value,path:&str)->Result<Value>{run_mode(f,path,true)}
fn push_result(out:&mut Vec<Value>,v:Value,stream:bool){out.push(if stream{json!(checksum(&v))}else{v});}
fn run_mode(f:&Value,path:&str,stream:bool)->Result<Value>{
 let fixture:Fixture=serde_json::from_value(f.clone())?;let idx=Index::new(&fixture);
 let candidates:HashMap<&str,&Value>=arr(&f["candidates"]).iter().map(|c|(s(&c["fixtureId"]),c)).collect();
 let mut out=Vec::new();let dir=Path::new(path).parent().unwrap();
 for spec in arr(&f["feeds"]){
  let kind=s(&spec["kind"]);let captured=s(&spec["capturedAt"]);let at=chrono::DateTime::parse_from_rfc3339(captured)?.timestamp();
  let bytes=fs::read(dir.join(s(&spec["file"])))?;
  let feed=match decoder::decode(&bytes,kind){Ok(v)=>v,Err(code)=>{push_result(&mut out,json!({"error":code}),stream);continue}};
  let batch=normalize_decoded(&feed,captured,at,&idx,&candidates,f)?;
  push_result(&mut out,json!({"ok":batch}),stream);
 }
 Ok(json!(out))
}

fn normalize_decoded(feed:&Value,captured:&str,at:i64,idx:&Index<'_>,candidates:&HashMap<&str,&Value>,f:&Value)->Result<Value>{
 let kind=s(&feed["feedKind"]);
  let(mut matched,mut non,mut unmatched,mut invalid)=(0,0,0,0);let(mut ops,mut filtered)=(Vec::new(),Vec::new());let mut cache=Cache::new();
  for e in arr(&feed["invalidEntities"]){
   invalid+=1;if e["routeId"].as_str().map_or(true,|r|r.starts_with("10")){ops.push(q(feed,captured,e.clone()));}else{non+=1;}
  }
  for e in arr(&feed["entities"]){
   let r=match s(&e["kind"]){
    "trip_update"=>trip_entity(feed,e,captured,at,idx,candidates,&mut cache)?,
    "vehicle_position"=>vehicle_entity(feed,e,captured,at,idx,candidates,&mut cache)?,
    "alert"=>alert_entity(feed,e,captured,idx,candidates,f,&mut cache)?,
    _=>return Err("unknown decoded entity".into())
   };
   if r.disposition=="non-madrid"{non+=1}else if r.disposition=="unmatched"{unmatched+=1}else if r.disposition=="ambiguous"||r.invalid{invalid+=1}else{matched+=1}
   ops.extend(r.ops);if let Some(e)=r.filtered{filtered.push(e)}
  }
  Ok(json!({"feedKind":kind,"capturedAt":captured,"headerTimestamp":feed["headerTimestamp"],"operations":ops,"filteredEntities":filtered,"matchedMadridCount":matched,"nonMadridCount":non,"unmatchedCount":unmatched,"invalidCount":invalid}))
}
pub fn normalize_one(feed:&Value,captured:&str,index:&Value)->Result<Value>{
 let fixture:Fixture=serde_json::from_value(index.clone())?;let idx=Index::new(&fixture);
 let candidates:HashMap<&str,&Value>=arr(&index["candidates"]).iter().map(|c|(s(&c["fixtureId"]),c)).collect();
 normalize_decoded(feed,captured,chrono::DateTime::parse_from_rfc3339(captured)?.timestamp(),&idx,&candidates,index)
}
