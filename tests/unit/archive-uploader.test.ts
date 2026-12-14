import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { S3Client } from '@aws-sdk/client-s3';
import { ArchiveIntegrityError, createS3ArchiveStore } from '@atodotren/worker/archive-store';
import { ArchiveUploader } from '@atodotren/worker/archive-uploader';
import { collectArchiveObservations } from '@atodotren/worker/archive-monitor';
import { decodeFeed } from '@atodotren/gtfs-realtime';
import { encodeRealtime } from '../helpers/realtime.js';

const digest = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const NOW = Date.parse('2026-12-11T15:05:00Z');

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const spool = await mkdtemp(join(tmpdir(), 'at-archive-'));
  const ready = join(spool, 'ready');
  await mkdir(ready);
  t.after(() => rm(spool, { recursive: true, force: true }));
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  let interruptRead = false;
  let corruptRead = false;
  const server = createServer((request, response) => {
    void (async () => {
      const key = request.url?.split('?')[0];
      if (!key || !key.startsWith('/archive/')) { response.writeHead(404).end(); return; }
      requests.push(`${request.method} ${key}`);
      if (request.method === 'PUT') {
        assert.equal(request.headers['if-none-match'], '*');
        assert.ok(request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 '));
        const pieces: Buffer[] = [];
        for await (const part of request) pieces.push(part as Buffer);
        if (objects.has(key)) {
          response.writeHead(412, { 'content-type': 'application/xml' }).end('<Error><Code>PreconditionFailed</Code></Error>');
        } else {
          const bytes = Buffer.concat(pieces);
          assert.equal(Number(request.headers['content-length']), bytes.length);
          objects.set(key, bytes);
          response.writeHead(200).end();
        }
      } else if (request.method === 'GET') {
        const body = objects.get(key);
        if (interruptRead) { response.writeHead(503).end(); return; }
        if (!body) { response.writeHead(404).end(); return; }
        const result = Buffer.from(body);
        if (corruptRead) result[0] = (result[0] ?? 0) ^ 1;
        response.writeHead(200, { 'content-length': result.length }).end(result);
      } else response.writeHead(405).end();
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = new S3Client({ endpoint: `http://127.0.0.1:${address.port}`, region: 'auto', forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret' }, requestChecksumCalculation: 'WHEN_REQUIRED' });
  t.after(() => new Promise<void>((resolve, reject) => {
    client.destroy();
    server.close(error => error ? reject(error) : resolve());
  }));
  const uploader = () => new ArchiveUploader({ spool, store: createS3ArchiveStore(client, 'archive'), settleMs: 90_000, now: () => NOW });
  return { ready, objects, requests, uploader, interrupt: (value: boolean) => { interruptRead = value; }, corrupt: (value: boolean) => { corruptRead = value; } };
}

async function record(ready: string, observedAt: string, payload: Buffer | null, source = 'trip-updates'): Promise<string> {
  const id = observedAt.replaceAll(':', '-') + '-' + randomUUID();
  const path = join(ready, id);
  await mkdir(path);
  if (payload) await writeFile(join(path, 'payload.bin'), payload);
  await writeFile(join(path, 'metadata.json'), JSON.stringify({ schemaVersion: 1, source, observedAt,
    outcome: payload ? 'success' : 'transport-error', url: 'https://example.test/fixture', httpStatus: payload ? 200 : null,
    payloadBytes: payload?.length ?? 0, sha256: payload ? digest(payload) : null }));
  return id;
}

function untar(bundle: Buffer): Map<string, Buffer> {
  const tar = zstdDecompressSync(bundle);
  const objects = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tar.length && tar[offset]) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString().replace(/\0.*$/, '');
    const size = parseInt(header.toString('ascii', 124, 135), 8);
    const checksum = parseInt(header.toString('ascii', 148, 154), 8);
    assert.equal(header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0), checksum);
    objects.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + 512 * Math.ceil(size / 512);
  }
  assert.equal(tar.subarray(offset).length, 1024);
  assert.ok(tar.subarray(offset).every(byte => byte === 0));
  return objects;
}

function bundle(objects: Map<string, Buffer>, key: string | null): Map<string, Buffer> {
  const object = key ? objects.get(`/archive/${key}`) : undefined;
  assert.ok(object);
  return untar(object);
}

void test('closed UTC-hour bundle round-trips original bytes and failed poll metadata', async t => {
  const f = await fixture(t);
  const body = Buffer.from(encodeRealtime([{ id: 'preserved-trip', tripUpdate: { trip: { tripId: 'trip-1' } } }]));
  const closed = await record(f.ready, '2026-12-11T14:01:00.000Z', body);
  const failed = await record(f.ready, '2026-12-11T14:02:00.000Z', null);
  const open = await record(f.ready, '2026-12-11T15:03:00.000Z', body);
  const result = await f.uploader().processOne();
  const key = result?.key ?? null;
  assert.match(String(key), /^raw\/renfe\/trip-updates\/2026\/12\/11\/14\//);
  const entries = bundle(f.objects, key);
  const fixturePath = process.env.TEST_ARCHIVE_BUNDLE_PATH;
  if (fixturePath && result) {
    const bytes = f.objects.get(`/archive/${result.key}`);
    assert.ok(bytes);
    await writeFile(fixturePath, bytes);
    await writeFile(`${fixturePath}.sha256`, `${result.descriptor.sha256}\n`);
  }
  const restored = entries.get(`${closed}.bin`);
  assert.deepEqual(restored, body);
  assert.equal(decodeFeed(restored, 'trip_updates').entities[0]?.entityId, 'preserved-trip');
  const lines = entries.get('metadata.jsonl')?.toString().trim().split('\n').map(line => JSON.parse(line) as { id: string; object: string | null; sha256: string | null });
  assert.deepEqual(lines?.map(({ id, object, sha256 }) => ({ id, object, sha256 })), [
    { id: closed, object: `${closed}.bin`, sha256: digest(body) }, { id: failed, object: null, sha256: null },
  ]);
  assert.deepEqual(await readdir(f.ready), [open]);
});

void test('a restart after an uploaded but unverified batch resumes the same claim without losing late records', async t => {
  const f = await fixture(t);
  const first = await record(f.ready, '2026-12-11T14:01:00.000Z', Buffer.from('original'));
  f.interrupt(true);
  await assert.rejects(() => f.uploader().processOne());
  assert.deepEqual(await readdir(f.ready), [first]);
  const late = await record(f.ready, '2026-12-11T14:02:00.000Z', Buffer.from('late'));
  f.interrupt(false);
  const one = (await f.uploader().processOne())?.key;
  assert.ok(one);
  assert.equal(f.requests.filter(request => request === `PUT /archive/${one}`).length, 2);
  assert.deepEqual(await readdir(f.ready), [late]);
  const two = (await f.uploader().processOne())?.key;
  assert.notEqual(one, two);
  assert.deepEqual(await readdir(f.ready), []);
});

void test('a mismatched remote digest never acknowledges or overwrites the local record', async t => {
  const f = await fixture(t);
  const id = await record(f.ready, '2026-12-11T14:01:00.000Z', Buffer.from('preserve me'));
  f.corrupt(true);
  await assert.rejects(() => f.uploader().processOne(), ArchiveIntegrityError);
  assert.deepEqual(await readdir(f.ready), [id]);
  assert.equal(f.objects.size, 1);
});

void test('static ZIP is preserved unchanged by checksum and linked from the observation', async t => {
  const f = await fixture(t);
  const zip = Buffer.from('PK\u0003\u0004fixture bytes');
  await record(f.ready, '2026-12-11T14:01:00.000Z', zip, 'gtfs-static');
  const key = (await f.uploader().processOne())?.key ?? null;
  const staticKey = `static/renfe/${digest(zip)}.zip`;
  assert.deepEqual(f.objects.get(`/archive/${staticKey}`), zip);
  const observations = bundle(f.objects, key);
  assert.deepEqual([...observations.keys()], ['metadata.jsonl']);
  assert.equal((JSON.parse(String(observations.get('metadata.jsonl'))) as { object: string }).object, staticKey);
});

void test('malformed and oversize records are preserved while unrelated records ship', async t => {
  const f = await fixture(t);
  const at = '2026-12-11T14:01:00.000Z';
  const damaged = await record(f.ready, at, Buffer.from('keep'));
  const oversized = await record(f.ready, at, Buffer.from('keep'));
  await writeFile(join(f.ready, damaged, 'metadata.json'), '{');
  await writeFile(join(f.ready, oversized, 'metadata.json'), JSON.stringify({
    schemaVersion: 1, source: 'trip-updates', outcome: 'success', observedAt: at,
    payloadBytes: 64 * 1024 ** 2 + 1, sha256: 'a'.repeat(64),
  }));
  const healthy = await record(f.ready, at, Buffer.from('healthy'));
  const result = await f.uploader().processOne();
  assert.ok(result);
  assert.deepEqual(bundle(f.objects, result.key).get(healthy + '.bin'), Buffer.from('healthy'));
  const quarantine = join(f.ready, '..', 'quarantine');
  assert.deepEqual((await readdir(quarantine)).sort(), [damaged, oversized].sort());
  assert.deepEqual(await readFile(join(quarantine, damaged, 'payload.bin')), Buffer.from('keep'));
  const observations = await collectArchiveObservations(join(f.ready, '..'), new Date(NOW));
  assert.equal(observations.find(row => row.key === 'archive.quarantine')?.active, true);
});

void test('damage found while streaming a claim allows healthy siblings to be selected after restart', async t => {
  const f = await fixture(t);
  const at = '2026-12-11T14:01:00.000Z';
  const bad = await record(f.ready, at, Buffer.from('bad'));
  const good = await record(f.ready, at, Buffer.from('good'));
  await writeFile(join(f.ready, bad, 'payload.bin'), 'BAD');
  await assert.rejects(f.uploader().processOne(), ArchiveIntegrityError);
  assert.equal(f.objects.size, 0);
  assert.deepEqual(await readdir(f.ready), [good]);
  const result = await f.uploader().processOne();
  assert.ok(result);
  assert.deepEqual(bundle(f.objects, result.key).get(good + '.bin'), Buffer.from('good'));
});
