//! Explicit runtime profiles. Default lab builds cannot access live services.
use reqwest::Url;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Profile{Audit,Production}
impl Profile{
 pub fn parse(experiment:Option<&str>,production:Option<&str>,node_env:Option<&str>)->Result<Self>{
  match (experiment,production){
   (Some("true"),None|Some("false")|Some(""))=>Ok(Self::Audit),
   (None|Some("false")|Some(""),Some("true")) if node_env==Some("production")&&cfg!(feature="production-candidate")=>Ok(Self::Production),
   _=>Err("select exactly one runtime profile; production requires a production-candidate build and NODE_ENV=production".into())
  }
 }
 pub fn from_env()->Result<Self>{
  let audit=std::env::var("ATODOTREN_NATIVE_EXPERIMENT").ok();
  let prod=std::env::var("ATODOTREN_NATIVE_PRODUCTION").ok();
  let node=std::env::var("NODE_ENV").ok();
  Self::parse(audit.as_deref(),prod.as_deref(),node.as_deref())
 }
 pub fn production(self)->bool{self==Self::Production}
 pub fn name(self)->&'static str{if self.production(){"production-candidate"}else{"native-audit"}}
 pub fn feed(self,url:&Url)->bool{
  let clean=url.username().is_empty()&&url.password().is_none()&&url.fragment().is_none();
  clean&&if self.production(){url.scheme()=="https"&&url.host_str()==Some("gtfsrt.renfe.com")&&url.port_or_known_default()==Some(443)}
  else{url.scheme()=="http"&&url.host_str()==Some("127.0.0.1")}
 }
 pub fn heartbeat(self,url:&Url)->bool{
  let clean=url.username().is_empty()&&url.password().is_none()&&url.fragment().is_none();
  clean&&if self.production(){url.scheme()=="https"&&url.host_str().is_some()&&url.port_or_known_default()==Some(443)}
  else{url.scheme()=="http"&&url.host_str()==Some("127.0.0.1")}
 }
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn profiles_fail_closed(){
  assert!(Profile::parse(None,None,None).is_err());
  assert!(Profile::parse(Some("true"),Some("true"),Some("production")).is_err());
  assert!(Profile::parse(None,Some("true"),Some("test")).is_err());
  assert_eq!(Profile::parse(None,Some("true"),Some("production")).is_ok(),cfg!(feature="production-candidate"));
  assert_eq!(Profile::parse(Some("true"),None,None).unwrap(),Profile::Audit);
 }
 #[test]fn endpoint_policy(){
  for (url,allowed) in [("https://gtfsrt.renfe.com/trip_updates.pb",true),("http://gtfsrt.renfe.com/trip_updates.pb",false),("https://gtfsrt.renfe.com.example.invalid/feed",false),("https://user:pass@gtfsrt.renfe.com/feed",false),("https://gtfsrt.renfe.com:444/feed",false),("http://127.0.0.1:8080/feed",false)]{
   assert_eq!(Profile::Production.feed(&Url::parse(url).unwrap()),allowed);
  }
  assert!(Profile::Audit.feed(&Url::parse("http://127.0.0.1:8080/feed").unwrap()));
  assert!(!Profile::Audit.feed(&Url::parse("https://gtfsrt.renfe.com/feed").unwrap()));
  assert!(!Profile::Production.heartbeat(&Url::parse("http://example.invalid/").unwrap()));
  assert!(Profile::Production.heartbeat(&Url::parse("https://example.invalid/check").unwrap()));
 }
}
