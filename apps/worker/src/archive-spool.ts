import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, statfsSync } from 'node:fs';
import { copyFile, mkdir, open, opendir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncPath } from './archive-state.js';
import { MAX_METADATA_BYTES, payloadLimit } from './archive-limits.js';
import { quarantine } from './archive-quarantine.js';

export type ArchiveSource = 'trip-updates' | 'vehicle-positions' | 'service-alerts' | 'gtfs-static';
export type ArchiveOutcome = 'success' | 'http-error' | 'transport-error' | 'too-large';

export interface ArchiveAttempt {
  readonly source: ArchiveSource;
  readonly observedAt: Date;
  readonly url: string;
  readonly outcome: ArchiveOutcome;
  readonly httpStatus?: number;
  readonly error?: string;
  readonly attempt?: number;
  readonly payload?: Uint8Array | { readonly path: string; readonly bytes: number; readonly sha256: string };
}

interface ArchiveSpoolOptions {
  readonly path: string;
  readonly maxBytes: number;
  readonly minFreeBytes: number;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
// Charge small records too: a filesystem allocates blocks for files and directories.
const recordOverheadBytes = 16 * 1024;
const reconcileIntervalMs = 60_000;
// Only this producer writes to staging. The uploader consumes ready/ and never scans staging/.
const recordIdPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[\da-f-]{36}$/u;

function safeSourceUrl(raw: string): string {
  const { protocol, host, pathname } = new URL(raw);
  return `${protocol}//${host}${pathname}`.slice(0, 2048);
}

function quotaValue(raw: string | undefined, fallback: number, key: string, minimum: number): number {
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${key} must be an integer of at least ${minimum} bytes`);
  }
  return value;
}

export function archiveSpoolOptions(environment: NodeJS.ProcessEnv): ArchiveSpoolOptions | undefined {
  const path = environment.ARCHIVE_SPOOL_PATH;
  if (path === undefined || path === '') return undefined;
  if (!isAbsolute(path)) throw new Error('ARCHIVE_SPOOL_PATH must be an absolute path');
  return {
    path,
    maxBytes: quotaValue(environment.ARCHIVE_SPOOL_MAX_BYTES, 4 * GiB, 'ARCHIVE_SPOOL_MAX_BYTES', recordOverheadBytes),
    minFreeBytes: quotaValue(environment.ARCHIVE_SPOOL_MIN_FREE_BYTES, 512 * MiB, 'ARCHIVE_SPOOL_MIN_FREE_BYTES', 0),
  };
}

async function writeDurable(path: string, contents: string | Uint8Array): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
}

export class ArchiveSpool {
  readonly #options: ArchiveSpoolOptions;
  readonly #staging: string;
  readonly #ready: string;
  readonly #db: DatabaseSync;

  private constructor(options: ArchiveSpoolOptions) {
    this.#options = options;
    this.#staging = join(options.path, 'staging');
    this.#ready = join(options.path, 'ready');
    this.#db = new DatabaseSync(join(options.path, 'quota.sqlite3'), { timeout: 500 });
    this.#db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS allocating(id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS reconcile_state(id INTEGER PRIMARY KEY, checked_at INTEGER NOT NULL, bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS static_seen(source TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
    `);
  }

  public static async open(options: ArchiveSpoolOptions): Promise<ArchiveSpool> {
    await mkdir(options.path, { recursive: true, mode: 0o700 });
    await mkdir(join(options.path, 'staging'), { recursive: true, mode: 0o700 });
    await mkdir(join(options.path, 'ready'), { recursive: true, mode: 0o700 });
    await syncPath(options.path);
    return new ArchiveSpool(options);
  }

  public close(): void {
    this.#db.close();
  }

  public hasStatic(url: string, sha256: string): boolean {
    const row = this.#db.prepare('SELECT sha256 FROM static_seen WHERE source = ?').get(safeSourceUrl(url));
    return row?.sha256 === sha256;
  }

  #reconcile(now: number): void {
    const row = this.#db.prepare('SELECT checked_at FROM reconcile_state WHERE id = 1').get();
    if (typeof row?.checked_at === 'number' && now >= row.checked_at && now - row.checked_at < reconcileIntervalMs) return;

    // A crash between rename and settling the physical allocation must
    // not charge already-written bytes against the free-space floor twice.
    const settle = this.#db.prepare('DELETE FROM allocating WHERE id = ?');
    for (const { id } of this.#db.prepare('SELECT id FROM allocating').all()) {
      if (typeof id === 'string' && recordIdPattern.test(id) && existsSync(join(this.#ready, id))) settle.run(id);
    }
    const remove = this.#db.prepare('DELETE FROM reservations WHERE id = ?');
    for (const { id } of this.#db.prepare('SELECT id FROM reservations').iterate()) {
      if (typeof id !== 'string' || !recordIdPattern.test(id)) throw new Error('Invalid archive reservation');
      // Observe staging first: the atomic staging -> ready rename cannot make a live record invisible.
      if (!existsSync(join(this.#staging, id)) && !existsSync(join(this.#ready, id))) remove.run(id);
    }
    this.#db.prepare('INSERT OR REPLACE INTO reconcile_state SELECT 1, ?, coalesce(sum(bytes), 0) FROM reservations').run(now);
  }

  async #reserve(id: string, bytes: number): Promise<void> {
    const stagingRecord = join(this.#staging, id);
    this.#db.exec('BEGIN IMMEDIATE');
    let madeDirectory = false;
    try {
      this.#reconcile(Date.now());
      const usage = this.#db.prepare('SELECT bytes FROM reconcile_state WHERE id = 1').get()?.bytes;
      if (typeof usage !== 'number' || usage + bytes > this.#options.maxBytes) {
        throw new Error('Archive spool byte limit reached; retained existing captures');
      }
      // Other producers may have committed their charge but not yet written
      // any data. Conservatively allow for their entire outstanding allocation.
      const free = statfsSync(this.#options.path, { bigint: true });
      const allocating = this.#db.prepare('SELECT coalesce(sum(bytes),0) AS bytes FROM allocating JOIN reservations USING(id)').get();
      if (free.bsize * free.bavail < BigInt(this.#options.minFreeBytes) + BigInt(bytes) + BigInt(Number(allocating?.bytes))) {
        throw new Error('Archive spool disk reserve reached; retained existing captures');
      }
      this.#db.prepare('INSERT INTO reservations (id, bytes) VALUES (?, ?)').run(id, bytes);
      this.#db.prepare('INSERT INTO allocating (id) VALUES (?)').run(id);
      // The visible marker and charge are committed before any bytes can be written.
      mkdirSync(stagingRecord, { mode: 0o700 });
      madeDirectory = true;
      const directory = openSync(this.#staging, 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
      this.#db.prepare('UPDATE reconcile_state SET bytes = bytes + ? WHERE id = 1').run(bytes);
      this.#db.exec('COMMIT');
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      if (madeDirectory) await rm(stagingRecord, { recursive: true, force: true });
      throw error;
    }
  }

  #release(id: string): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare('DELETE FROM reservations WHERE id = ? RETURNING bytes').get(id);
      if (typeof row?.bytes === 'number') this.#db.prepare('UPDATE reconcile_state SET bytes = bytes - ? WHERE id = 1').run(row.bytes);
      this.#db.exec('COMMIT');
    } finally {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
    }
  }

  public async capture(event: ArchiveAttempt): Promise<void> {
    const observedAt = event.observedAt.toISOString();
    const id = `${observedAt.replaceAll(':', '-')}-${randomUUID()}`;
    const url = safeSourceUrl(event.url);
    const payload = event.payload;
    const payloadIsBuffer = payload instanceof Uint8Array;
    const payloadBytes = payloadIsBuffer ? payload.byteLength : payload?.bytes ?? 0;
    if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0 || payloadBytes > payloadLimit(event.source, event.outcome)) {
      throw new Error('Archive payload exceeds supported size');
    }
    const sha256 = payloadIsBuffer ? createHash('sha256').update(payload).digest('hex') : payload?.sha256 ?? null;
    const metadata = JSON.stringify({
      schemaVersion: 1,
      source: event.source,
      observedAt,
      url,
      outcome: event.outcome,
      httpStatus: event.httpStatus ?? null,
      payloadBytes,
      sha256,
      ...(event.error === undefined ? {} : { error: event.error }),
      ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
    });
    if (Buffer.byteLength(metadata) + 1 > MAX_METADATA_BYTES) throw new Error('Archive metadata exceeds supported size');
    const stagingRecord = join(this.#staging, id);
    await this.#reserve(id, Math.ceil(payloadBytes / 4096) * 4096 + recordOverheadBytes);
    try {
      if (payloadIsBuffer) {
        await writeDurable(join(stagingRecord, 'payload.bin'), payload);
      } else if (payload !== undefined) {
        const path = join(stagingRecord, 'payload.bin');
        await copyFile(payload.path, path);
        const file = await open(path, 'r');
        try {
          if ((await file.stat()).size !== payloadBytes) throw new Error('Static archive size changed during capture');
          await file.sync();
        } finally {
          await file.close();
        }
      }
      await writeDurable(join(stagingRecord, 'metadata.json'), `${metadata}\n`);
    } catch (error) {
      // Only our unpublished, known-failed write is disposable. Once metadata
      // is durable, leave the record for recovery even if publication fails.
      await rm(stagingRecord, { recursive: true, force: true });
      await syncPath(this.#staging);
      this.#release(id);
      throw error;
    }
    await this.#publish(stagingRecord, id);
    if (event.source === 'gtfs-static' && sha256 !== null) {
      this.#db.prepare('INSERT OR REPLACE INTO static_seen (source, sha256) VALUES (?, ?)').run(url, sha256);
    }
  }

  async #publish(stagingRecord: string, id: string): Promise<void> {
    await syncPath(stagingRecord);
    await rename(stagingRecord, join(this.#ready, id));
    await syncPath(this.#ready);
    await syncPath(this.#staging);
    this.#db.prepare('DELETE FROM allocating WHERE id = ?').run(id);
  }

  public async recordRejection(atMs = Date.now()): Promise<void> {
    const temporary = join(this.#options.path, `.rejection-${randomUUID()}.tmp`);
    try {
      await writeDurable(temporary, `${JSON.stringify({ atMs, code: 'capture-rejected' })}\n`);
      await rename(temporary, join(this.#options.path, 'capture-last-rejected.json'));
      await syncPath(this.#options.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  public async recover(nowMs = Date.now()): Promise<number> {
    let incomplete = 0;
    const directory = await opendir(this.#staging);
    for await (const entry of directory) {
      if (!entry.isDirectory() || !recordIdPattern.test(entry.name)) continue;
      const path = join(this.#staging, entry.name);
      try {
        // Fresh staging directories belong to a potentially active producer.
        if (nowMs - (await stat(path)).mtimeMs < 120_000) continue;
        const saved = await stat(join(path, 'metadata.json'));
        if (saved.size > recordOverheadBytes) throw new Error('Invalid capture metadata');
        const metadata = JSON.parse(await readFile(join(path, 'metadata.json'), 'utf8')) as {
          schemaVersion?: unknown; payloadBytes?: unknown; sha256?: unknown;
        };
        if (metadata.schemaVersion !== 1 || typeof metadata.payloadBytes !== 'number' ||
            !Number.isSafeInteger(metadata.payloadBytes) || metadata.payloadBytes < 0 ||
            (metadata.sha256 === null && metadata.payloadBytes !== 0)) throw new Error('Invalid capture metadata');
        if (metadata.sha256 !== null) {
          const hash = createHash('sha256');
          let count = 0;
          for await (const chunk of createReadStream(join(path, 'payload.bin'))) {
            const buffer = chunk as Buffer;
            count += buffer.byteLength;
            if (count > metadata.payloadBytes) throw new Error('Invalid stored capture length');
            hash.update(buffer);
          }
          if (count !== metadata.payloadBytes || hash.digest('hex') !== metadata.sha256) {
            throw new Error('Invalid stored capture checksum');
          }
        }
      } catch (error) {
        // Operational errors (e.g. transient device errors) are retryable.
        if (error instanceof Error && 'code' in error && error.code !== 'ENOENT') throw error;
        if (!existsSync(path)) continue;
        incomplete += 1;
        // An empty reservation has no bytes to salvage. Preserve ambiguous
        // remnants outside the upload queue and release the stale charge.
        try {
          await rmdir(path);
          await syncPath(this.#staging);
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOTEMPTY')) throw error;
          await quarantine(this.#options.path, path, entry.name);
        }
        this.#release(entry.name);
        continue;
      }
      await this.#publish(path, entry.name);
    }
    return incomplete;
  }
}
