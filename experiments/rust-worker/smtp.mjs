// Deliberately tiny local SMTP server. No relay, auth or external recipients.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdirSync,writeFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
const output=resolve('rust-smtp-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
mkdirSync(output,{recursive:true});
const messages=[],commands=[],sockets=new Set();let failNext=true;
const server=createServer(socket=>{
 sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));
 socket.setEncoding('utf8');socket.write('220 audit.invalid ESMTP fixture\r\n');
 let buffer='',data=null;
 socket.on('data',chunk=>{
  buffer+=chunk;
  while(buffer.includes('\r\n')){
   const i=buffer.indexOf('\r\n'),line=buffer.slice(0,i);buffer=buffer.slice(i+2);
   if(data!==null){
    if(line==='.') {
     if(failNext){failNext=false;socket.write('451 fixture retry\r\n');}
     else{messages.push(data.join('\r\n'));socket.write('250 queued\r\n');}
     data=null;
    }else data.push(line.startsWith('..')?line.slice(1):line);
    continue;
   }
   commands.push(line);
   if(/^EHLO /i.test(line))socket.write('250-audit.invalid\r\n250 8BITMIME\r\n');
   else if(/^MAIL FROM:|^RCPT TO:/i.test(line))socket.write('250 OK\r\n');
   else if(line==='DATA'){data=[];socket.write('354 end with dot\r\n');}
   else if(line==='QUIT'){socket.end('221 bye\r\n');}
   else if(line==='RSET'||line==='NOOP')socket.write('250 OK\r\n');
   else socket.write('500 unsupported\r\n');
  }
 });
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
async function run(plaintextAudit,messages){
 const file=join(output,plaintextAudit?'plain.json':'tls.json');writeFileSync(file,JSON.stringify({host:'127.0.0.1',port:server.address().port,plaintextAudit,messages}));
 const result=await new Promise((resolve,reject)=>{
  const child=spawn(binary,['smtp',file,'1']);let stdout='',stderr='';
  const timer=setTimeout(()=>child.kill('SIGKILL'),30000);timer.unref();
  child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
  child.on('error',reject);child.on('close',status=>{clearTimeout(timer);resolve({status,stdout,stderr})});
 });
 assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout).result;
}
try{
 const observation={title:'Fixture incident',body:'Audit only; no external delivery.'};
 assert.deepEqual(await run(false,[observation]),[false],'STARTTLS required');
 assert.ok(!commands.some(c=>/^MAIL FROM:|^AUTH |^DATA$/i.test(c)),'no plaintext delivery in secure mode');
 assert.deepEqual(await run(true,[observation,observation,{...observation,recovery:true}]),[false,true,true]);
 assert.equal(messages.length,2);
 assert.match(messages[0],/Subject: \[Atodotren\] Fixture incident\r\n/i);
 assert.match(messages[1],/Subject: \[Atodotren\] Fixture incident recovered\r\n/i);
 assert.ok(messages.every(m=>m.includes('Audit only; no external delivery.')));
 const report='SMTP LOCAL DELIVERY AND STARTTLS DOWNGRADE REJECTION OK';
 console.log(report);writeFileSync(join(output,'report.txt'),report+'\n');
 if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,report+'\n');
}finally{for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));}
