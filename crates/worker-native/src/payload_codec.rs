//! Shared wire encoding for the existing TypeScript filtered-payload identity.
use crate::normalizer::canonical;
use serde_json::{Value,json};
// The existing TypeScript JSON.stringify codec includes property order in
// payload identity. Preserve that order on both direct writes and SQLite replay.
fn ordered(v:&Value,keys:&[&str],child:impl Fn(&str,&Value)->String)->String{
 let Some(o)=v.as_object() else{return canonical(v)};
 let mut out=String::from("{");let mut first=true;
 let mut field=|k:&str,val:&Value|{
  if !first{out.push(',')}first=false;
  out.push_str(&canonical(&json!(k)));out.push(':');out.push_str(&child(k,val));
 };
 for &k in keys{if let Some(val)=o.get(k){field(k,val);}}
 // Never discard fields from an envelope, including unknown future fields.
 for (k,val) in o{if !keys.contains(&k.as_str()){field(k,val);}}
 out.push('}');out
}
fn plain(v:&Value,keys:&[&str])->String{ordered(v,keys,|_,v|canonical(v))}
fn array(v:&Value,child:impl Fn(&Value)->String)->String{format!("[{}]",match v.as_array(){Some(a)=>a.iter().map(child).collect::<Vec<_>>().join(","),None=>return canonical(v)})}
fn trip(v:&Value)->String{plain(v,&["tripId","routeId","startDate","startTime","scheduleRelationship"])}
fn filtered(kind:&str,v:&Value)->String{
 match kind{
  "trip_updates"=>ordered(v,&["entityId","trip","stopUpdates","timestamp"],|k,v|match k{"trip"=>trip(v),"stopUpdates"=>array(v,|x|plain(x,&["stopSequence","stopId","arrivalTime","arrivalDelay","relationship"])),_=>canonical(v)}),
  "vehicle_positions"=>ordered(v,&["entityId","trip","vehicleId","timestamp","latitude","longitude","currentStopSequence","stopId","currentStatus"],|k,v|if k=="trip"{trip(v)}else{canonical(v)}),
  "service_alerts"=>ordered(v,&["entityId","activePeriods","cause","effect","headerText","descriptionText","url","targets"],|k,v|match k{"activePeriods"=>array(v,|x|plain(x,&["start","end"])),"targets"=>array(v,|x|plain(x,&["order","feedVersionId","routeId","lineId","stopId","stationId","tripId"])),_=>canonical(v)}),
  _=>canonical(v)
 }
}

fn filtered_entities(b:&Value)->String{
 let kind=b["feedKind"].as_str().unwrap_or("");
 array(&b["filteredEntities"],|v|filtered(kind,v))
}
pub(crate) fn filtered_payload_json(b:&Value)->String{
 format!("{{\"version\":1,\"feedKind\":{},\"headerTimestamp\":{},\"entities\":{}}}",canonical(&b["feedKind"]),canonical(&b["headerTimestamp"]),filtered_entities(b))
}
pub(crate) fn spool_envelope_json(envelope:&Value)->String{
 ordered(envelope,&["poll","batch"],|key,v|{
  if key=="batch"&&v.is_object(){
   ordered(v,&[],|key,val|if key=="filteredEntities"{filtered_entities(v)}else{val.to_string()})
  }else{v.to_string()}
 })
}
