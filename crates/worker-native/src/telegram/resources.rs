//! Bounded Linux resource collection without Docker socket or privileged access.
use super::{report_core::Result,state::{Store,ResourceSample}};
use chrono::{DateTime,Utc};
use serde_json::{json,Value};
use std::{collections::VecDeque,ffi::CString,fs,path::{Path,PathBuf},os::unix::ffi::OsStrExt,time::Instant};

fn available(n:f64)->Value{if n.is_finite(){json!({"available":true,"value":n})}else{unavailable("nonfinite measurement")}}
fn unavailable(reason:&str)->Value{json!({"available":false,"reason":reason})}
pub fn value(v:&Value)->Option<f64>{if v["available"]==true{v["value"].as_f64().filter(|x|x.is_finite())}else{None}}
pub fn preferred(a:&Value,b:&Value)->Option<f64>{value(a).or_else(||value(b))}
fn counter(path:&Path)->Option<f64>{fs::read_to_string(path).ok()?.trim().parse::<f64>().ok().filter(|n|n.is_finite())}
fn proc_kib(path:&Path,key:&str)->Option<f64>{
    fs::read_to_string(path).ok()?.lines().find_map(|line|{
        let (k,v)=line.split_once(':')?;
        if k!=key{return None;}
        v.split_whitespace().next()?.parse::<f64>().ok().filter(|x|x.is_finite())
    })
}
fn process_usage()->Option<f64>{
    // getrusage accounts for all threads in this process.
    let mut usage=std::mem::MaybeUninit::<libc::rusage>::uninit();
    if unsafe{libc::getrusage(libc::RUSAGE_SELF,usage.as_mut_ptr())}!=0{return None;}
    let usage=unsafe{usage.assume_init()};
    let seconds=|t:libc::timeval|t.tv_sec as f64+t.tv_usec as f64/1e6;
    Some(seconds(usage.ru_utime)+seconds(usage.ru_stime))
}
fn free_ratio(path:&Path)->Option<f64>{
    let path=CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat=std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe{libc::statvfs(path.as_ptr(),stat.as_mut_ptr())}!=0{return None;}
    let stat=unsafe{stat.assume_init()};
    (stat.f_blocks>0).then(||stat.f_bavail as f64/stat.f_blocks as f64)
}
fn host_cpu_snapshot(path:&Path)->Option<(f64,f64)>{
    let raw=fs::read_to_string(path).ok()?;
    let mut values=raw.lines().next()?.split_whitespace();
    if values.next()? != "cpu"{return None;}
    let counters:Vec<f64>=values.map(str::parse).collect::<std::result::Result<_,_>>().ok()?;
    if counters.len()<4||counters.iter().any(|n|!n.is_finite()||*n<0.0){return None;}
    Some((counters[3]+counters.get(4).copied().unwrap_or(0.0),counters.iter().sum()))
}
fn host_cpu_ratio(previous:(f64,f64),current:(f64,f64))->Option<f64>{
    let elapsed=current.1-previous.1;
    (elapsed>0.0).then(||(1.0-(current.0-previous.0)/elapsed).clamp(0.0,1.0))
}
pub struct Collector{
    spool:PathBuf,host:Option<(PathBuf,PathBuf)>,
    previous_cpu:Option<(Instant,f64)>,previous_host_cpu:Option<(f64,f64)>,
    trend:VecDeque<Value>,
    #[cfg(not(feature="production-candidate"))]
    pub(super) fixture_healthy:bool,
}
impl Collector{
    pub fn new(spool:PathBuf,host:Option<(PathBuf,PathBuf)>)->Self{
        Self{spool,host,previous_cpu:None,previous_host_cpu:None,trend:VecDeque::with_capacity(12),#[cfg(not(feature="production-candidate"))] fixture_healthy:false}
    }
    pub fn trend(&self)->Value{json!(self.trend)}
    pub fn collect(&mut self,store:&mut Store,now:DateTime<Utc>)->Value{
        let at=Instant::now();
        let process_cpu=if let Some(usage)=process_usage(){
            let ratio=self.previous_cpu.map(|(before,used)|((usage-used)/at.duration_since(before).as_secs_f64().max(0.000001)).max(0.0));
            self.previous_cpu=Some((at,usage));
            ratio.map(available).unwrap_or_else(||unavailable("requires a second sample"))
        }else{unavailable("process CPU counters are unavailable")};
        let rss=proc_kib(Path::new("/proc/self/status"),"VmRSS").map(|n|available(n*1024.0)).unwrap_or_else(||unavailable("process RSS is unavailable"));
        let container=match(counter(Path::new("/sys/fs/cgroup/memory.current")),counter(Path::new("/sys/fs/cgroup/memory.max"))){
            (Some(current),Some(max)) if max>0.0=>available(current/max),
            _=>unavailable("container memory limit is not finite")
        };
        let spool_bytes=fs::metadata(&self.spool).ok().map(|m|available(m.len() as f64)).unwrap_or_else(||unavailable("spool file is unavailable"));
        let spool_free=free_ratio(self.spool.parent().filter(|p|!p.as_os_str().is_empty()).unwrap_or(Path::new("/")))
            .map(available).unwrap_or_else(||unavailable("spool filesystem capacity is unavailable"));
        let mut breakdown=serde_json::Map::new();
        let database=match store.report_rows("SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_database_size LIMIT 1) r",&[]){
            Ok(rows)=>match rows.first(){
                Some(row)=>{
                    for k in ["poll_run_bytes","stop_evidence_bytes","journey_bytes","daily_aggregate_bytes"]{
                        if let Some(n)=row[k].as_f64(){breakdown.insert(k.into(),json!(n));}
                    }
                    row["database_bytes"].as_f64().map(available).unwrap_or_else(||unavailable("database size is not numeric"))
                },None=>unavailable("database size view returned no row")
            },Err(_)=>unavailable("database size query failed")
        };
        let (host_cpu,host_memory,host_disk)=match &self.host{
            Some((proc,root))=>{
                let cpu=if let Some(current)=host_cpu_snapshot(&proc.join("stat")){
                    let ratio=self.previous_host_cpu.and_then(|previous|host_cpu_ratio(previous,current));
                    self.previous_host_cpu=Some(current);
                    ratio.map(available).unwrap_or_else(||unavailable("host CPU requires a second sample"))
                }else{unavailable("host /proc/stat read failed")};
                let meminfo=proc.join("meminfo");
                let memory=match (proc_kib(&meminfo,"MemTotal"),proc_kib(&meminfo,"MemAvailable")){
                    (Some(total),Some(free)) if total>0.0=>available(1.0-free/total),
                    _=>unavailable("host memory counters are invalid")
                };
                let disk=free_ratio(root).map(available).unwrap_or_else(||unavailable("host root filesystem read failed"));
                (cpu,memory,disk)
            },
            None=>{let m=unavailable("optional host metrics mode is disabled");(m.clone(),m.clone(),m)}
        };
        let worker=unavailable("separate container metrics are unavailable without privileged/Docker-socket access");
        let sample=json!({"generatedAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
            "telegramProcessCpuRatio":process_cpu,"telegramProcessRssBytes":rss,
            "telegramContainerMemoryRatio":container,"workerContainerCpuRatio":worker,
            "workerContainerMemoryRatio":worker,"spoolBytes":spool_bytes,"spoolFreeRatio":spool_free,
            "databaseBytes":database,"databaseBreakdown":breakdown,
            "hostCpuRatio":host_cpu,"hostMemoryRatio":host_memory,"hostDiskFreeRatio":host_disk});
        #[cfg(not(feature="production-candidate"))]
        let sample=if self.fixture_healthy{
            let mut sample=sample;
            assert!(value(&sample["databaseBytes"]).is_some(),"transfer audit must read actual DB size");
            sample["hostCpuRatio"]=available(0.1);
            sample["hostMemoryRatio"]=available(0.1);
            sample["hostDiskFreeRatio"]=available(0.5);
            sample["spoolBytes"]=available(2048.0);
            sample
        }else{sample};
        if self.trend.len()==12{self.trend.pop_front();}
        self.trend.push_back(sample.clone());
        sample
    }
}
pub fn record(store:&mut Store,sample:&Value,at:DateTime<Utc>)->Result<bool>{
    store.record_sample(at.timestamp_millis(),&ResourceSample{
        database_bytes:value(&sample["databaseBytes"]).map(|n|n as i64),
        spool_bytes:value(&sample["spoolBytes"]).map(|n|n as i64),
        cpu_ratio:preferred(&sample["hostCpuRatio"],&sample["telegramProcessCpuRatio"]),
        memory_ratio:preferred(&sample["hostMemoryRatio"],&sample["telegramContainerMemoryRatio"]),
        disk_free_ratio:preferred(&sample["hostDiskFreeRatio"],&sample["spoolFreeRatio"])
    })
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn resource_measurements_are_bounded_and_preferred(){
        assert_eq!(host_cpu_ratio((30.0,100.0),(80.0,200.0)),Some(0.5));
        assert_eq!(host_cpu_ratio((30.0,100.0),(30.0,100.0)),None);
        assert_eq!(host_cpu_ratio((30.0,100.0),(0.0,200.0)),Some(1.0));
        assert_eq!(preferred(&available(0.0),&available(0.9)),Some(0.0));
        assert_eq!(preferred(&unavailable("host"),&available(0.9)),Some(0.9));
        assert!(value(&available(f64::NAN)).is_none());
    }
}
