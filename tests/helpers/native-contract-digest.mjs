import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Hash complete JSON output independent of object key insertion order.
// Array order, omitted versus explicit null values and all JSON values matter.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
export function contractDigest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

const reference=JSON.parse(readFileSync(new URL('../fixtures/native-semantic-contracts.json',import.meta.url),'utf8'));
export function assertNativeContract(contract,size,result,stream=false){
  assert.equal(reference.version,1);
  const expected=reference.contracts[contract]?.[size]?.[stream?'streamSha256':'sha256'];
  assert.match(expected,/^[a-f0-9]{64}$/,'missing immutable contract reference');
  assert.equal(contractDigest(result),expected,contract+' fixture '+size+(stream?' streamed':''));
}
