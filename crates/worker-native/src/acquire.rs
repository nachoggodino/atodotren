//! Bounded, serial acquisition. HTTP client is reused across polls.
use reqwest::blocking::Client;
use serde_json::{Value,json};
use std::{io::Read,time::{Duration,Instant},sync::atomic::{AtomicBool,Ordering}};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
pub struct Acquired{pub body:Vec<u8>,pub status:u16,pub attempts:u32,pub duration_ms:u64}
#[derive(Debug)]
pub struct Failure{pub code:&'static str,pub status:Option<u16>,pub attempts:u32,pub duration_ms:u64}
pub fn client(timeout:Duration)->Result<Client>{profile_client(timeout,crate::runtime_profile::Profile::Audit,false)}
pub fn profile_client(timeout:Duration,profile:crate::runtime_profile::Profile,heartbeat:bool)->Result<Client>{
 // Audit requests must never inherit a host HTTP(S)_PROXY environment.
 Ok(Client::builder().no_proxy().timeout(timeout).connect_timeout(timeout).redirect(reqwest::redirect::Policy::custom(move |attempt| {
  if attempt.previous().len()>=20 {attempt.error("too many redirects")}
  else if heartbeat&&profile.production(){attempt.error("production heartbeat redirects disabled")}
  else if !(if heartbeat{profile.heartbeat(attempt.url())}else{profile.feed(attempt.url())}){attempt.error("redirect outside allowed endpoint policy")}
  else{attempt.follow()}
 })).build()?)
}
fn elapsed(start:Instant)->u64{start.elapsed().as_millis() as u64}
fn err(code:&'static str,status:Option<u16>,attempts:u32,start:Instant)->Failure{Failure{code,status,attempts,duration_ms:elapsed(start)}}
fn canceled(stop:&AtomicBool)->bool{stop.load(Ordering::Relaxed)}
fn wait(delay:Duration,stop:&AtomicBool){
 let start=Instant::now();
 while !canceled(stop)&&start.elapsed()<delay{std::thread::sleep(delay.saturating_sub(start.elapsed()).min(Duration::from_millis(50)));}
}
/// One actual HTTP attempt, before decoding or filtering. Borrow the raw
/// application response bytes; callers that persist asynchronously own a copy.
pub struct Attempt<'a>{
 pub observed_at:chrono::DateTime<chrono::Utc>,
 pub number:u32,
 pub status:Option<u16>,
 pub error:Option<&'static str>,
 pub body:Option<&'a [u8]>,
}
pub fn fetch(client:&Client,url:&str,max:usize,stop:&AtomicBool,retry_delay:impl FnMut()->Duration)->std::result::Result<Acquired,Failure>{
 fetch_observed(client,url,max,stop,retry_delay,|_|{})
}
pub fn fetch_observed(client:&Client,url:&str,max:usize,stop:&AtomicBool,mut retry_delay:impl FnMut()->Duration,mut observe:impl FnMut(Attempt<'_>))->std::result::Result<Acquired,Failure>{
 let start=Instant::now();
 for attempt in 1..=2{
  // No HTTP request was issued when already cancelled; do not fabricate one.
  if canceled(stop){return Err(err("network_error",None,attempt-1,start))}
  let mut report_failure=|code,status|observe(Attempt{observed_at:chrono::Utc::now(),number:attempt,status,error:Some(code),body:None});
  let mut response=match client.get(url).header("accept","application/x-protobuf, application/octet-stream").send(){
   Ok(r)=>r,
   Err(e)=>{
    let code=if e.is_timeout()&&!canceled(stop){"timeout"}else{"network_error"};
    report_failure(code,None);
    if attempt==1&&!canceled(stop){wait(retry_delay(),stop);continue}
    return Err(err(code,None,attempt,start));
   }
  };
  let status=response.status().as_u16();
  if (400..500).contains(&status){report_failure("http_4xx",Some(status));return Err(err("http_4xx",Some(status),attempt,start))}
  if status>=500{
   report_failure("http_5xx",Some(status));
   if attempt==1&&!canceled(stop){drop(response);wait(retry_delay(),stop);continue}
   return Err(err("http_5xx",Some(status),attempt,start))
  }
  if !response.status().is_success(){report_failure("network_error",Some(status));return Err(err("network_error",Some(status),attempt,start))}
  if response.content_length().is_some_and(|n|n>max as u64){report_failure("response_too_large",Some(status));return Err(err("response_too_large",Some(status),attempt,start))}
  let mut body=Vec::new();let mut buf=[0u8;8192];
  let failure=loop{
   if canceled(stop){break Some("network_error")}
   match response.read(&mut buf){
    Ok(0)=>break None,
    Ok(n)=>{if n>max.saturating_sub(body.len()){report_failure("response_too_large",Some(status));return Err(err("response_too_large",Some(status),attempt,start))}body.extend_from_slice(&buf[..n]);}
    Err(e)=>{
     let timed=e.kind()==std::io::ErrorKind::TimedOut||e.kind()==std::io::ErrorKind::WouldBlock||
      e.get_ref().and_then(|x|x.downcast_ref::<reqwest::Error>()).is_some_and(reqwest::Error::is_timeout);
     break Some(if timed{"timeout"}else{"network_error"});
    }
   }
  };
  if let Some(code)=failure{
   let code=if canceled(stop){"network_error"}else{code};
   report_failure(code,Some(status));
   if attempt==1&&!canceled(stop){drop(response);wait(retry_delay(),stop);continue}
   // Preserve the established ingestion error/status contract.
   return Err(err(code,None,attempt,start))
  }
  let duration_ms=elapsed(start);
  observe(Attempt{observed_at:chrono::Utc::now(),number:attempt,status:Some(status),error:None,body:Some(&body)});
  return Ok(Acquired{body,status,attempts:attempt,duration_ms})
 }
 unreachable!()
}
// Test runner rejects non-loopback hosts and permits no production requests.
pub fn run(f:&Value)->Result<Value>{run_mode(f,false)}
pub fn run_attempts(f:&Value)->Result<Value>{run_mode(f,true)}
fn run_mode(f:&Value,observed:bool)->Result<Value>{
 let timeout=f["timeoutMs"].as_u64().ok_or("timeoutMs")?;
 let c=client(Duration::from_millis(timeout))?;
 let stop=AtomicBool::new(false);
 let mut out=vec![];
 for spec in f["requests"].as_array().ok_or("requests")?{
  let url=spec["url"].as_str().ok_or("url")?;
  let parsed=reqwest::Url::parse(url)?;
  if parsed.scheme()!="http"||parsed.host_str()!=Some("127.0.0.1"){return Err("only loopback fixture permitted".into())}
  let max=spec["maxBytes"].as_u64().ok_or("maxBytes")?.try_into()?;
  stop.store(spec["aborted"]==true,Ordering::Relaxed);
  let mut attempts=vec![];
  let result=if observed{fetch_observed(&c,url,max,&stop,||Duration::ZERO,|a|{
   attempts.push(json!({"attempt":a.number,"httpStatus":a.status,"error":a.error,"body":a.body,"observedAt":a.observed_at.to_rfc3339_opts(chrono::SecondsFormat::Millis,true)}));
  })}else{fetch(&c,url,max,&stop,||Duration::ZERO)};
  let outcome=match result{
   Ok(r)=>json!({"ok":true,"status":r.status,"attempts":r.attempts,"responseBytes":r.body.len(),"body":r.body}),
   Err(e)=>{let mut v=json!({"ok":false,"code":e.code,"attempts":e.attempts});if let Some(s)=e.status{v["status"]=json!(s);}v}
  };
  out.push(if observed{json!({"outcome":outcome,"attempts":attempts})}else{outcome});
 }
 Ok(json!(out))
}
