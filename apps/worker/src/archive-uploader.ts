import { createHash } from 'node:crypto';
import { lstat, mkdir, open, opendir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { syncPath, writeArchiveJson } from './archive-state.js';
import { quarantine } from './archive-quarantine.js';
import { MAX_MEMBER_BYTES, MAX_METADATA_BYTES, payloadLimit } from './archive-limits.js';
import { InvalidLocalPayload, verifiedFile, writeTarZstd } from './archive-bundle.js';
import { ArchiveIntegrityError, publishArchiveObject } from './archive-store.js';
import type { ArchiveDescriptor, ArchiveStore } from './archive-store.js';

const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const MAX_BATCH_RECORDS = 256;
const HOUR_MS = 60 * 60 * 1000;
const EVENT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[\da-f-]{36}$/i;
const SHA256 = /^[\da-f]{64}$/;
const SOURCES = new Set(['trip-updates', 'vehicle-positions', 'service-alerts', 'gtfs-static']);

export interface ArchiveUploaderOptions {
  readonly spool: string;
  readonly store: ArchiveStore;
  readonly settleMs: number;
  readonly now?: () => number;
}

interface ArchiveRecord {
  readonly id: string;
  readonly hour: number;
  readonly source: string;
  readonly metadata: Record<string, unknown>;
  readonly payload?: { readonly path: string; readonly descriptor: ArchiveDescriptor };
}

interface Claim {
  readonly ids: string[];
  readonly phase: 'claimed' | 'staged' | 'verified';
  readonly key?: string;
  readonly descriptor?: ArchiveDescriptor;
}

export interface ArchiveBacklog {
  readonly pendingRecords: number;
  readonly pendingBytes: number;
  readonly oldestPendingAt: string | null;
}

export function archiveErrorCode(error: unknown): string {
  if (error instanceof ArchiveIntegrityError) return 'integrity';
  if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') return 'disk-full';
  return 'processing';
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function readArchiveJson(path: string, maxBytes: number): Promise<Record<string, unknown>> {
  const fd = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const part = await fd.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!part.bytesRead) break;
      bytesRead += part.bytesRead;
    }
    if (bytesRead > maxBytes) throw new ArchiveIntegrityError('archive metadata is oversized');
    const value: unknown = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ArchiveIntegrityError('invalid archive metadata');
    return value as Record<string, unknown>;
  } finally { await fd.close(); }
}

function readClaim(value: Record<string, unknown>): Claim {
  const { ids, phase, key, descriptor } = value;
  const candidates: unknown[] = Array.isArray(ids) ? ids : [];
  const validIds = candidates.filter((id): id is string => typeof id === 'string' && EVENT_ID.test(id));
  if (!validIds.length || validIds.length > MAX_BATCH_RECORDS || validIds.length !== candidates.length || new Set(validIds).size !== validIds.length) {
    throw new ArchiveIntegrityError('invalid archive claim records');
  }
  if (phase === 'claimed') return { ids: validIds, phase };
  if ((phase !== 'staged' && phase !== 'verified') || typeof key !== 'string' || !/^raw\/renfe\/[a-z-]+\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{8}T\d{2}Z-[\da-f]{64}\.tar\.zst$/.test(key) || !descriptor || typeof descriptor !== 'object') {
    throw new ArchiveIntegrityError('invalid archive claim stage');
  }
  const d = descriptor as Record<string, unknown>;
  if (typeof d.size !== 'number' || !Number.isSafeInteger(d.size) || d.size <= 0 || d.size > MAX_MEMBER_BYTES + MAX_BATCH_RECORDS * (MAX_METADATA_BYTES + 1024) || typeof d.sha256 !== 'string' || !SHA256.test(d.sha256)) {
    throw new ArchiveIntegrityError('invalid archive claim checksum');
  }
  return { ids: validIds, phase, key, descriptor: { size: d.size, sha256: d.sha256 } };
}

export class ArchiveUploader {
  readonly stateDir: string;
  readonly #ready: string;
  readonly #claim: string;
  readonly #bundle: string;
  readonly #options: ArchiveUploaderOptions;
  #backlog: ArchiveBacklog = { pendingRecords: 0, pendingBytes: 0, oldestPendingAt: null };

  constructor(options: ArchiveUploaderOptions) {
    this.#options = options;
    this.stateDir = join(options.spool, 'uploader');
    this.#ready = join(options.spool, 'ready');
    this.#claim = join(this.stateDir, 'claim.json');
    this.#bundle = join(this.stateDir, 'bundle.tar.zst');
  }

