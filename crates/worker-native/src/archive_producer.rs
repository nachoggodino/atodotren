//! Bounded realtime archive dispatcher. The filesystem/SQLite owner is a
//! separate local subprocess; neither its I/O nor its failures delay polling.
use crate::{acquire::Attempt,archive_spool::{ArchiveSpool,Options,Event}};
use chrono::{DateTime,Utc};
use serde_json::{Value,json};
use std::{
 collections::VecDeque,io::{self,Read,Write},os::{fd::AsRawFd,unix::process::CommandExt},
 path::PathBuf,process::{Child,ChildStdin,ChildStdout,Command,Stdio},
 sync::{Arc,Condvar,Mutex,atomic::{AtomicBool,AtomicU64,Ordering}},
 thread,time::{Duration,Instant,SystemTime}
};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const MAX_ITEMS:usize=8;
const MAX_BYTES:usize=64*1024*1024;
const MAX_HEADER:usize=16*1024;
const DEADLINE:Duration=Duration::from_secs(60);
const DRAIN:Duration=Duration::from_secs(5);
const RESTART:Duration=Duration::from_secs(30);
const MARKER:Duration=Duration::from_secs(30);

pub fn options_from_env()->Result<Option<Options>>{
 let Some(path)=std::env::var_os("ARCHIVE_SPOOL_PATH").filter(|s|!s.is_empty())else{return Ok(None)};
 let path=PathBuf::from(path);
 if !path.is_absolute()||path.to_str().is_none(){return Err("ARCHIVE_SPOOL_PATH must be an absolute UTF-8 path".into())}
 use crate::db_connection::env_integer;
 Ok(Some(Options{path,max_bytes:env_integer("ARCHIVE_SPOOL_MAX_BYTES",4*1024*1024*1024,16*1024,9_007_199_254_740_991)?,
 min_free_bytes:env_integer("ARCHIVE_SPOOL_MIN_FREE_BYTES",512*1024*1024,0,9_007_199_254_740_991)?}))
}
struct Capture{header:Value,body:Option<Vec<u8>>}
impl Capture{
 fn size(&self)->usize{self.body.as_ref().map_or(0,Vec::len)}
}
#[derive(Default)]
struct Queue{items:VecDeque<Capture>,count:usize,bytes:usize,closed:bool}
#[derive(Default)]
struct Shared{
 q:Mutex<Queue>,wake:Condvar,abort:AtomicBool,
 accepted:AtomicU64,committed:AtomicU64,rejected:AtomicU64,
 peak_bytes:AtomicU64,peak_count:AtomicU64,last_rejection:AtomicU64, faults:AtomicU64,
}
impl Shared{
 fn reject(&self){
  let n=self.rejected.fetch_add(1,Ordering::Relaxed)+1;
  self.last_rejection.fetch_max(Utc::now().timestamp_millis().max(1) as u64,Ordering::Relaxed);
  if n==1||n.is_power_of_two(){eprintln!("{}",json!({"event":"archive.capture.rejected","count":n}));}
 }
 fn fault(&self){
  let n=self.faults.fetch_add(1,Ordering::Relaxed)+1;
  self.last_rejection.fetch_max(Utc::now().timestamp_millis().max(1) as u64,Ordering::Relaxed);
  if n==1||n.is_power_of_two(){eprintln!("{}",json!({"event":"archive.producer.unavailable","count":n}));}
 }
 fn complete(&self,size:usize,success:bool){
  if success{self.committed.fetch_add(1,Ordering::Relaxed);}else{self.reject();}
  let mut q=self.q.lock().unwrap();q.count-=1;q.bytes-=size;
  self.wake.notify_all();
 }
 fn stats(&self)->Value{
  let q=self.q.lock().unwrap();
  json!({"accepted":self.accepted.load(Ordering::Relaxed),"committed":self.committed.load(Ordering::Relaxed),
   "rejected":self.rejected.load(Ordering::Relaxed),"faults":self.faults.load(Ordering::Relaxed),"pending":q.count,"peakBytes":self.peak_bytes.load(Ordering::Relaxed),
   "peakCount":self.peak_count.load(Ordering::Relaxed)})
 }
}
pub struct Producer{shared:Arc<Shared>,join:Option<thread::JoinHandle<()>>}
impl Producer{
 pub fn start(options:Options,intervals:Value)->Result<Self>{
  let shared=Arc::new(Shared::default());let s=shared.clone();
  let started=Utc::now().timestamp_millis();
  let join=thread::Builder::new().name("archive-dispatch".into()).spawn(move||supervise(s,options,intervals,started))?;
  Ok(Self{shared,join:Some(join)})
 }
 pub fn observe(&self,kind:&str,url:&str,attempt:Attempt<'_>){
  let size=attempt.body.map_or(0,<[u8]>::len);
  let mut q=self.shared.q.lock().unwrap();
  if q.closed||q.count>=MAX_ITEMS||size>MAX_BYTES.saturating_sub(q.bytes){
   drop(q);self.shared.reject();self.shared.wake.notify_one();return
  }
  // Body copies occur only after admission. The cap includes the in-flight
  // request until its durable acknowledgement or rejection.
  q.items.push_back(Capture{header:json!({"op":"capture","kind":kind,"url":url,"observedAt":attempt.observed_at.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
    "attempt":attempt.number,"httpStatus":attempt.status,"error":attempt.error,"bodyLength":attempt.body.map(|b|b.len())}),
   body:attempt.body.map(<[u8]>::to_vec)});
  q.count+=1;q.bytes+=size;
  self.shared.accepted.fetch_add(1,Ordering::Relaxed);
  self.shared.peak_bytes.fetch_max(q.bytes as u64,Ordering::Relaxed);
  self.shared.peak_count.fetch_max(q.count as u64,Ordering::Relaxed);
  drop(q);self.shared.wake.notify_one();
 }
 pub fn finish(mut self)->Value{
  self.close();
  let end=Instant::now()+DRAIN;
  while self.join.as_ref().is_some_and(|j|!j.is_finished())&&Instant::now()<end{
   thread::sleep(Duration::from_millis(20));
  }
  self.shared.abort.store(true,Ordering::Relaxed);self.shared.wake.notify_all();
  let grace=Instant::now()+Duration::from_millis(300);
  while self.join.as_ref().is_some_and(|j|!j.is_finished())&&Instant::now()<grace{
   thread::sleep(Duration::from_millis(10));
  }
  if self.join.as_ref().is_some_and(|j|j.is_finished()){let _=self.join.take().unwrap().join();}
  self.shared.stats()
 }
 fn close(&self){self.shared.q.lock().unwrap().closed=true;self.shared.wake.notify_all();}
}
impl Drop for Producer{
 fn drop(&mut self){
  self.close();self.shared.abort.store(true,Ordering::Relaxed);self.shared.wake.notify_all();
 }
}
struct Pipe{child:Child,input:ChildStdin,output:ChildStdout}
fn nonblocking(fd:i32)->io::Result<()>{
 // SAFETY: fd is borrowed from a live pipe; fcntl does not retain pointers.
 let old=unsafe{libc::fcntl(fd,libc::F_GETFL)};
 if old<0||unsafe{libc::fcntl(fd,libc::F_SETFL,old|libc::O_NONBLOCK)}<0{return Err(io::Error::last_os_error())}
 Ok(())
}
fn check(deadline:Instant,abort:&AtomicBool)->io::Result<()>{
 if abort.load(Ordering::Relaxed){return Err(io::Error::new(io::ErrorKind::Interrupted,"archive dispatcher stopping"))}
 if Instant::now()>=deadline{return Err(io::Error::new(io::ErrorKind::TimedOut,"archive child deadline"))}
 Ok(())
}
fn write_bounded(w:&mut impl Write,mut data:&[u8],deadline:Instant,abort:&AtomicBool)->io::Result<()>{
 while !data.is_empty(){
  check(deadline,abort)?;
  match w.write(data){
   Ok(0)=>return Err(io::ErrorKind::WriteZero.into()),
   Ok(n)=>data=&data[n..],
   Err(e) if e.kind()==io::ErrorKind::WouldBlock=>thread::sleep(Duration::from_millis(5)),
   Err(e) if e.kind()==io::ErrorKind::Interrupted=>continue,
   Err(e)=>return Err(e),
  }
 }
 Ok(())
}
impl Pipe{
 fn spawn()->Result<Self>{
  let parent=std::process::id() as libc::pid_t;
  let mut command=Command::new(std::env::current_exe()?);
  command.arg("archive-producer").env_clear().env("ATODOTREN_ARCHIVE_CHILD","1")
   .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
  // SAFETY: pre_exec invokes only async-signal-safe Linux syscalls, with
  // no allocations; parent death kills the child even if its pipe is blocked.
  unsafe{command.pre_exec(move||{
   if libc::prctl(libc::PR_SET_PDEATHSIG,libc::SIGKILL)!=0{return Err(io::Error::last_os_error())}
   if libc::getppid()!=parent{return Err(io::Error::from_raw_os_error(libc::ESRCH))}
   Ok(())
  });}
  let mut child=command.spawn()?;
  let input=child.stdin.take().ok_or("missing archive stdin")?;
  let output=child.stdout.take().ok_or("missing archive stdout")?;
  let p=Self{child,input,output};
  nonblocking(p.input.as_raw_fd())?;nonblocking(p.output.as_raw_fd())?;
  Ok(p)
 }
 fn request(&mut self,header:&Value,body:Option<&[u8]>,abort:&AtomicBool)->Result<bool>{
  let data=serde_json::to_vec(header)?;
  if data.len()>MAX_HEADER||body.is_some_and(|b|b.len()>MAX_BYTES){return Err("archive frame exceeds bound".into())}
  let deadline=Instant::now()+DEADLINE;
  write_bounded(&mut self.input,&(data.len() as u32).to_be_bytes(),deadline,abort)?;
  write_bounded(&mut self.input,&data,deadline,abort)?;
  if let Some(body)=body{write_bounded(&mut self.input,body,deadline,abort)?;}
  let mut result=[0u8;1];
  loop{
   check(deadline,abort)?;
   match self.output.read(&mut result){
    Ok(1)=>return match result[0]{0=>Ok(true),1=>Ok(false),_=>Err("invalid archive child response".into())},
    Ok(_)=>return Err("archive child exited".into()),
    Err(e) if e.kind()==io::ErrorKind::WouldBlock=>thread::sleep(Duration::from_millis(5)),
    Err(e) if e.kind()==io::ErrorKind::Interrupted=>continue,
    Err(e)=>return Err(e.into()),
   }
  }
 }
}
impl Drop for Pipe{
 fn drop(&mut self){let _=self.child.kill();let _=self.child.wait();}
}
fn supervise(shared:Arc<Shared>,options:Options,intervals:Value,started:i64){
 let init=json!({"op":"init","path":options.path,"maxBytes":options.max_bytes,"minFreeBytes":options.min_free_bytes,
   "intervals":intervals,"startedAtMs":started});
 let mut pipe:Option<Pipe>=None;
 let mut next_retry=Instant::now();
 let mut marker_sent=0u64;let mut marker_time:Option<Instant>=None;
 let mut last_recovery:Option<Instant>=None;
 loop{
  if shared.abort.load(Ordering::Relaxed){break}
  let closed=shared.q.lock().unwrap().closed;
  if pipe.is_none()&&Instant::now()>=next_retry{
   match Pipe::spawn().and_then(|mut p|if p.request(&init,None,&shared.abort)?{Ok(p)}else{Err("archive spool unavailable".into())}){
    Ok(p)=>{pipe=Some(p);last_recovery=Some(Instant::now());},
    Err(_)=>{shared.fault();next_retry=Instant::now()+RESTART;}
   }
  }
  let pending_rejection=shared.last_rejection.load(Ordering::Relaxed);
  if let Some(p)=pipe.as_mut(){
   // Marker writes are coalesced, but the latest rejection remains pending.
   if pending_rejection>marker_sent&&(closed||marker_time.is_none_or(|t|t.elapsed()>=MARKER)){
    match p.request(&json!({"op":"reject","atMs":pending_rejection}),None,&shared.abort){
     Ok(true)=>{marker_sent=pending_rejection;marker_time=Some(Instant::now());},
     _=>{pipe=None;next_retry=Instant::now()+RESTART;}
    }
   }
  }
  if let Some(p)=pipe.as_mut(){
   if !closed&&last_recovery.is_none_or(|t|t.elapsed()>=Duration::from_secs(300)){
    match p.request(&json!({"op":"recover"}),None,&shared.abort){
     Ok(true)=>last_recovery=Some(Instant::now()),
     Ok(false)=>{shared.fault();last_recovery=Some(Instant::now());},
     Err(_)=>{shared.fault();pipe=None;next_retry=Instant::now()+RESTART;}
    }
   }
  }
  let capture={
   let mut q=shared.q.lock().unwrap();
   if q.closed&&q.items.is_empty(){break}
   if pipe.is_some()||q.closed{q.items.pop_front()}else{None}
  };
  if let Some(c)=capture{
   let size=c.size();
   let result=pipe.as_mut().map(|p|p.request(&c.header,c.body.as_deref(),&shared.abort));
   let ok=matches!(&result,Some(Ok(true)));
   if matches!(&result,Some(Err(_))){pipe=None;next_retry=Instant::now()+RESTART;}
   // Never retry an ambiguous capture: the child may have published it just
   // before losing its acknowledgement. Recovery owns staged originals.
   shared.complete(size,ok);
   continue
  }
  let q=shared.q.lock().unwrap();
  drop(shared.wake.wait_timeout(q,Duration::from_millis(100)).unwrap());
 }
 // Any still queued captures are explicit losses, not hidden successes.
 let dropped={
  let mut q=shared.q.lock().unwrap();let n=q.items.len();let bytes=q.items.iter().map(Capture::size).sum::<usize>();
  q.items.clear();q.count-=n;q.bytes-=bytes;n
 };
 for _ in 0..dropped{shared.reject();}
}
fn read_header(r:&mut impl Read)->Result<Option<Value>>{
 let mut length=[0u8;4];
 match r.read(&mut length[..1])?{0=>return Ok(None),1=>{},_=>unreachable!()}
 r.read_exact(&mut length[1..])?;
 let n=u32::from_be_bytes(length) as usize;
 if n==0||n>MAX_HEADER{return Err("invalid archive frame header".into())}
 let mut data=vec![0;n];r.read_exact(&mut data)?;
 Ok(Some(serde_json::from_slice(&data)?))
}
fn ack(w:&mut impl Write,ok:bool)->io::Result<()>{w.write_all(&[if ok{0}else{1}])?;w.flush()}
pub fn child_main()->Result<()>{
 let mut input=io::stdin().lock();let mut output=io::stdout().lock();
 let init=read_header(&mut input)?.ok_or("missing archive init")?;
 if init["op"]!="init"{return Err("invalid archive init".into())}
 let options=Options{path:PathBuf::from(init["path"].as_str().ok_or("archive path")?),
  max_bytes:init["maxBytes"].as_u64().ok_or("archive maxBytes")?,min_free_bytes:init["minFreeBytes"].as_u64().ok_or("archive minFreeBytes")?};
 let started=init["startedAtMs"].as_i64().ok_or("archive startedAtMs")?;
 let intervals=&init["intervals"];
 let mut committed=json!({});
 let mut spool=match ArchiveSpool::open(options){
  Ok(s)=>s,Err(_)=>{ack(&mut output,false)?;return Ok(())}
 };
 // Preserve committed timestamps across child restart, but not from a
 // different parent generation. Only the monitor's known fields are copied.
 if let Ok(status)=spool.read_producer_status(){
  if status["startedAtMs"].as_i64()==Some(started)&&status["committed"].is_object(){committed=status["committed"].clone();}
 }
 if spool.producer_status(started,intervals,&committed).is_err(){ack(&mut output,false)?;return Ok(())}
 let recover_ok=spool.recover(SystemTime::now()).is_ok_and(|n|n==0);
 if !recover_ok{let _=spool.rejection(Utc::now().timestamp_millis());}
 ack(&mut output,true)?;
 while let Some(h)=read_header(&mut input)?{
  let ok=match h["op"].as_str(){
   Some("capture")=>{
    let body=if h["bodyLength"].is_null(){None}else{
     let n=h["bodyLength"].as_u64().ok_or("invalid archive body length")?;
     if n>MAX_BYTES as u64{return Err("archive body exceeds bound".into())}
     let mut b=vec![0;n as usize];input.read_exact(&mut b)?;Some(b)
    };
    let event=Event{kind:h["kind"].as_str().ok_or("archive kind")?,url:h["url"].as_str().ok_or("archive URL")?,
      observed_at:DateTime::parse_from_rfc3339(h["observedAt"].as_str().ok_or("archive time")?)?.with_timezone(&Utc),
      attempt:h["attempt"].as_u64().ok_or("archive attempt")?.try_into()?,
      status:h["httpStatus"].as_u64().map(u16::try_from).transpose()?,error:h["error"].as_str(),body:body.as_deref()};
    let at=event.observed_at.timestamp_millis();let kind=event.kind;
    if spool.capture(event).is_ok(){
     let previous=committed[kind].as_i64().unwrap_or(0);
     committed[kind]=json!(at.max(previous));
     spool.producer_status(started,intervals,&committed).is_ok()
    }else{false}
   },
   Some("reject")=>spool.rejection(h["atMs"].as_i64().ok_or("archive rejection time")?).is_ok(),
   Some("recover")=>spool.recover(SystemTime::now()).is_ok_and(|n|n==0),
   _=>return Err("invalid archive child command".into()),
  };
  ack(&mut output,ok)?;
 }
 Ok(())
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn queue_admission_includes_inflight(){
  let shared=Arc::new(Shared::default());
  let producer=Producer{shared:shared.clone(),join:None};
  let body=[1u8;32];
  for _ in 0..12{producer.observe("trip_updates","http://127.0.0.1/feed",Attempt{observed_at:Utc::now(),number:1,status:Some(200),error:None,body:Some(&body)});}
  assert_eq!(shared.stats()["accepted"],8);assert_eq!(shared.stats()["rejected"],4);
  let first=shared.q.lock().unwrap().items.pop_front().unwrap();
  producer.observe("trip_updates","http://127.0.0.1/feed",Attempt{observed_at:Utc::now(),number:1,status:Some(200),error:None,body:Some(&body)});
  assert_eq!(shared.stats()["accepted"],8);assert_eq!(shared.stats()["pending"],8);
  shared.complete(first.size(),true);assert_eq!(shared.stats()["pending"],7);
 }
 #[test]fn frame_length_bound(){
  assert!(read_header(&mut &((MAX_HEADER+1) as u32).to_be_bytes()[..]).is_err());
  assert!(read_header(&mut &[][..]).unwrap().is_none());
 }
}
