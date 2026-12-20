//! GTFS-Realtime decoder port; wire model contains the fields consumed by decoder.ts.
use prost::Message;
use serde_json::{Value,json};
use std::{fs,path::Path};
const MAX_SAFE:u64=9_007_199_254_740_991;
#[derive(Clone,PartialEq,Message)]
struct Feed{#[prost(message,optional,tag="1")]header:Option<Header>,#[prost(message,repeated,tag="2")]entity:Vec<Entity>}
#[derive(Clone,PartialEq,Message)]
struct Header{#[prost(string,optional,tag="1")]version:Option<String>,#[prost(int32,optional,tag="2")]incrementality:Option<i32>,#[prost(uint64,optional,tag="3")]timestamp:Option<u64>}
#[derive(Clone,PartialEq,Message)]
struct Entity{
 #[prost(string,optional,tag="1")]id:Option<String>,
 #[prost(bool,optional,tag="2")]deleted:Option<bool>,
 #[prost(message,optional,tag="3")]trip:Option<TripUpdate>,
 #[prost(message,optional,tag="4")]vehicle:Option<Vehicle>,
 #[prost(message,optional,tag="5")]alert:Option<Alert>,
 #[prost(bytes,optional,tag="6")]shape:Option<Vec<u8>>,
 #[prost(bytes,optional,tag="7")]stop:Option<Vec<u8>>,
 #[prost(bytes,optional,tag="8")]modifications:Option<Vec<u8>>,
}
#[derive(Clone,PartialEq,Message)]
struct Trip{
 #[prost(string,optional,tag="1")]id:Option<String>,
 #[prost(string,optional,tag="2")]start:Option<String>,
 #[prost(string,optional,tag="3")]date:Option<String>,
 #[prost(int32,optional,tag="4")]relationship:Option<i32>,
 #[prost(string,optional,tag="5")]route:Option<String>,
}
#[derive(Clone,PartialEq,Message)]
struct TripUpdate{
 #[prost(message,optional,tag="1")]trip:Option<Trip>,
 #[prost(message,repeated,tag="2")]stops:Vec<StopUpdate>,
 #[prost(uint64,optional,tag="4")]timestamp:Option<u64>,
}
#[derive(Clone,PartialEq,Message)]
struct StopUpdate{
 #[prost(uint32,optional,tag="1")]sequence:Option<u32>,
 #[prost(message,optional,tag="2")]arrival:Option<Event>,
 #[prost(string,optional,tag="4")]id:Option<String>,
 #[prost(int32,optional,tag="5")]relationship:Option<i32>,
}
#[derive(Clone,PartialEq,Message)]
struct Event{#[prost(int32,optional,tag="1")]delay:Option<i32>,#[prost(int64,optional,tag="2")]time:Option<i64>}
#[derive(Clone,PartialEq,Message)]
struct Vehicle{
 #[prost(message,optional,tag="1")]trip:Option<Trip>,
 #[prost(message,optional,tag="2")]position:Option<Position>,
 #[prost(uint32,optional,tag="3")]sequence:Option<u32>,
 #[prost(int32,optional,tag="4")]status:Option<i32>,
 #[prost(uint64,optional,tag="5")]timestamp:Option<u64>,
 #[prost(string,optional,tag="7")]stop_id:Option<String>,
 #[prost(message,optional,tag="8")]vehicle:Option<VehicleId>,
}
#[derive(Clone,PartialEq,Message)]
struct Position{
 #[prost(float,optional,tag="1")]latitude:Option<f32>,
 #[prost(float,optional,tag="2")]longitude:Option<f32>,
 #[prost(float,optional,tag="3")]bearing:Option<f32>,
 #[prost(float,optional,tag="5")]speed:Option<f32>,
}
#[derive(Clone,PartialEq,Message)]
struct VehicleId{#[prost(string,optional,tag="1")]id:Option<String>,#[prost(string,optional,tag="2")]label:Option<String>}
#[derive(Clone,PartialEq,Message)]
struct Alert{
 #[prost(message,repeated,tag="1")]periods:Vec<Period>,
 #[prost(message,repeated,tag="5")]targets:Vec<Target>,
 #[prost(int32,optional,tag="6")]cause:Option<i32>,
 #[prost(int32,optional,tag="7")]effect:Option<i32>,
 #[prost(message,optional,tag="8")]url:Option<Translated>,
 #[prost(message,optional,tag="10")]header:Option<Translated>,
 #[prost(message,optional,tag="11")]description:Option<Translated>,
}
#[derive(Clone,PartialEq,Message)]
struct Period{#[prost(uint64,optional,tag="1")]start:Option<u64>,#[prost(uint64,optional,tag="2")]end:Option<u64>}
#[derive(Clone,PartialEq,Message)]
struct Target{
 #[prost(string,optional,tag="2")]route:Option<String>,
 #[prost(message,optional,tag="4")]trip:Option<Trip>,
 #[prost(string,optional,tag="5")]stop:Option<String>,
}
#[derive(Clone,PartialEq,Message)]
struct Translated{#[prost(message,repeated,tag="1")]translations:Vec<Translation>}
#[derive(Clone,PartialEq,Message)]
struct Translation{#[prost(string,optional,tag="1")]text:Option<String>,#[prost(string,optional,tag="2")]language:Option<String>}
fn valid(s:&Option<String>)->Option<&str>{s.as_deref().map(str::trim).filter(|s|!s.is_empty())}
fn put<T:serde::Serialize>(v:&mut Value,key:&str,x:Option<T>){if let Some(x)=x{v[key]=json!(x);}}
fn safe(x:Option<u64>)->Option<u64>{x.filter(|n|*n<=MAX_SAFE)}
fn safe_signed(x:Option<i64>)->Option<i64>{x.filter(|n|*n>=0&&(*n as u64)<=MAX_SAFE)}
fn name(v:Option<i32>,table:&[&str],default:&'static str)->String{
 v.and_then(|n|usize::try_from(n).ok()).and_then(|n|table.get(n)).filter(|n|!n.is_empty()).unwrap_or(&default).to_string()
}
fn descriptor(t:&Trip)->Value{
 let mut v=json!({"scheduleRelationship":name(t.relationship,&["SCHEDULED","ADDED","UNSCHEDULED","CANCELED","","REPLACEMENT","DUPLICATED","DELETED","NEW"],"SCHEDULED")});
 put(&mut v,"tripId",valid(&t.id));put(&mut v,"routeId",valid(&t.route));put(&mut v,"startTime",valid(&t.start));put(&mut v,"startDate",valid(&t.date));v
}
fn invalid(id:Option<&str>,reason:&str,fields:Value)->Value{
 let mut v=json!({"reasonCode":reason,"diagnosticFields":fields});put(&mut v,"entityId",id);v
}
fn insufficient(id:&str,t:&Trip)->Option<Value>{
 if valid(&t.id).is_none()&&(valid(&t.route).is_none()||valid(&t.start).is_none()){
  let mut v=invalid(Some(id),"entity.trip_identity_insufficient",json!({"hasStartDate":valid(&t.date).is_some(),"hasStartTime":valid(&t.start).is_some()}));
  put(&mut v,"routeId",valid(&t.route));Some(v)
 }else{None}
}
fn decode_trip(id:&str,u:&TripUpdate)->Result<Value,Value>{
 let t=u.trip.as_ref().ok_or_else(||invalid(Some(id),"entity.trip_descriptor_missing",json!({})))?;
 if let Some(v)=insufficient(id,t){return Err(v)}
 let mut stops=Vec::new();
 for s in &u.stops{
  if s.sequence.is_none()&&valid(&s.id).is_none(){
   let mut v=invalid(Some(id),"entity.stop_identity_missing",json!({}));put(&mut v,"tripId",valid(&t.id));put(&mut v,"routeId",valid(&t.route));return Err(v)
  }
  let mut v=json!({"relationship":name(s.relationship,&["SCHEDULED","SKIPPED","NO_DATA","UNSCHEDULED"],"SCHEDULED")});
  put(&mut v,"stopSequence",s.sequence);put(&mut v,"stopId",valid(&s.id));
  if let Some(a)=&s.arrival{put(&mut v,"arrivalTime",safe_signed(a.time));put(&mut v,"arrivalDelay",a.delay);}
  stops.push(v);
 }
 let mut v=json!({"kind":"trip_update","entityId":id,"trip":descriptor(t),"stopUpdates":stops});put(&mut v,"timestamp",safe(u.timestamp));Ok(v)
}
// Renfe documents the assigned platform as the final -PLATF.(...) in
// VehicleDescriptor.label. Only accept a single bounded, unambiguous code.
fn renfe_platform(label:&str)->Option<&str>{
 let (prefix,suffix)=label.rsplit_once("-PLATF.(")?;
 if prefix.is_empty()||prefix.contains("-PLATF.("){return None}
 let code=suffix.strip_suffix(')')?;
 let digits=code.bytes().take_while(u8::is_ascii_digit).count();
 let remainder=&code.as_bytes()[digits..];
 (digits>0&&digits<=3&&(remainder.is_empty()||(remainder.len()==1&&remainder[0].is_ascii_alphabetic()))).then_some(code)
}
fn decode_vehicle(id:&str,u:&Vehicle)->Result<Value,Value>{
 let t=u.trip.as_ref().ok_or_else(||invalid(Some(id),"entity.trip_descriptor_missing",json!({})))?;
 if let Some(v)=insufficient(id,t){return Err(v)}
 let mut v=json!({"kind":"vehicle_position","entityId":id,"trip":descriptor(t),"currentStatus":name(u.status,&["INCOMING_AT","STOPPED_AT","IN_TRANSIT_TO"],"IN_TRANSIT_TO")});
 put(&mut v,"vehicleId",u.vehicle.as_ref().and_then(|x|valid(&x.id)));put(&mut v,"timestamp",safe(u.timestamp));
 put(&mut v,"reportedPlatformCode",u.vehicle.as_ref().and_then(|x|valid(&x.label)).and_then(renfe_platform));
 if let Some(p)=&u.position{
  if p.latitude.is_some()!=p.longitude.is_some(){
   let mut e=invalid(Some(id),"entity.position_incomplete",json!({}));put(&mut e,"tripId",valid(&t.id));return Err(e)
  }
  put(&mut v,"latitude",p.latitude.map(f64::from));put(&mut v,"longitude",p.longitude.map(f64::from));
  put(&mut v,"bearing",Some(f64::from(p.bearing.unwrap_or(0.0))));put(&mut v,"speed",Some(f64::from(p.speed.unwrap_or(0.0))));
 }
 put(&mut v,"currentStopSequence",u.sequence);put(&mut v,"stopId",valid(&u.stop_id));Ok(v)
}
fn translated(t:&Option<Translated>)->&str{
 t.as_ref().and_then(|v|v.translations.iter().find(|item|{
  let lang=item.language.as_deref().unwrap_or("").to_ascii_lowercase();lang=="es"||lang.starts_with("es-")
 }).or_else(||v.translations.first())).and_then(|v|v.text.as_deref()).unwrap_or("").trim()
}
fn decode_alert(id:&str,a:&Alert)->Result<Value,Value>{
 let header=translated(&a.header);let description=translated(&a.description);
 if header.is_empty()&&description.is_empty(){return Err(invalid(Some(id),"entity.alert_text_missing",json!({})))}
 let periods:Vec<_>=a.periods.iter().map(|p|{let mut v=json!({});put(&mut v,"start",safe(p.start));put(&mut v,"end",safe(p.end));v}).collect();
 let targets:Vec<_>=a.targets.iter().map(|t|{let mut v=json!({});put(&mut v,"routeId",valid(&t.route));put(&mut v,"stopId",valid(&t.stop));put(&mut v,"trip",t.trip.as_ref().map(descriptor));v}).collect();
 let mut v=json!({"kind":"alert","entityId":id,"activePeriods":periods,"targets":targets,
  "cause":name(a.cause,&["","UNKNOWN_CAUSE","OTHER_CAUSE","TECHNICAL_PROBLEM","STRIKE","DEMONSTRATION","ACCIDENT","HOLIDAY","WEATHER","MAINTENANCE","CONSTRUCTION","POLICE_ACTIVITY","MEDICAL_EMERGENCY"],"UNKNOWN_CAUSE"),
  "effect":name(a.effect,&["","NO_SERVICE","REDUCED_SERVICE","SIGNIFICANT_DELAYS","DETOUR","ADDITIONAL_SERVICE","MODIFIED_SERVICE","OTHER_EFFECT","UNKNOWN_EFFECT","STOP_MOVED","NO_EFFECT","ACCESSIBILITY_ISSUE"],"UNKNOWN_EFFECT"),
  "headerText":header,"descriptionText":description});
 let url=translated(&a.url);if !url.is_empty(){put(&mut v,"url",Some(url));}Ok(v)
}
fn has_missing_required(f:&Feed)->bool{
 // Protobuf-js validates these required fields during wire decode, even on an
 // entity whose payload does not match the requested feed type.
 f.header.as_ref().map_or(true,|h|h.version.is_none())||f.entity.iter().any(|e|
  e.id.is_none()||e.trip.as_ref().is_some_and(|u|u.trip.is_none())||
  e.vehicle.as_ref().and_then(|u|u.position.as_ref()).is_some_and(|p|p.latitude.is_none()||p.longitude.is_none())||
  e.alert.as_ref().is_some_and(|a|[&a.header,&a.description,&a.url].iter().any(|t|t.as_ref().is_some_and(|t|t.translations.iter().any(|x|x.text.is_none())))))
}
pub fn decode(bytes:&[u8],kind:&str)->Result<Value,&'static str>{
 let f=Feed::decode(bytes).map_err(|_|"invalid_protobuf")?;
 if has_missing_required(&f){return Err("invalid_protobuf")}
 let h=f.header.as_ref().unwrap();
 let stamp=safe(h.timestamp).ok_or("invalid_header")?;
 if valid(&h.version).is_none(){return Err("invalid_header")}
 if h.incrementality==Some(1){return Err("differential_unsupported")}
 let mut entities=Vec::new();let mut invalids=Vec::new();
 for e in &f.entity{
  let id=valid(&e.id);let count=[e.trip.is_some(),e.vehicle.is_some(),e.alert.is_some(),e.shape.is_some(),e.stop.is_some(),e.modifications.is_some()].iter().filter(|x|**x).count();
  if id.is_none()||e.deleted==Some(true)||count!=1{
   invalids.push(invalid(id,if e.deleted==Some(true){"entity.deleted_in_full_dataset"}else{"entity.payload_cardinality"},json!({"payloadCount":count})));continue
  }
  let id=id.unwrap();
  let r=match kind{
   "trip_updates" if e.trip.is_some()=>decode_trip(id,e.trip.as_ref().unwrap()),
   "vehicle_positions" if e.vehicle.is_some()=>decode_vehicle(id,e.vehicle.as_ref().unwrap()),
   "service_alerts" if e.alert.is_some()=>decode_alert(id,e.alert.as_ref().unwrap()),
   _=>Err(invalid(Some(id),"entity.unexpected_payload",json!({"feedKind":kind}))),
  };
  match r{Ok(v)=>entities.push(v),Err(v)=>invalids.push(v)}
 }
 Ok(json!({"feedKind":kind,"headerTimestamp":stamp,"entities":entities,"invalidEntities":invalids,"entityTotal":f.entity.len()}))
}
pub fn run(f:&Value,path:&str)->Result<Value,Box<dyn std::error::Error>>{
 let dir=Path::new(path).parent().ok_or("fixture path")?;
 let mut out=Vec::new();
 for spec in f["feeds"].as_array().ok_or("feeds")?{
  let bytes=fs::read(dir.join(spec["file"].as_str().ok_or("file")?))?;
  let kind=spec["kind"].as_str().ok_or("kind")?;
  out.push(match decode(&bytes,kind){Ok(v)=>json!({"ok":v}),Err(code)=>json!({"error":code})});
 }
 Ok(json!(out))
}

#[cfg(test)]
mod platform_tests {
 use super::renfe_platform;
 #[test]
 fn accepts_only_unambiguous_renfe_platform_labels(){
  for (label,code) in [("C1-23537-PLATF.(3)",Some("3")),("C8b-20600-PLATF.(12A)",Some("12A")),("C2-75530",None),("C1-PLATF.()",None),("C1-PLATF.(1/2)",None),("C1-PLATF.(2)-PLATF.(3)",None),("C1-PLATF.(1)extra",None),("C1-PLATF.(1234)",None),("C1-PLATF.(é)",None)]{
   assert_eq!(renfe_platform(label),code,"{label}");
  }
 }
}