  get backlog(): ArchiveBacklog { return this.#backlog; }

  async #record(id: string): Promise<ArchiveRecord> {
    if (!EVENT_ID.test(id)) throw new ArchiveIntegrityError('invalid archive spool record name');
    const path = join(this.#ready, id);
    const metadata = await readArchiveJson(join(path, 'metadata.json'), MAX_METADATA_BYTES);
    const { observedAt, source, payloadBytes, sha256, schemaVersion } = metadata;
    const byteLimit = payloadLimit(source, metadata.outcome);
    if (!['success', 'transport-error', 'too-large', 'http-error'].includes(String(metadata.outcome)) ||
      (metadata.outcome === 'success' && sha256 === null && !(source === 'gtfs-static' && metadata.httpStatus === 304)) ||
      schemaVersion !== 1 || typeof observedAt !== 'string' || typeof source !== 'string' || !SOURCES.has(source) ||
      typeof payloadBytes !== 'number' || !Number.isSafeInteger(payloadBytes) || payloadBytes < 0 || payloadBytes > byteLimit ||
      (sha256 !== null && (typeof sha256 !== 'string' || !SHA256.test(sha256))) || (sha256 === null && payloadBytes !== 0)) {
      throw new ArchiveIntegrityError('invalid archive spool record metadata');
    }
    const time = Date.parse(observedAt);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== observedAt || !id.startsWith(observedAt.replaceAll(':', '-'))) throw new ArchiveIntegrityError('invalid archive observation date');
    const payload = typeof sha256 === 'string' ? { path: join(path, 'payload.bin'), descriptor: { size: payloadBytes, sha256 } } : undefined;
    return { id, hour: Math.floor(time / HOUR_MS) * HOUR_MS, source, metadata, ...(payload ? { payload } : {}) };
  }

  async #isolate(id: string): Promise<void> {
    const path = join(this.#ready, id);
    if (await lstat(path).catch((error: unknown) => { if (!missing(error)) throw error; })) {
      await quarantine(this.#options.spool, path, id);
    }
  }

  async #readOrIsolate(id: string): Promise<ArchiveRecord | undefined> {
    try {
      return await this.#record(id);
    } catch (error) {
      if (!(error instanceof ArchiveIntegrityError || error instanceof SyntaxError || missing(error))) throw error;
      await this.#isolate(id);
      return undefined;
    }
  }

  async #scan(visit?: (record: ArchiveRecord) => void, signal?: AbortSignal): Promise<void> {
    let pendingRecords = 0;
    let pendingBytes = 0;
    let oldest = Infinity;
    const directory = await opendir(this.#ready).catch((error: unknown) => { if (!missing(error)) throw error; return null; });
    // Directory scan is streaming; the in-memory selection is capped regardless of backlog.
    if (directory) for await (const entry of directory) {
      signal?.throwIfAborted();
      if (!entry.isDirectory()) {
        await this.#isolate(entry.name);
        continue;
      }
      const record = await this.#readOrIsolate(entry.name);
      if (!record) continue;
      pendingRecords++;
      pendingBytes += Number(record.metadata.payloadBytes);
      oldest = Math.min(oldest, Date.parse(String(record.metadata.observedAt)));
      visit?.(record);
    }
    this.#backlog = { pendingRecords, pendingBytes, oldestPendingAt: oldest === Infinity ? null : new Date(oldest).toISOString() };
  }

