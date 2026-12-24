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
// Quality checks operate on absolute instants, including Madrid service times
// beyond 24:00. Never shift a prediction by a day or replace it with a guess.
const HALF_DAY: i64 = 12 * 3600;
const FAR_FUTURE: i64 = 20 * 3600;

fn arrival_issue(
    update: &Value, captured: i64, scheduled: i64,
) -> Option<(&'static str, Value)> {
    let delay = update["arrivalDelay"].as_i64();
    let arrival = update["arrivalTime"].as_i64().or_else(|| delay.map(|d| scheduled + d))?;
    let lead = arrival - captured;
    let derived = arrival - scheduled;

    if lead > FAR_FUTURE {
        if let Some(provided) = delay {
            let discrepancy = provided - derived;
            if discrepancy.abs() > FAR_FUTURE {
                return Some(("quality.arrival_time_far_future", json!({
                    "arrivalLeadSeconds": lead, "derivedDelaySeconds": derived,
                    "providedDelaySeconds": provided, "discrepancySeconds": discrepancy
                })));
            }
        }
    }

    // Long notice alone is legitimate. Reject the two-clock day wrap
    // (captured far before schedule and ETA almost a day beyond capture),
    // or an arrival far earlier than the scheduled call itself.
    // A delay alone supplies no independent calendar date. A consistent
    // time/delay pair also supports a genuine advance notice.
    let wrapped = update["arrivalTime"].is_number() && delay != Some(derived)
        && scheduled - captured > HALF_DAY && (lead - 86400).abs() <= 3600 && derived != 0;
    if derived < -HALF_DAY || wrapped || (update["arrivalTime"].is_number() && lead > FAR_FUTURE && derived > FAR_FUTURE) {
        return Some(("quality.arrival_day_mismatch", json!({
            "scheduledAt": scheduled, "arrivalTime": arrival, "arrivalLeadSeconds": lead,
            "derivedDelaySeconds": derived, "providedDelaySeconds": delay
        })));
    }
    None
}

fn quality_record(feed: &Value, captured: &str, e: &Value, c: &Value, stop: &Value,
                  reason: &str, fields: Value) -> Value {
    let mut invalid = invalid_entity(e, reason, fields, true);
    invalid["tripId"] = c["tripId"].clone();
    invalid["stopId"] = stop["stopId"].clone();
    q(feed, captured, invalid)
}

#[derive(Default)]
struct Admission {
    rejected: BTreeSet<String>,
}

impl Admission {
    // The raw normalization contract includes every matched candidate. Only
    // admitted operations go to the spool, live state and evidence ledger.
    fn apply(self, mut batch: Value) -> Value {
        if !self.rejected.is_empty() {
            batch["operations"].as_array_mut().expect("normalized operations").retain(|op| {
                !op["idempotencyKey"].as_str().is_some_and(|id| self.rejected.contains(id))
            });
        }
        batch
    }
}

