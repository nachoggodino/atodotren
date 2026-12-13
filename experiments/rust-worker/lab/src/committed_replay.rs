//! Durable replay across actual PostgreSQL commits.
use crate::{evidence_writer,persist::persist_batch,spool::Spool};
use postgres::Client;
use serde_json::{Value,json};
use std::path::Path;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
pub fn drain(pg:&mut Client,spool:&mut Spool,stop_after_commit:bool)->Result<u64>{
 drain_interruptible(pg,spool,stop_after_commit,&std::sync::atomic::AtomicBool::new(false))
}
pub fn drain_interruptible(pg:&mut Client,spool:&mut Spool,stop_after_commit:bool,stop:&std::sync::atomic::AtomicBool)->Result<u64>{
 spool.purge_expired(chrono::Utc::now().timestamp_millis())?;
 let mut replayed=0;
 while !crate::shutdown::requested(stop){
  let Some((seq,env))=spool.peek()? else{break};
  let mut tx=pg.transaction()?;
  persist_batch(&mut tx,&env["poll"],env.get("batch"))?;
  tx.commit()?;
  // Test driver simulates process death in the COMMIT/ack gap.
  if stop_after_commit{return Ok(replayed)}
  spool.acknowledge(seq)?;
  replayed+=1;
 }
 Ok(replayed)
}
pub fn run(f:&Value,path:&Path)->Result<Value>{
 let mut pg=evidence_writer::connect_local()?;
 let mut spool=Spool::open(path,64*1024*1024,48*3600*1000)?;
 let replayed=drain(&mut pg,&mut spool,f["stopAfterCommit"]==true)?;
 let stats=spool.stats()?;
 Ok(json!({"replayed":replayed,"pending":stats.pending_count,"dropped":stats.dropped_count}))
}
