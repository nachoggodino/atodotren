import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createR2ArchiveStore } from './archive-store.js';
import { writeArchiveJson } from './archive-state.js';
import { ArchiveUploader, archiveErrorCode, readArchiveJson } from './archive-uploader.js';

const ATTEMPT_TIMEOUT_MS = 10 * 60_000;

function numberSetting(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} is outside ${min}–${max}`);
  return value;
}

function oldTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (process.argv.length > 3 || (mode !== undefined && mode !== '--once' && mode !== '--healthcheck')) {
    throw new Error('usage: archive-cli [--once|--healthcheck]');
  }
  const spool = process.env.ARCHIVE_SPOOL_PATH ?? '/spool/archive';
  const stateDir = join(spool, 'uploader');
  const statusPath = join(stateDir, 'status.json');
  const pollMs = numberSetting('ARCHIVE_POLL_MS', 30_000, 1_000, 60_000);
  // Status is informational, never the source of truth for claim recovery.
  const old = await readArchiveJson(statusPath, 4096).catch(() => undefined);
  const oldStatus = old?.schemaVersion === 1 ? old : undefined;
  if (mode === '--healthcheck') {
    const lastHeartbeat = oldTimestamp(oldStatus?.heartbeatAtMs);
    const now = Date.now();
    if (!lastHeartbeat || lastHeartbeat > now || now - lastHeartbeat > ATTEMPT_TIMEOUT_MS + 2 * pollMs + 300_000) throw new Error('archive heartbeat is stale');
    return;
  }
  const confirmed = await readArchiveJson(join(stateDir, 'last-confirmed.json'), 4096).catch(() => undefined);
  const uploader = new ArchiveUploader({ spool, store: createR2ArchiveStore(process.env),
    settleMs: numberSetting('ARCHIVE_SETTLE_MS', 90_000, 0, 900_000) });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  let lastConfirmedAtMs = oldTimestamp(confirmed?.atMs) ?? oldTimestamp(oldStatus?.lastConfirmedAtMs);
  let failureSinceAtMs = oldTimestamp(oldStatus?.failureSinceAtMs);
  let lastError = ['integrity', 'disk-full', 'processing'].some(code => code === oldStatus?.lastError) ? String(oldStatus?.lastError) : null;
  let failures = 0;
  async function heartbeat(): Promise<void> {
    const { pendingBytes, pendingRecords, oldestPendingAt } = uploader.backlog;
    await writeArchiveJson(statusPath, {
      schemaVersion: 1, heartbeatAtMs: Date.now(), lastConfirmedAtMs, queuedBytes: pendingBytes, queuedRecords: pendingRecords,
      oldestPendingAtMs: oldestPendingAt ? Date.parse(oldestPendingAt) : null, lastError, failureSinceAtMs,
    });
  }

  while (!shutdown.signal.aborted) {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)]);
    // An exhausted disk can prevent writing the status file. Do not mask an otherwise recoverable upload.
    await heartbeat().catch(() => { console.error('archive_status_write_failed'); });
    let key: string | null = null;
    try {
      const result = await uploader.processOne(signal);
      key = result?.key ?? null;
      if (result) {
        lastConfirmedAtMs = Date.now();
        console.log(JSON.stringify({ event: 'archive_object_verified', key, ...result.descriptor }));
      }
      if (key || failures) await uploader.refreshBacklog(signal);
      lastError = null;
      failureSinceAtMs = null;
      failures = 0;
    } catch (error) {
      if (shutdown.signal.aborted) return;
      lastError = archiveErrorCode(error);
      failureSinceAtMs ??= Date.now();
      failures++;
      await uploader.refreshBacklog(signal).catch(() => undefined);
      console.error(JSON.stringify({ event: 'archive_attempt_failed', code: lastError }));
    }
    await heartbeat().catch(() => { console.error('archive_status_write_failed'); });
    if (mode === '--once') { process.exitCode = failures ? 1 : 0; return; }
    const delay = failures ? Math.min(300_000, pollMs * 2 ** Math.min(failures - 1, 8)) : key ? 1000 : pollMs;
    await sleep(delay, undefined, { signal: shutdown.signal }).catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  // Configuration failures are useful, but untrusted remote errors are handled in the daemon without logging details.
  console.error(error instanceof Error ? error.message : 'archive failed to start');
  process.exitCode = 1;
});
