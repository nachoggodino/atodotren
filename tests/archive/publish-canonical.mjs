import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { publishCanonicalBundle } from '../../scripts/archive/publish-canonical.mjs';

const directory = process.argv[2];
assert.ok(directory);
const options = { python: process.env.ARCHIVE_PYTHON };
const objects = new Map();
const newKeys = [];
let corruptStopRead = true;
const store = {
  async putIfAbsent(key, path) {
    if (objects.has(key)) return;
    newKeys.push(key);
    objects.set(key, await readFile(path));
  },
  async *read(key) {
    assert.ok(objects.has(key));
    const data = objects.get(key);
    yield corruptStopRead && key.endsWith('/stops.parquet') ? Uint8Array.of(0) : data;
  },
  async get(key) {
    return this.read(key);
  },
};

await assert.rejects(publishCanonicalBundle(store, directory, options), /does not match local bytes/);
assert.deepEqual(newKeys.map((key) => key.split('/').at(-1)), ['journeys.parquet', 'stops.parquet']);
corruptStopRead = false;
const key = await publishCanonicalBundle(store, directory, options);
assert.match(key, /^canonical\/\d{4}\/\d{2}\/\d{2}\/[0-9a-f]{64}\/manifest\.json$/);
assert.equal(newKeys.at(-1), key);
assert.equal(await publishCanonicalBundle(store, directory, options), key);
assert.equal(newKeys.length, 3);
