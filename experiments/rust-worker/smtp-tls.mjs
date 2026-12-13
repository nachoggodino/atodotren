// Real TLS handshakes and authenticated local delivery, never an external relay.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createServer as tlsServer,createSecureContext,TLSSocket } from 'node:tls';
import { spawn,execFileSync } from 'node:child_process';
import { mkdtemp,rm } from 'node:fs/promises';
import { readFileSync,writeFileSync,mkdirSync,appendFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
const dir=await mkdtemp(join(tmpdir(),'atodotren-smtp-tls-'));
const output=resolve('rust-smtp-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
mkdirSync(output,{recursive:true});
const ca=join(dir,'ca.pem'),key=join(dir,'server.key'),cert=join(dir,'server.pem'),csr=join(dir,'server.csr');
const openssl=args=>execFileSync('openssl',args,{stdio:'ignore',timeout:30000});
const observation={title:'Authenticated fixture',body:'Local TLS fixture only.'};
const sockets=new Set(),messages=[],events=[];
let server;
try{
 openssl(['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=fixture-ca','-addext','basicConstraints=critical,CA:TRUE','-keyout',join(dir,'ca.key'),'-out',ca]);
 openssl(['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=127.0.0.1','-keyout',key,'-out',csr]);
 const ext=join(dir,'ext.cnf');writeFileSync(ext,'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
 openssl(['x509','-req','-in',csr,'-CA',ca,'-CAkey',join(dir,'ca.key'),'-CAcreateserial','-days','2','-extfile',ext,'-out',cert]);
 const options={key:readFileSync(key),cert:readFileSync(cert)};
 const context=createSecureContext(options);
 function accept(socket,encrypted,greeting=true){
  sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));
  let buffer='',data=null,authed=false,authPending=false;
  if(greeting)socket.write('220 fixture.invalid ESMTP\r\n');
  function authenticate(value){
   events.push({kind:'auth',encrypted});
   if(!encrypted){socket.write('538 encryption required\r\n');return;}
   authed=Buffer.from(value,'base64').toString('utf8')==='\0fixture-user\0fixture-password';
   socket.write(authed?'235 authenticated\r\n':'535 invalid credentials\r\n');
  }
  function onData(chunk){
   buffer+=chunk.toString('utf8');
   while(buffer.includes('\r\n')){
    const i=buffer.indexOf('\r\n'),line=buffer.slice(0,i);buffer=buffer.slice(i+2);
    if(data!==null){
     if(line==='.'){messages.push(data.join('\r\n'));events.push({kind:'data',encrypted,authed});data=null;socket.write('250 queued\r\n');}
     else data.push(line.startsWith('..')?line.slice(1):line);
     continue;
    }
    if(authPending){authPending=false;authenticate(line);continue;}
    if(/^EHLO /i.test(line))socket.write(encrypted?'250-fixture.invalid\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n':'250-fixture.invalid\r\n250 STARTTLS\r\n');
    else if(line==='STARTTLS'&&!encrypted){
     socket.removeListener('data',onData);
     socket.write('220 ready for TLS\r\n',()=>{
      const upgraded=new TLSSocket(socket,{isServer:true,secureContext:context});
      accept(upgraded,true,false);
     });
     return;
    }
    else if(/^AUTH PLAIN(?: |$)/i.test(line)){const token=line.split(' ')[2];if(token)authenticate(token);else{authPending=true;socket.write('334 \r\n');}}
    else if(/^MAIL FROM:|^RCPT TO:/i.test(line)){events.push({kind:'envelope',encrypted,authed});socket.write(authed?'250 OK\r\n':'530 authentication required\r\n');}
    else if(line==='DATA'){if(authed){data=[];socket.write('354 end with dot\r\n');}else socket.write('530 authentication required\r\n');}
    else if(line==='QUIT')socket.end('221 bye\r\n');
    else if(line==='RSET'||line==='NOOP')socket.write('250 OK\r\n');
    else socket.write('500 unsupported\r\n');
   }
  }
  socket.on('data',onData);
 }
 async function run(secure,caPath,password='fixture-password'){
  const file=join(dir,'fixture.json');
  writeFileSync(file,JSON.stringify({host:'127.0.0.1',port:server.address().port,secure,ca:caPath,user:'fixture-user',password,messages:[observation]}),{mode:0o600});
  const result=await new Promise((resolve,reject)=>{
   const child=spawn(binary,['smtp',file,'1']);let stdout='',stderr='';
   const timer=setTimeout(()=>child.kill('SIGKILL'),30000);timer.unref();
   child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
   child.on('error',reject);child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr})});
  });
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout).result;
 }
 for(const secure of [true,false]){
  server=secure?tlsServer(options,s=>accept(s,true)):createServer(s=>accept(s,false));
  server.on('tlsClientError',()=>{});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const before=events.length,delivered=messages.length;
  assert.deepEqual(await run(secure,undefined),[false],'untrusted CA rejected');
  assert.equal(events.length,before,'no credentials or envelope before valid TLS');
  assert.deepEqual(await run(secure,ca,'wrong-fixture-password'),[false],'invalid auth rejected');
  assert.equal(messages.length,delivered);
  assert.deepEqual(await run(secure,ca),[true],'valid CA and authentication accepted');
  assert.equal(messages.length,delivered+1);
  assert.match(messages.at(-1),/Subject: \[Atodotren\] Authenticated fixture\r\n/i);
  assert.ok(messages.at(-1).includes(observation.body));
  assert.ok(events.slice(before).every(e=>e.encrypted));
  assert.ok(events.slice(before).filter(e=>e.kind==='data'||e.kind==='envelope').every(e=>e.authed));
  for(const s of sockets)s.destroy();sockets.clear();
  await new Promise(resolve=>server.close(resolve));server=undefined;
 }
 const result='SMTP IMPLICIT TLS AND STARTTLS AUTHENTICATED DELIVERY; UNTRUSTED CA AND INVALID AUTH REJECTED';
 console.log(result);writeFileSync(join(output,'report-tls.txt'),result+'\n');
 if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,result+'\n');
}finally{
 for(const s of sockets)s.destroy();
 if(server)await new Promise(resolve=>server.close(resolve));
 await rm(dir,{recursive:true,force:true});
}
