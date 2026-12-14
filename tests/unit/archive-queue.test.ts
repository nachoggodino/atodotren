import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '@atodotren/config';
import { acquireFeed, type FeedAttempt } from '@atodotren/gtfs-realtime';
import { createLogger } from '@atodotren/observability';
import { CaptureQueue, openRealtimeArchive } from '@atodotren/worker/archive-queue';
import { collectArchiveObservations } from '@atodotren/worker/archive-monitor';

const endpoint = { kind: 'trip_updates' as const, url: 'https://renfe.example/updates', enabled: true };
const event: FeedAttempt = { ...endpoint, observedAt: new Date(), attempt: 1, httpStatus: 200, body: Uint8Array.of(42) };

void test('live polls complete while a stalled writer applies bounded backpressure and coalesces alerts', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes: string[] = [];
  const failures: unknown[] = [];
  const queue = new CaptureQueue(async message => {
    writes.push(message === 'rejected' ? message : message.kind);
    await gate;
  }, error => failures.push(error));
  let fetches = 0;
  try {
    for (let i = 0; i < 12; i++) {
      const feed = await acquireFeed(endpoint, {
        timeoutMs: 1_000, maxResponseBytes: 128,
        fetchImplementation: async () => { fetches++; return new Response(Uint8Array.of(42)); },
        onAttempt: async attempt => queue.enqueue(attempt),
      });
      assert.deepEqual(feed.body, event.body);
    }
    assert.equal(fetches, 12);
    assert.deepEqual(writes, ['trip_updates']);
    assert.equal(failures.length, 4);
  } finally {
    release();
    await queue.close();
  }
  assert.deepEqual(writes, [...Array<string>(8).fill('trip_updates'), 'rejected']);
});

void test('the byte budget includes the in-flight response and rejects oversize bodies before persistence', async () => {
  let committed = 0;
  const rejected: unknown[] = [];
  const queue = new CaptureQueue(async message => {
    if (message !== 'rejected') committed++;
  }, error => rejected.push(error));
  const body = new Uint8Array(64 * 1024 ** 2 + 1);
  queue.enqueue({ ...event, body });
  queue.enqueue({ ...event, body: body.subarray(1) });
  queue.enqueue(event);
  await queue.close();
  assert.equal(committed, 1);
  assert.equal(rejected.length, 2);
});

void test('the independent producer drains original bytes and per-feed status on shutdown', async t => {
  const path = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'postgresql://test:test@localhost/unused',
    GTFS_RT_VEHICLE_POSITIONS_ENABLED: 'false', GTFS_RT_SERVICE_ALERTS_ENABLED: 'false',
  });
  const errors: string[] = [];
  const logger = createLogger({ service: 'test', level: 'error', output: { write: msg => { errors.push(String(msg)); return true; } } });
  const archive = openRealtimeArchive({ ARCHIVE_SPOOL_PATH: path, ARCHIVE_SPOOL_MIN_FREE_BYTES: '0' }, config.realtime, logger, 10000);
  assert.ok(archive);
  await archive.realtime(event);
  await archive.close();
  assert.deepEqual(errors, []);
  const [id] = await readdir(join(path, 'ready'));
  assert.ok(id);
  assert.deepEqual(await readFile(join(path, 'ready', id, 'payload.bin')), Buffer.from([42]));
  const observations = await collectArchiveObservations(path, new Date());
  assert.equal(observations.find(row => row.key === 'archive.producer')?.active, false);
});

void test('the producer retries a failed open and records the missed attempt when storage returns', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  const path = join(root, 'spool');
  await writeFile(path, 'temporarily unavailable');
  const writer = fork(new URL('./archive-producer.js', import.meta.resolve('@atodotren/worker/archive-queue')), {
    serialization: 'advanced', execArgv: [], silent: true,
    env: { ARCHIVE_SPOOL_PATH: path, ARCHIVE_SPOOL_MIN_FREE_BYTES: '0', ARCHIVE_INTERVALS: '{"trip_updates":30000}' },
  });
  t.after(async () => {
    if (writer.connected) writer.disconnect();
    await rm(root, { recursive: true, force: true });
  });
  const poll = async () => {
    const reply = once(writer, 'message');
    writer.send(event);
    await reply;
  };
  await poll();
  await rm(path);
  await poll();
  assert.equal((await readdir(join(path, 'ready'))).length, 1);
  const conditions = await collectArchiveObservations(path, new Date());
  assert.equal(conditions.find(row => row.key === 'archive.producer')?.active, false);
  assert.equal(conditions.find(row => row.key === 'archive.capture_rejected')?.active, true);
});
