mod pipeline;
mod reduce;
mod durable;

use serde_json::{Value,json};
use std::{env,fs,time::Instant};

fn main() -> Result<(),Box<dyn std::error::Error>> {
    let a:Vec<String>=env::args().collect();
    let setup=Instant::now();
    let fixture:Value=serde_json::from_slice(&fs::read(&a[2])?)?;
    let setup_ms=setup.elapsed().as_secs_f64()*1000.0;
    let repeat:usize=a[3].parse()?;
    let started=Instant::now();
    let mut result=Value::Null;
    match a[1].as_str() {
        "pipeline"=>for _ in 0..repeat {result=pipeline::run(&fixture,&a[2])?; std::hint::black_box(&result);},
        "reduce"=>for _ in 0..repeat {result=reduce::run(&fixture); std::hint::black_box(&result);},
        "durable"=>{assert_eq!(repeat,1);result=durable::run(&fixture,&a[4])?;},
        _=>panic!("unknown phase"),
    }
    let elapsed=started.elapsed().as_secs_f64()*1000.0;
    println!("{}",json!({"setupMs":setup_ms,"workMs":elapsed,"result":result}));
    Ok(())
}
