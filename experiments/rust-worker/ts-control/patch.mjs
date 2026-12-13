import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const mode=process.argv[2];
assert.ok(['calendar','index'].includes(mode));
function edit(path,changes){
  let s=readFileSync(path,'utf8');
  for(const [a,b] of changes){assert.equal(s.split(a).length,2,'patch anchor '+path+' '+a.slice(0,60));s=s.replace(a,b);}
  writeFileSync(path,s);
}
const service='packages/gtfs-realtime/src/service-date.ts';
const matcher='packages/gtfs-realtime/src/matcher.ts';
if(mode==='calendar'){
  edit(service,[
    ["function wallParts(instantMs: number): readonly number[] {\n  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {",
     "const wallFormatter = new Intl.DateTimeFormat('en-CA', {"],
    ["  }).formatToParts(new Date(instantMs)).filter((part) => part.type !== 'literal')",
     "});\n\nfunction wallParts(instantMs: number): readonly number[] {\n  const values = Object.fromEntries(wallFormatter.formatToParts(new Date(instantMs)).filter((part) => part.type !== 'literal')"],
  ]);
  edit(matcher,[
    ["  return {\n    ...index,\n    candidates: index.candidates.map((candidate) => {",
     "  const projected = new Map<StaticServiceCalendar, ReadonlySet<string>>();\n  return {\n    ...index,\n    candidates: index.candidates.map((candidate) => {"],
    ["      return { ...candidate, serviceDates: dates.length === 0 ? undefined : new Set(dates.filter((date) => serviceRuns(calendar, date))) };",
     "      if (dates.length === 0) return { ...candidate, serviceDates: undefined };\n      let serviceDates = projected.get(calendar);\n      if (serviceDates === undefined) {\n        serviceDates = new Set(dates.filter((date) => serviceRuns(calendar, date)));\n        projected.set(calendar, serviceDates);\n      }\n      return { ...candidate, serviceDates };"],
  ]);
}else{
  edit(matcher,[
    ["function withinVersion(\n",
     "interface CandidateLookup {\n  readonly exact: Map<string, StaticTripCandidate[]>;\n  readonly fallback: Map<string, StaticTripCandidate[]>;\n}\nconst candidateLookups = new WeakMap<readonly StaticTripCandidate[], Record<'active' | 'previous', CandidateLookup>>();\nfunction getCandidateLookup(candidates: readonly StaticTripCandidate[], position: 'active' | 'previous'): CandidateLookup {\n  let indexed = candidateLookups.get(candidates);\n  if (indexed === undefined) {\n    indexed = { active: { exact: new Map(), fallback: new Map() }, previous: { exact: new Map(), fallback: new Map() } };\n    function add(map: Map<string, StaticTripCandidate[]>, key: string, c: StaticTripCandidate): void {\n      const existing = map.get(key);\n      if (existing === undefined) map.set(key, [c]);\n      else existing.push(c);\n    }\n    for (const candidate of candidates) {\n      const v = indexed[candidate.versionPosition];\n      add(v.exact, candidate.tripId, candidate);\n      if (candidate.firstTimeSeconds !== undefined) add(v.fallback, fallbackLookupKey(candidate.routeId, candidate.firstTimeSeconds), candidate);\n    }\n    candidateLookups.set(candidates, indexed);\n  }\n  return indexed[position];\n}\n\nfunction withinVersion(\n"],
    ["  const versionCandidates = candidates.filter((candidate) => candidate.versionPosition === position);",
     "  const lookup = candidates.length >= 32 ? getCandidateLookup(candidates, position) : undefined;\n  const versionCandidates = lookup === undefined ? candidates.filter((candidate) => candidate.versionPosition === position) : [];"],
    ["      versionCandidates.filter((candidate) => candidate.tripId === descriptor.tripId),",
     "      lookup === undefined ? versionCandidates.filter((candidate) => candidate.tripId === descriptor.tripId) : lookup.exact.get(descriptor.tripId) ?? [],"],
    ["  const fallbackCandidates = versionCandidates.filter((candidate) =>\n    candidate.routeId === descriptor.routeId && candidate.firstTimeSeconds === startSeconds &&\n    candidateMatchesHints(candidate, stops));",
     "  const fallbackCandidates = (lookup === undefined ? versionCandidates.filter((candidate) =>\n    candidate.routeId === descriptor.routeId && candidate.firstTimeSeconds === startSeconds) :\n    lookup.fallback.get(fallbackLookupKey(descriptor.routeId, startSeconds)) ?? []).filter((candidate) => candidateMatchesHints(candidate, stops));"],
  ]);
}
