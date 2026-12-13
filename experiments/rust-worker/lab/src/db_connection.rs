//! PostgreSQL TLS contract. Secure by default: unlike legacy JS "require",
//! native require verifies the server against public roots. No insecure bypass.
use postgres::{Client,Config,NoTls,config::{Host,SslMode}};
use rustls::{ClientConfig,RootCertStore};
use serde_json::{Value,json};
use std::{io::BufReader,fs::File,path::Path,sync::Arc,time::Duration};
use tokio_postgres_rustls::MakeRustlsConnect;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
fn roots(mode:&str,ca:Option<&Path>)->Result<RootCertStore>{
 let mut roots=RootCertStore::empty();
 match mode{
  "require" if ca.is_none()=>roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned()),
  "verify-full"=>{
   let path=ca.ok_or("verify-full requires DATABASE_CA_CERT_PATH")?;
   let mut reader=BufReader::new(File::open(path)?);
   for cert in rustls_pemfile::certs(&mut reader){roots.add(cert?)?;}
   if roots.is_empty(){return Err("empty CA bundle".into())}
  },
  _=>return Err("invalid TLS mode or CA combination".into())
 }
 Ok(roots)
}
fn config(url:&str,mode:&str,timeout_ms:u64,application:&str)->Result<Config>{
 if timeout_ms==0||timeout_ms>120000{return Err("invalid connection timeout".into())}
 let mut url=reqwest::Url::parse(url).map_err(|_|"invalid PostgreSQL URL")?;
 if !["postgres","postgresql"].contains(&url.scheme())||url.host_str().is_none()||url.path()=="/"||url.path().is_empty(){return Err("invalid PostgreSQL URL".into())}
 // DATABASE_SSL_MODE is authoritative, as in the TypeScript config.
 let pairs:Vec<_>=url.query_pairs().filter(|(k,_)|k!="sslmode").map(|(k,v)|(k.into_owned(),v.into_owned())).collect();
 url.set_query(None);if !pairs.is_empty(){url.query_pairs_mut().extend_pairs(pairs);}
 let mut cfg:Config=url.as_str().parse().map_err(|_|"unsupported PostgreSQL connection options")?;
 cfg.ssl_mode(match mode{"disable"=>SslMode::Disable,"require"|"verify-full"=>SslMode::Require,_=>return Err("invalid DATABASE_SSL_MODE".into())});
 cfg.connect_timeout(Duration::from_millis(timeout_ms)).application_name(application);
 Ok(cfg)
}
fn connect(cfg:&Config,mode:&str,ca:Option<&Path>,statement_ms:u64)->Result<Client>{
 if statement_ms==0||statement_ms>i32::MAX as u64{return Err("invalid statement timeout".into())}
 let mut client=if mode=="disable"{
  if ca.is_some(){return Err("CA requires verify-full".into())}
  cfg.connect(NoTls)?
 }else{
  let tls=ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
   .with_safe_default_protocol_versions()?
   .with_root_certificates(roots(mode,ca)?)
   .with_no_client_auth();
  cfg.connect(MakeRustlsConnect::new(tls))?
 };
 client.query_one("SELECT set_config('statement_timeout',$1,false)",&[&statement_ms.to_string()])?;
 Ok(client)
}
pub fn run(f:&Value)->Result<Value>{
 let url=std::env::var("TEST_TLS_DATABASE_URL")?;
 let mut out=vec![];
 for spec in f["cases"].as_array().ok_or("cases")?{
  let mode=spec["mode"].as_str().ok_or("mode")?;
  let mut u=reqwest::Url::parse(&url)?;
  if let Some(host)=spec["host"].as_str(){u.set_host(Some(host)).map_err(|_|"host")?;}
  let cfg=config(u.as_str(),mode,5000,"atodotren-native-tls-audit")?;
  // This guard is independent of fixture input. Never connect outside CI.
  if cfg.get_dbname()!=Some("atodotren_audit")||cfg.get_user()!=Some("atodotren_worker")||
    cfg.get_hosts().len()!=1||!matches!(&cfg.get_hosts()[0],Host::Tcp(h) if h=="localhost"||h=="127.0.0.1")||
    cfg.get_hostaddrs().iter().any(|a|!a.is_loopback()){return Err("refusing non-disposable database".into())}
  let ca=spec["ca"].as_str().map(Path::new);
  match connect(&cfg,mode,ca,1500){
   Ok(mut pg)=>{
    let row=pg.query_one("SELECT ssl, current_setting('statement_timeout'),current_setting('application_name') FROM pg_stat_ssl WHERE pid=pg_backend_pid()",&[])?;
    out.push(json!({"ok":true,"ssl":row.get::<_,bool>(0),"statementTimeout":row.get::<_,String>(1),"applicationName":row.get::<_,String>(2)}));
   },
   // Do not surface the URL, password, or server error to the report.
   Err(_)=>out.push(json!({"ok":false}))
  }
 }
 Ok(json!(out))
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn no_plaintext_fallback(){
  let c=config("postgres://u:p@localhost/db?sslmode=disable","require",1000,"test").unwrap();
  assert_eq!(c.get_ssl_mode(),SslMode::Require);
  assert!(roots("verify-full",None).is_err());
  assert!(config("http://localhost/db","require",1000,"test").is_err());
 }
}