fn trip_entity(admission:&mut Admission,feed:&Value,e:&Value,captured:&str,at:i64,idx:&Index<'_>,candidates:&HashMap<&str,&Value>,cache:&mut Cache)->Result<Normalized>{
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
  let mut reject = false;
  if !skipped {
   if let (Some(day), Some(seconds)) = (&date, stop["arrivalSeconds"].as_i64()) {
    let scheduled = matching::service_instant(day, seconds, cache)?;
    if let Some((reason, fields)) = arrival_issue(update, at, scheduled) {
     ops.push(quality_record(feed, captured, e, c, stop, reason, fields));
     reject = true;
    }
   }
  }
  let class=if skipped{"stop_skipped"}else{"reported_prediction"};
  let mut v=common(c,e,"trip_updates",captured,method,&date,source);
  v["evidenceKey"]=json!(format!("{b}:stop:{}:{class}",stop["stopSequence"]));
  for k in ["stopId","stopSequence","stationId"]{copy(&mut v,k,stop,k);}
  for k in ["arrivalDelay","arrivalTime"]{copy(&mut v,k,update,k);}
  v["stopRelationship"]=update["relationship"].clone();v["classification"]=json!(class);
  let candidate = evidence(v);
  if reject {
   admission.rejected.insert(s(&candidate["idempotencyKey"]).to_owned());
  }
  ops.push(candidate);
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
 let mut filtered=json!({"entityId":e["entityId"],"trip":e["trip"],"currentStatus":e["currentStatus"]});
 for k in ["vehicleId","timestamp","latitude","longitude","currentStopSequence","stopId"]{copy(&mut filtered,k,e,k);}
 if e["currentStatus"]=="STOPPED_AT" {
  if let (Some(day),Some(stop),Some(observed)) = (&date,stop,e["timestamp"].as_i64()) {
   if let Some(seconds) = stop["arrivalSeconds"].as_i64() {
    let scheduled = matching::service_instant(day, seconds, cache)?;
    // A replay can be captured on a different day from the source feed.
    // Require both clocks to contradict a future vehicle timestamp.
    let published = feed["headerTimestamp"].as_i64().unwrap_or(at);
    if scheduled - observed > HALF_DAY || observed - at.max(published) > HALF_DAY {
     let issue = quality_record(feed,captured,e,c,stop,"quality.presence_day_mismatch",
        json!({"scheduledAt":scheduled,"observedAt":observed,"stopSequence":stop["stopSequence"]}));
     return Ok(Normalized{ops:vec![issue],filtered:Some(filtered),disposition:method,invalid:false});
    }
   }
  }
 }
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
  // The decoder benchmark snapshots raw matches, including quarantined candidates.
  let batch=normalize_decoded(&mut Admission::default(),&feed,captured,at,&idx,&candidates,f)?;
  push_result(&mut out,json!({"ok":batch}),stream);
 }
 Ok(json!(out))
}

