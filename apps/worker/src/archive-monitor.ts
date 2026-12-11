import { open } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_STATUS_BYTES = 4096;
const HEARTBEAT_LIMIT_MS = 12 * 60_000;
// The first attempt of an hour can legitimately wait one hour to be bundled.
const BACKLOG_LIMIT_MS = 2 * 60 * 60_000;
const FAILURE_GRACE_MS = 5 * 60_000;
const CAPTURE_RECOVERY_MS = 30 * 60_000;

interface ArchiveObservation {
  readonly key: string;
  readonly active: boolean | null;
  readonly detail: string;
}

export async function collectArchiveObservations(spool: string, now: Date): Promise<readonly ArchiveObservation[]> {
  const [uploader, rejected] = await Promise.all([
    readSmallJson(join(spool, 'uploader', 'status.json')),
    readSmallJson(join(spool, 'capture-last-rejected.json')),
  ]);
  return archiveObservations(uploader, rejected, now.getTime());
}

export function archiveObservations(
  uploader: unknown,
  rejected: unknown,
  nowMs: number,
): readonly ArchiveObservation[] {
  const status = object(uploader);
  const age = (value: unknown) => {
    const time = count(value);
    return time === null || time > nowMs ? null : nowMs - time;
  };
  const lastConfirmation = status?.lastConfirmedAtMs;
  const queued = status?.queuedBytes;
  const backlog = age(status?.oldestPendingAtMs);
  const failure = age(status?.failureSinceAtMs);
  const heartbeat = age(status?.heartbeatAtMs);
  const current = status?.schemaVersion === 1 && heartbeat !== null && heartbeat <= HEARTBEAT_LIMIT_MS;
  const compact = [
    age(lastConfirmation) === null ? 'Last confirmation: unavailable' : 'Last confirmation: ' + new Date(lastConfirmation as number).toISOString(),
    'Pending bytes: ' + (count(queued) ?? 'unavailable'),
    'Oldest pending age: ' + (backlog === null ? 'unavailable' : Math.floor(backlog / 60_000) + ' min'),
  ].join(' · ');
  const rejectionAge = age(object(rejected)?.atMs);
  return [
    { key: 'archive.unavailable', active: !current, detail: 'No recent archive uploader heartbeat. ' + compact },
    {
      key: 'archive.backlog',
      active: current ? backlog !== null && backlog > BACKLOG_LIMIT_MS : null,
      detail: 'Archive backlog is older than two hours. ' + compact,
    },
    {
      key: 'archive.transfer',
      active: current
        ? status?.lastError === 'integrity' || (failure !== null && failure > FAILURE_GRACE_MS)
        : null,
      detail: (status?.lastError === 'integrity' ? 'Remote or local archive integrity verification failed. '
        : 'Archive processing or upload is failing. ') + compact,
    },
    {
      key: 'archive.capture_rejected',
      active: rejectionAge !== null && rejectionAge <= CAPTURE_RECOVERY_MS,
      detail: 'A new archival capture was rejected. Existing backlog was preserved, but archival coverage may have a gap. ' + compact,
    },
  ];
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function readSmallJson(path: string): Promise<unknown> {
  try {
    const file = await open(path, 'r');
    try {
      if (!(await file.stat()).isFile()) return null;
      const buffer = Buffer.alloc(MAX_STATUS_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_STATUS_BYTES) return null;
      return JSON.parse(buffer.toString('utf8', 0, bytesRead)) as unknown;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
