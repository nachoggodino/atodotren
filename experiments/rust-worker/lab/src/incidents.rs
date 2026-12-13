//! Persistent notification episodes. The audit uses mock transports only.
//! Delivery is retried per channel within a process, with the same persistence
//! boundary as the TypeScript implementation.
use postgres::GenericClient;
use serde_json::{Value,json};
use std::collections::{BTreeMap,BTreeSet};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
#[derive(Default)]
struct State{count:i32,open:bool,notified:bool,recovery_count:u32,active_delivered:BTreeSet<usize>,recovery_delivered:BTreeSet<usize>}
trait Store{
 fn read(&mut self,key:&str)->Result<Option<State>>;
 fn save(&mut self,key:&str,count:i32,details:&Value)->Result<bool>;
 fn mark(&mut self,key:&str)->Result<bool>;
 fn close(&mut self,key:&str)->Result<bool>;
}
struct PgStore<'a,C>{db:&'a mut C,fault:Option<&'a str>}
impl<C:GenericClient> PgStore<'_,C>{
 fn check(&self,action:&str)->Result<bool>{
  if self.fault==Some(action){return Err("injected fixture error".into())}
  Ok(self.fault!=Some(&format!("zero-{action}")))
 }
}
impl<C:GenericClient> Store for PgStore<'_,C>{
 fn read(&mut self,key:&str)->Result<Option<State>>{
  self.check("read")?;
  Ok(self.db.query_opt("SELECT occurrence_count,is_open,last_notified_at IS NOT NULL FROM operations.notification_incident WHERE incident_key=$1",&[&key])?.map(|row|{
   if row.get::<_,bool>(1){State{count:row.get(0),open:true,notified:row.get(2),..State::default()}}else{State::default()}
  }))
 }
 fn save(&mut self,key:&str,count:i32,details:&Value)->Result<bool>{
  if !self.check("save")?{return Ok(false)}
  Ok(self.db.execute("INSERT INTO operations.notification_incident(incident_key,opened_at,last_observed_at,last_notified_at,occurrence_count,is_open,recovered_at,details) VALUES($1,clock_timestamp(),clock_timestamp(),NULL,$2,true,NULL,$3::text::jsonb)
   ON CONFLICT(incident_key) DO UPDATE SET opened_at=CASE WHEN operations.notification_incident.is_open THEN operations.notification_incident.opened_at ELSE clock_timestamp() END,last_observed_at=clock_timestamp(),last_notified_at=CASE WHEN operations.notification_incident.is_open THEN operations.notification_incident.last_notified_at ELSE NULL END,occurrence_count=$2,is_open=true,recovered_at=NULL,details=$3::text::jsonb",&[&key,&count,&details.to_string()])?==1)
 }
 fn mark(&mut self,key:&str)->Result<bool>{
  if !self.check("mark")?{return Ok(false)}
  Ok(self.db.execute("UPDATE operations.notification_incident SET last_notified_at=clock_timestamp(),last_observed_at=clock_timestamp() WHERE incident_key=$1 AND is_open",&[&key])?==1)
 }
 fn close(&mut self,key:&str)->Result<bool>{
  if !self.check("close")?{return Ok(false)}
  Ok(self.db.execute("UPDATE operations.notification_incident SET is_open=false,recovered_at=clock_timestamp(),last_observed_at=clock_timestamp() WHERE incident_key=$1 AND is_open",&[&key])?==1)
 }
}
// Preserve local episode counters across transient database outages, but
// never mark an episode as delivered without successful durable state writes.
struct OfflineStore;
impl Store for OfflineStore{
 fn read(&mut self,_:&str)->Result<Option<State>>{Err("database unavailable".into())}
 fn save(&mut self,_:&str,_:i32,_:&Value)->Result<bool>{Err("database unavailable".into())}
 fn mark(&mut self,_:&str)->Result<bool>{Err("database unavailable".into())}
 fn close(&mut self,_:&str)->Result<bool>{Err("database unavailable".into())}
}
#[derive(Default)]
pub struct Tracker{states:BTreeMap<String,State>}
fn send(delivered:&mut BTreeSet<usize>,eligible:impl IntoIterator<Item=usize>,recovery:bool,transport:&mut impl FnMut(usize,bool)->bool)->bool{
 let mut success=true;
 for i in eligible{
  if !delivered.contains(&i){
   if transport(i,recovery){delivered.insert(i);}else{success=false;}
  }
 }
 success
}
fn closed(s:&mut State)->&'static str{*s=State::default();"recovered"}
impl Tracker{
 pub fn observe_runtime(&mut self,db:Option<&mut postgres::Client>,observation:&Value,smtp:Option<&crate::smtp::Smtp>)->Result<&'static str>{
  let channels=usize::from(smtp.is_some());
  let send=|_:usize,recovery:bool|smtp.is_some_and(|s|s.deliver(observation,recovery));
  match db{
   Some(db)=>self.observe(&mut PgStore{db,fault:None},observation,channels,send),
   None=>self.observe(&mut OfflineStore,observation,channels,send)
  }
 }
 fn observe(&mut self,store:&mut impl Store,o:&Value,channels:usize,mut deliver:impl FnMut(usize,bool)->bool)->Result<&'static str>{
  let key=o["incidentKey"].as_str().ok_or("incidentKey")?;
  let threshold:i32=o["threshold"].as_i64().unwrap_or(3).try_into()?;
  let recovery_threshold:u32=o["recoveryThreshold"].as_u64().unwrap_or(1).try_into()?;
  if threshold<1||recovery_threshold<1{return Err("invalid incident threshold".into())}
  let active=o["active"].as_bool().ok_or("active")?;
  let details=o.get("details").cloned().unwrap_or_else(||json!({"title":o["title"],"body":o["body"]}));
  let s=self.states.entry(key.to_owned()).or_insert_with(||store.read(key).ok().flatten().unwrap_or_default());
  if active{
   s.recovery_count=0;
   if !s.open{*s=State{open:true,count:1,..State::default()};}else{s.count=s.count.saturating_add(1);}
   if !store.save(key,s.count,&details).unwrap_or(false)||s.count<threshold||s.notified||channels==0{return Ok("opened")}
   if !send(&mut s.active_delivered,0..channels,false,&mut deliver){return Ok("opened")}
   if !store.mark(key).unwrap_or(false){return Ok("opened")}
   s.notified=true;return Ok("notified")
  }
  if !s.open{return Ok("none")}
  if !s.notified&&s.active_delivered.len()==channels&&channels>0{
   if !store.mark(key).unwrap_or(false){return Ok("opened")}
   s.notified=true;
  }
  if o["recoveryObserved"]==false{
   s.recovery_count=0;
   if !s.notified&&s.active_delivered.is_empty(){
    if !store.close(key).unwrap_or(false){return Ok("opened")}
    return Ok(closed(s))
   }
   return Ok("opened")
  }
  s.recovery_count=s.recovery_count.saturating_add(1);
  if s.recovery_count<recovery_threshold{return Ok("opened")}
  let eligible:Vec<_>=if s.notified{(0..channels).collect()}else{s.active_delivered.iter().copied().collect()};
  if !send(&mut s.recovery_delivered,eligible,true,&mut deliver){return Ok("opened")}
  if !store.close(key).unwrap_or(false){return Ok("opened")}
  Ok(closed(s))
 }
}
pub fn run(f:&Value)->Result<Value>{
 let mut pg=crate::evidence_writer::connect_local()?;let mut tx=pg.transaction()?;
 let channels=f["channels"].as_u64().unwrap_or(2) as usize;
 if channels>8{return Err("too many fixture channels".into())}
 let mut tracker=Tracker::default();let mut result=vec![];
 for o in f["observations"].as_array().ok_or("observations")?{
  if o["restart"]==true{tracker=Tracker::default();}
  let mut deliveries=vec![];
  let mut store=PgStore{db:&mut tx,fault:o["fault"].as_str()};
  let disposition=tracker.observe(&mut store,o,channels,|channel,recovery|{
   let success=!o["failChannels"].as_array().is_some_and(|a|a.iter().any(|v|v.as_u64()==Some(channel as u64)));
   deliveries.push(json!({"channel":channel,"recovery":recovery,"success":success}));success
  })?;
  result.push(json!({"disposition":disposition,"deliveries":deliveries}));
 }
 let rows:Value=serde_json::from_str(&tx.query_one("SELECT COALESCE(jsonb_agg(jsonb_build_object('key',incident_key,'open',is_open,'count',occurrence_count,'notified',last_notified_at IS NOT NULL,'details',details) ORDER BY incident_key),'[]'::jsonb)::text FROM operations.notification_incident WHERE incident_key LIKE 'native-fixture.%'",&[])?.get::<_,String>(0))?;
 tx.rollback()?;Ok(json!({"observations":result,"rows":rows}))
}