fn normalize_decoded(admission:&mut Admission,feed:&Value,captured:&str,at:i64,idx:&Index<'_>,candidates:&HashMap<&str,&Value>,f:&Value)->Result<Value>{
 let kind=s(&feed["feedKind"]);
  let(mut matched,mut non,mut unmatched,mut invalid)=(0,0,0,0);let(mut ops,mut filtered)=(Vec::new(),Vec::new());let mut cache=Cache::new();
  for e in arr(&feed["invalidEntities"]){
   invalid+=1;if e["routeId"].as_str().map_or(true,|r|r.starts_with("10")){ops.push(q(feed,captured,e.clone()));}else{non+=1;}
  }
  for e in arr(&feed["entities"]){
   let r=match s(&e["kind"]){
    "trip_update"=>trip_entity(admission,feed,e,captured,at,idx,candidates,&mut cache)?,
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
 let mut admission = Admission::default();
 let batch = normalize_decoded(&mut admission,feed,captured,chrono::DateTime::parse_from_rfc3339(captured)?.timestamp(),&idx,&candidates,index)?;
 Ok(admission.apply(batch))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CAPTURE: &str = "2026-12-22T03:08:40Z";
    const TRIP: &str = "1055M76852C7";
    fn at(value: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(value).unwrap().timestamp()
    }

    fn normalize(kind: &str, entity: Value, capture: &str) -> Value {
        normalize_published(kind, entity, capture, at(capture))
    }

    fn normalize_published(kind: &str, entity: Value, capture: &str, published: i64) -> Value {
        let index = json!({"candidates":[{
            "fixtureId":"c7","versionPosition":"active","tripId":TRIP,"routeId":"10C7",
            "firstTimeSeconds":65340,"serviceDates":["2026-12-22"],"feedVersionId":"1",
            "stops":[{"stopSequence":27,"stationId":"1","stopId":"A","arrivalSeconds":71820},
                     {"stopSequence":28,"stationId":"2","stopId":"70200","arrivalSeconds":72420}]
        }]});
        let feed = json!({"feedKind":kind,"headerTimestamp":published,"entities":[entity]});
        normalize_one(&feed, capture, &index).unwrap()
    }

    #[test]
    fn day_wrap_without_delay_is_archived_but_cannot_replace_a_prediction() {
        let eta = at("2026-12-23T03:09:00Z");
        let batch = normalize("trip_updates", json!({
            "kind":"trip_update","entityId":"tu","trip":{"tripId":TRIP,"scheduleRelationship":"SCHEDULED"},
            "stopUpdates":[
                {"stopSequence":27,"relationship":"SCHEDULED","arrivalTime":at("2026-12-22T18:59:00Z")},
                {"stopSequence":28,"relationship":"SCHEDULED","arrivalTime":eta}
            ]
        }), CAPTURE);
        assert_eq!(batch["filteredEntities"][0]["stopUpdates"][1]["arrivalTime"], eta);
        let ops = batch["operations"].as_array().unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(ops[0]["classification"], "reported_prediction");
        assert_eq!(ops[0]["stopSequence"], 27);
        assert_eq!(ops[1]["reasonCode"], "quality.arrival_day_mismatch");
        assert_eq!(ops[1]["diagnosticFields"]["derivedDelaySeconds"], 28920);
    }

    #[test]
    fn premature_terminal_presence_cannot_move_live_state_or_set_first_presence() {
        let vehicle = |time: i64| json!({"kind":"vehicle_position","entityId":"vp","trip":{"tripId":TRIP},
            "currentStatus":"STOPPED_AT","currentStopSequence":28,"timestamp":time});
        let early = normalize("vehicle_positions", vehicle(at(CAPTURE)-1), CAPTURE);
        assert_eq!(early["operations"].as_array().unwrap().len(), 1);
        assert_eq!(early["operations"][0]["reasonCode"], "quality.presence_day_mismatch");
        assert_eq!(early["filteredEntities"][0]["timestamp"], at(CAPTURE)-1);
        let later = "2026-12-22T19:11:00Z";
        let valid = normalize("vehicle_positions", vehicle(at(later)), later);
        assert_eq!(valid["operations"][0]["kind"], "vehicle_state");
        assert_eq!(valid["operations"][1]["classification"], "observed_presence");
    }

    #[test]
    fn vehicle_timestamp_must_be_future_relative_to_both_clocks() {
        let observed = at("2026-12-22T19:11:00Z");
        let vehicle = json!({"kind":"vehicle_position","entityId":"vp","trip":{"tripId":TRIP},
            "currentStatus":"STOPPED_AT","currentStopSequence":28,"timestamp":observed});
        let future = normalize("vehicle_positions", vehicle.clone(), CAPTURE);
        assert_eq!(future["operations"][0]["reasonCode"], "quality.presence_day_mismatch");
        let replay = normalize_published("vehicle_positions", vehicle, CAPTURE, observed);
        assert_eq!(replay["operations"][1]["classification"], "observed_presence");
    }

    #[test]
    fn real_delays_early_trains_and_advance_notices_are_not_day_wraps() {
        let scheduled = at("2026-12-22T19:07:00Z");
        for delay in [-360, 0, 7680] {
            let update = json!({"arrivalTime":scheduled + delay});
            assert!(arrival_issue(&update, scheduled + delay, scheduled).is_none());
        }
        assert!(arrival_issue(&json!({"arrivalTime":scheduled}), scheduled-86400, scheduled).is_none());
        let prior_capture = scheduled - 86400;
        assert!(arrival_issue(&json!({"arrivalDelay":30}), prior_capture, scheduled).is_none());
        assert!(arrival_issue(&json!({"arrivalTime":scheduled+30,"arrivalDelay":30}), prior_capture, scheduled).is_none());
        assert!(arrival_issue(&json!({"arrivalDelay":-86400}), scheduled, scheduled).is_some());
    }
}
