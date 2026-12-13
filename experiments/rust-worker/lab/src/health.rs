//! Local service progress, not an external DB or network health probe.
//! Enabled only in a container/private state directory, never in lab fixtures.
use crate::db_connection::env_integer;
use serde_json::{json,Value};
use std::{fs,path::{Path,PathBuf},time::{SystemTime,UNIX_EPOCH}};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
fn clock()->Result<u64>{Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis().try_into()?)}
fn filename(service:&str)->Result<&'static str>{
 match service{"ingest"=>Ok("ingest.json"),"maintain"=>Ok("maintain.json"),_=>Err("invalid health service".into())}
}
fn dir()->Option<PathBuf>{std::env::var_os("ATODOTREN_HEALTH_DIR").filter(|p|!p.is_empty()).map(PathBuf::from)}
pub struct Progress{path:PathBuf}
impl Progress{
 pub fn start(service:&str)->Result<Option<Self>>{
  let Some(dir)=dir()else{return Ok(None)};
  if !dir.is_dir(){return Err("health directory must already exist".into())}
  let path=dir.join(filename(service)?);
  // Docker restart reuses the writable layer. Never accept previous progress.
  match fs::remove_file(&path){Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(e)=>return Err(e.into())}
  Ok(Some(Self{path}))
 }
 fn write(&self)->Result<()>{
  let at=clock()?;
  let tmp=self.path.with_extension("tmp");
  fs::write(&tmp,serde_json::to_vec(&json!({"lastSuccessfulCycleMs":at}))?)?;
  fs::rename(tmp,&self.path)?;
  Ok(())
 }
 pub fn mark(&self){if self.write().is_err(){eprintln!("{}",json!({"event":"health.progress_write_failed"}));}}
}
fn freshness(path:&Path,now:u64,maximum:u64)->Result<u64>{
 let raw=fs::read(path)?;
 let v:Value=serde_json::from_slice(&raw)?;
 let at=v["lastSuccessfulCycleMs"].as_u64().ok_or("invalid health marker")?;
 let age=now.checked_sub(at).ok_or("health marker in the future")?;
 if age>maximum{return Err("service progress stale".into())}
 Ok(age)
}
pub fn check(service:&str)->Result<Value>{
 let profile=crate::runtime_profile::Profile::from_env()?;
 let path=dir().ok_or("health directory not configured")?.join(filename(service)?);
 let interval=match service{
  "ingest"=>env_integer("GTFS_RT_CYCLE_INTERVAL_MS",30000,1,3600000)?,
  "maintain"=>env_integer("MAINTENANCE_INTERVAL_MS",300000,1000,86400000)?,
  _=>return Err("invalid health service".into())
 };
 let maximum=interval.saturating_mul(3).max(120000);
 let age=freshness(&path,clock()?,maximum)?;
 Ok(json!({"ok":true,"service":service,"scope":profile.name(),"ageMs":age,"maximumAgeMs":maximum}))
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn freshness_boundaries(){
  let p=std::env::temp_dir().join(format!("atodotren-health-test-{}-{}.json",std::process::id(),clock().unwrap()));
  fs::write(&p,r#"{"lastSuccessfulCycleMs":1000}"#).unwrap();
  assert_eq!(freshness(&p,121000,120000).unwrap(),120000);
  assert!(freshness(&p,121001,120000).is_err());
  assert!(freshness(&p,999,120000).is_err());
  fs::write(&p,"{}").unwrap();assert!(freshness(&p,1000,120000).is_err());
  fs::remove_file(&p).unwrap();assert!(freshness(&p,1000,120000).is_err());
 }
}