  refreshBacklog(signal?: AbortSignal): Promise<void> { return this.#scan(undefined, signal); }

  async #select(signal?: AbortSignal): Promise<Claim | undefined> {
    const now = this.#options.now?.() ?? Date.now();
    const before = now - this.#options.settleMs - HOUR_MS;
    let selected: ArchiveRecord[] = [];
    let batchBytes = 0;
    await this.#scan(record => {
      if (record.hour > before) return;
      const head = selected[0];
      if (head && (record.hour < head.hour || (record.hour === head.hour && record.source < head.source))) {
        selected = [];
        batchBytes = 0;
      } else if (head && (record.hour !== head.hour || record.source !== head.source)) return;
      const bytes = record.payload?.descriptor.size ?? 0;
      // Static successes are stored separately and do not consume staging space.
      const stagedBytes = record.source === 'gtfs-static' && record.metadata.outcome === 'success' ? 0 : bytes;
      if (selected.length >= MAX_BATCH_RECORDS || (selected.length > 0 && batchBytes + stagedBytes > MAX_BATCH_BYTES)) return;
      selected.push(record);
      batchBytes += stagedBytes;
    }, signal);
    if (!selected.length) return undefined;
    const claim: Claim = { phase: 'claimed', ids: selected.map(record => record.id).sort() };
    await writeArchiveJson(this.#claim, claim);
    return claim;
  }

  // No raw object has been sent yet. Healthy originals stay in ready/ for
  // reselection. Never abandon a staged or verified journal on a remote error.
  async #abandonUnstagedClaim(): Promise<void> {
    await rm(this.#bundle, { force: true });
    await rm(this.#claim, { force: true });
    await syncPath(this.stateDir);
  }

  async #stage(claim: Claim, signal?: AbortSignal): Promise<Claim> {
    const records: ArchiveRecord[] = [];
    for (const id of claim.ids) {
      const record = await this.#readOrIsolate(id);
      if (!record) {
        await this.#abandonUnstagedClaim();
        throw new ArchiveIntegrityError('Invalid claimed archive record');
      }
      records.push(record);
    }
    const head = records[0];
    if (!head || records.some(record => record.hour !== head.hour || record.source !== head.source)) throw new ArchiveIntegrityError('invalid archive batch membership');
    const hour = new Date(head.hour).toISOString();
    const datePath = hour.slice(0, 13).replace(/[T-]/g, '/');
    const stamp = hour.slice(0, 13).replaceAll('-', '') + 'Z';
    const identity = createHash('sha256').update(claim.ids.join('\n')).digest('hex');
    const key = `raw/renfe/${head.source}/${datePath}/${stamp}-${identity}.tar.zst`;
    let rawBytes = 0;
    const metadata: Record<string, unknown>[] = [];
    const entries = [];
    const staticObjects = new Set<string>();
    for (const record of records) {
      const { payload } = record;
      let object: string | null = null;
      if (payload && record.source === 'gtfs-static' && record.metadata.outcome === 'success') {
        object = `static/renfe/${payload.descriptor.sha256}.zip`;
        if (!staticObjects.has(object)) {
          // Validate the local ZIP before attempting its immutable publication.
          for await (const chunk of verifiedFile(payload.path, payload.descriptor, signal)) { void chunk; }
          await publishArchiveObject(this.#options.store, object, payload.path, payload.descriptor, signal);
          staticObjects.add(object);
        }
      } else if (payload) {
        object = `${record.id}.bin`;
        rawBytes += payload.descriptor.size;
        entries.push({ name: object, ...payload });
      }
      metadata.push({ ...record.metadata, id: record.id, object });
    }
    if (rawBytes > (records.length === 1 ? MAX_MEMBER_BYTES : MAX_BATCH_BYTES)) throw new ArchiveIntegrityError('archive claim exceeds staging limit');
    await rm(this.#bundle, { force: true });
    const descriptor = await writeTarZstd(this.#bundle, [{ name: 'metadata.jsonl', bytes: Buffer.from(metadata.map(record => JSON.stringify(record)).join('\n') + '\n') }, ...entries], signal);
    await syncPath(this.#bundle);
    const staged: Claim = { ...claim, phase: 'staged', key, descriptor };
    await writeArchiveJson(this.#claim, staged);
    return staged;
  }

  async processOne(signal?: AbortSignal): Promise<{ key: string; descriptor: ArchiveDescriptor } | null> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const previous = await readArchiveJson(this.#claim, 32768).catch((error: unknown) => { if (!missing(error)) throw error; return undefined; });
    let claim = previous ? readClaim(previous) : await this.#select(signal);
    if (!claim) return null;
    if (claim.phase === 'claimed') {
      try {
        claim = await this.#stage(claim, signal);
      } catch (error) {
        if (error instanceof InvalidLocalPayload) {
          const id = claim.ids.find(id => join(this.#ready, id, 'payload.bin') === error.path);
          if (id) {
            await this.#isolate(id);
            await this.#abandonUnstagedClaim();
          }
        }
        throw error;
      }
    }
    const { key, descriptor } = claim;
    if (!key || !descriptor) throw new ArchiveIntegrityError('archive claim is missing its descriptor');
    if (claim.phase !== 'verified') {
      // Verify staging before an immutable PUT: a damaged local bundle must not poison an object key.
      for await (const chunk of verifiedFile(this.#bundle, descriptor, signal)) { void chunk; }
      await publishArchiveObject(this.#options.store, key, this.#bundle, descriptor, signal);
      await writeArchiveJson(this.#claim, { ...claim, phase: 'verified' });
    }
    await writeArchiveJson(join(this.stateDir, 'last-confirmed.json'), { atMs: this.#options.now?.() ?? Date.now(), key, ...descriptor });
    // The verified journal survives a reboot during partial cleanup. No upload is repeated in that case.
    for (const id of claim.ids) await rm(join(this.#ready, id), { recursive: true, force: true });
    await syncPath(this.#ready);
    await rm(this.#bundle, { force: true });
    await rm(this.#claim, { force: true });
    await syncPath(this.stateDir);
    return { key, descriptor };
  }
}
