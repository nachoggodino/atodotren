import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { DatabaseConnection } from '@atodotren/db';
import { acquireFeed } from '@atodotren/gtfs-realtime';
import { ArchiveSpool, type ArchiveAttempt } from '@atodotren/worker/archive-spool';
import { runImportStaticCommand } from '@atodotren/worker/dispatcher';
import type { Pool } from 'pg';

import { createFixtureZip } from '../helpers/zip.js';

const feedEvent: ArchiveAttempt = {
  source: 'trip-updates', outcome: 'success',
  observedAt: new Date('2026-12-10T09:00:00.000Z'),
  url: 'https://data.renfe.example/feed?key=must-not-be-persisted', httpStatus: 200,
  payload: new Uint8Array([0x08, 0x7f, 0xff]),
};

async function readMetadata(directory: string): Promise<Record<string, unknown>[]> {
  const ready = join(directory, 'ready');
  return Promise.all((await readdir(ready)).map(async (record) =>
    JSON.parse(await readFile(join(ready, record, 'metadata.json'), 'utf8')) as Record<string, unknown>));
}

void test('acquisition observes each existing retry and preserves the exact successful body before decoding', async () => {
  const path = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  const spool = await ArchiveSpool.open({ path, maxBytes: 64 * 1024, minFreeBytes: 0 });
  let calls = 0;
  try {
    const result = await acquireFeed({ kind: 'trip_updates', url: feedEvent.url, enabled: true }, {
      timeoutMs: 1_000,
      maxResponseBytes: 1_024,
      fetchImplementation: () => Promise.resolve(++calls === 1
        ? new Response(null, { status: 503 })
        : new Response(Uint8Array.from([0x08, 0x7f, 0xff]), { status: 200 })),
      sleep: () => Promise.resolve(),
      onAttempt: ({ body, error, attempt, ...event }) => spool.capture({
        ...event, source: 'trip-updates', outcome: error === undefined ? 'success' : 'http-error', attempt,
        ...(body === undefined ? {} : { payload: body }),
        ...(error === undefined ? {} : { error }),
      }),
    });
    assert.equal(calls, 2);
    const metadata = (await readMetadata(path)).sort((a, b) => Number(a.attempt) - Number(b.attempt));
    assert.deepEqual(metadata.map((record) => [record.httpStatus, record.outcome, record.payloadBytes]), [
      [503, 'http-error', 0], [200, 'success', 3],
    ]);
    assert.ok(metadata.every((record) => record.url === 'https://data.renfe.example/feed'));
    assert.equal(metadata[1]?.sha256, createHash('sha256').update(result.body).digest('hex'));
    const records = await readdir(join(path, 'ready'));
    const files = await Promise.all(records.map((record) =>
      readFile(join(path, 'ready', record, 'payload.bin')).catch(() => undefined)));
    assert.deepEqual(files.find((value) => value !== undefined), Buffer.from(result.body));
  } finally {
    spool.close();
    await rm(path, { recursive: true, force: true });
  }
});

void test('quota is shared by producers, protects queued records, and recovers a completed stage after restart', async () => {
  const path = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  const options = { path, maxBytes: 20 * 1024, minFreeBytes: 0 };
  const writer = await ArchiveSpool.open(options);
  const secondWriter = await ArchiveSpool.open(options);
  let closed = false;
  try {
    const attempts = await Promise.allSettled([writer.capture(feedEvent), secondWriter.capture(feedEvent)]);
    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
    const rejected = attempts.find((attempt) => attempt.status === 'rejected');
    assert.match(String(rejected?.reason), /byte limit reached/u);
    const [id] = await readdir(join(path, 'ready'));
    assert.ok(id);
    // Model a crash after the payload and metadata were fsynced, before atomic publication.
    await rename(join(path, 'ready', id), join(path, 'staging', id));
    writer.close();
    closed = true;
    const restarted = await ArchiveSpool.open(options);
    try {
      assert.equal(await restarted.recover(Date.now() + 180_000), 0);
      assert.deepEqual(await readdir(join(path, 'ready')), [id]);
      assert.equal((await readMetadata(path))[0]?.payloadBytes, 3);
    } finally {
      restarted.close();
    }
  } finally {
    if (!closed) writer.close();
    secondWriter.close();
    await rm(path, { recursive: true, force: true });
  }
});

