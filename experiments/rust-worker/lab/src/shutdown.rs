//! SIGINT/SIGTERM set a flag, never interrupt a durable transaction.
use std::{sync::{Arc,atomic::{AtomicBool,Ordering}},time::{Duration,Instant}};
pub fn install()->std::io::Result<Arc<AtomicBool>>{
 let stop=Arc::new(AtomicBool::new(false));
 signal_hook::flag::register(signal_hook::consts::SIGTERM,Arc::clone(&stop))?;
 signal_hook::flag::register(signal_hook::consts::SIGINT,Arc::clone(&stop))?;
 Ok(stop)
}
pub fn requested(stop:&AtomicBool)->bool{stop.load(Ordering::Relaxed)}
pub fn wait(duration:Duration,stop:&AtomicBool){
 let start=Instant::now();
 while !requested(stop)&&start.elapsed()<duration{
  std::thread::sleep(duration.saturating_sub(start.elapsed()).min(Duration::from_millis(25)));
 }
}
