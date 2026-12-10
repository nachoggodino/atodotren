import assert from 'node:assert/strict';
import { URL } from 'node:url';
import { createBoundedReplayStudy } from './canonical-bounded-replay.mjs';

const url=new URL(process.env.CANONICAL_MEMORY_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
assert.equal(url.pathname,'/atodotren_transfer');
const date=process.env.CANONICAL_MEMORY_DATE;
assert.match(date,/^\d{4}-\d{2}-\d{2}$/);
const mode=process.argv[2];
assert.ok(['full','bounded'].includes(mode));
assert.equal(typeof globalThis.gc,'function');
globalThis.gc();
const before=process.memoryUsage();
const study=await createBoundedReplayStudy(null,url.toString(),date,{full:mode==='full',limit:128});
try{
  const rounds=[];
  for(const label of ['cold','warm']){
    const sample=await study.run(label);
    globalThis.gc();
    rounds.push({...sample,afterGc:process.memoryUsage()});
  }
  console.log('CANONICAL_MEMORY_RESULT '+JSON.stringify({mode,before,rounds,
    processMaxRssBytes:process.resourceUsage().maxRSS*1024}));
}finally{await study.close();}