void test('static import captures today’s ZIP on its first fetch even if PostgreSQL already knows it, then resumes conditional GETs', async () => {
  const zip = await createFixtureZip('tests/fixtures/gtfs-static/representative');
  const checksum = createHash('sha256').update(zip).digest('hex');
  const requestHeaders: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    requestHeaders.push(request.headers['if-none-match']);
    response.writeHead(request.headers['if-none-match'] === '"active"' ? 304 : 200, { etag: '"active"' });
    response.end(request.headers['if-none-match'] === '"active"' ? undefined : zip);
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/renfe.zip`;
  const path = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  const archive = join(path, 'archive');
  await mkdir(join(path, 'extract'));
  const pool = {
    query: () => Promise.resolve({ rows: [{
      id: '1', source_url: url, sha256: checksum, etag: '"active"', last_modified: null, activated_at: new Date(),
    }] }),
  } as unknown as Pool;
  const dependencies = {
    environment: {
      DATABASE_URL: 'postgresql://test:test@localhost/unused',
      ARCHIVE_SPOOL_PATH: archive, ARCHIVE_SPOOL_MIN_FREE_BYTES: '0',
      GTFS_STATIC_TEMP_DIR: join(path, 'extract'),
    },
    connect: (): Promise<DatabaseConnection> => Promise.resolve({ pool, db: {} as DatabaseConnection['db'], close: () => Promise.resolve() }),
    stdout: { write: () => true },
    stderr: { write: () => true },
  };
  try {
    const options = { source: { kind: 'http' as const, url }, forceRecheck: false, json: true };
    assert.equal(await runImportStaticCommand(options, dependencies), 0);
    assert.equal(await runImportStaticCommand(options, dependencies), 0);
    assert.deepEqual(requestHeaders, [undefined, '"active"']);
    const metadata = (await readMetadata(archive)).sort((a, b) => Number(a.httpStatus) - Number(b.httpStatus));
    assert.deepEqual(metadata.map((record) => [record.source, record.httpStatus, record.sha256]), [
      ['gtfs-static', 200, checksum],
      ['gtfs-static', 304, null],
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    await rm(path, { recursive: true, force: true });
  }
});

void test('failure to retain an original does not trigger a repeat acquisition or invalidate the fetched feed', async () => {
  let fetches = 0;
  let notified = false;
  const result = await acquireFeed({ kind: 'vehicle_positions', url: feedEvent.url, enabled: true }, {
    timeoutMs: 1_000,
    maxResponseBytes: 1_024,
    fetchImplementation: () => {
      fetches += 1;
      return Promise.resolve(new Response(Uint8Array.from([0x08, 0x7f]), { status: 200 }));
    },
    onAttempt: () => Promise.reject(new Error('spool full')),
    onArchiveError: (error) => {
      notified = error instanceof Error && error.message === 'spool full';
      return Promise.resolve();
    },
  });
  assert.equal(fetches, 1);
  assert.equal(notified, true);
  assert.deepEqual(result.body, Uint8Array.from([0x08, 0x7f]));
});

void test('a failed static copy releases its reservation immediately', async t => {
  const path = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  const writer = await ArchiveSpool.open({ path, maxBytes: 20 * 1024, minFreeBytes: 0 });
  t.after(async () => { writer.close(); await rm(path, { recursive: true, force: true }); });
  const missing = { path: join(path, 'missing.zip'), bytes: 42, sha256: 'b'.repeat(64) };
  await assert.rejects(writer.capture({ ...feedEvent, source: 'gtfs-static', payload: missing }), /ENOENT/);
  assert.deepEqual(await readdir(join(path, 'staging')), []);
  await writer.capture(feedEvent);
  assert.equal((await readMetadata(path)).length, 1);
});

void test('crash remnants release stale reservations and preserve partial data for review', async t => {
  const path = await mkdtemp(join(tmpdir(), 'atodotren-archive-'));
  const writer = await ArchiveSpool.open({ path, maxBytes: 20 * 1024, minFreeBytes: 0 });
  t.after(async () => { writer.close(); await rm(path, { recursive: true, force: true }); });
  for (const empty of [true, false]) {
    await writer.capture(feedEvent);
    const [id] = await readdir(join(path, 'ready'));
    assert.ok(id);
    const staged = join(path, 'staging', id);
    await rename(join(path, 'ready', id), staged);
    await rm(join(staged, 'metadata.json'));
    if (empty) await rm(join(staged, 'payload.bin'));
    assert.equal(await writer.recover(), 0);
    assert.equal(await writer.recover(Date.now() + 180_000), 1);
    if (!empty) assert.deepEqual(await readFile(join(path, 'quarantine', id, 'payload.bin')), Buffer.from([8, 127, 255]));
  }
  await writer.capture(feedEvent);
  assert.equal((await readMetadata(path)).length, 1);
});
