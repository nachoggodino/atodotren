import assert from 'node:assert/strict';
import { readFileSync,writeFileSync } from 'node:fs';
function edit(path,changes){
  let s=readFileSync(path,'utf8');
  for(const [a,b] of changes){assert.equal(s.split(a).length,2,'patch anchor '+path);s=s.replace(a,b);}
  writeFileSync(path,s);
}
if(process.argv[2]==='runner'){
  edit('scripts/local-resource-audit.sh',[['node --expose-gc "scripts/$mode.mjs"','NODE_OPTIONS="${ATODOTREN_LAB_NODE_OPTIONS:-}" node --expose-gc "scripts/$mode.mjs"']]);
}else{
  edit('packages/gtfs-realtime/src/service-date.ts',[
    ["function wallParts(instantMs: number): readonly number[] {\n  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {",
     "let wallFormatter: Intl.DateTimeFormat | undefined;\nfunction wallParts(instantMs: number): readonly number[] {\n  wallFormatter ??= new Intl.DateTimeFormat('en-CA', {"],
    ["  }).formatToParts(new Date(instantMs)).filter((part) => part.type !== 'literal')",
     "  });\n  const values = Object.fromEntries(wallFormatter.formatToParts(new Date(instantMs)).filter((part) => part.type !== 'literal')"],
  ]);
}
