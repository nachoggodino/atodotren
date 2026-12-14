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
