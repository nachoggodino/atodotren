import type { FeedAttempt } from '@atodotren/gtfs-realtime';
import type { StaticArchiveHook } from '@atodotren/gtfs-static';
import type { createLogger } from '@atodotren/observability';

import { ArchiveSpool, archiveSpoolOptions, type ArchiveOutcome, type ArchiveSource } from './archive-spool.js';

type Logger = ReturnType<typeof createLogger>;
type RejectionReporter = (error: unknown) => Promise<void>;

interface ArchiveCapture {
  readonly realtime: (event: FeedAttempt) => Promise<void>;
  readonly static: StaticArchiveHook;
  readonly onError: RejectionReporter;
  readonly close: () => Promise<void>;
}

const archiveSources: Record<FeedAttempt['kind'], ArchiveSource> = {
  trip_updates: 'trip-updates',
  vehicle_positions: 'vehicle-positions',
  service_alerts: 'service-alerts',
};

function outcome(error: string | undefined, httpStatus: number | undefined): ArchiveOutcome {
  if (error === undefined) return 'success';
  if (error === 'response_too_large' || error === 'archive.download_size.limit') return 'too-large';
  if (httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300)) return 'http-error';
  return 'transport-error';
}

export async function openArchiveCapture(environment: NodeJS.ProcessEnv, logger: Logger): Promise<ArchiveCapture | undefined> {
  let spool: ArchiveSpool;
  try {
    const options = archiveSpoolOptions(environment);
    if (options === undefined) return undefined;
    spool = await ArchiveSpool.open(options);
  } catch (error) {
    logger.error('archive.capture.unavailable', 'Archive spool unavailable; operational ingestion remains enabled', { error });
    return undefined;
  }

  // Rate-limit writing the incident marker during a long outage, not the structured logs.
  let markerAt = Number.NEGATIVE_INFINITY;
  const onError: RejectionReporter = async (error) => {
    logger.error('archive.capture.rejected', 'Original response was not committed to the archive spool', { error });
    const now = Date.now();
    if (now - markerAt < 30_000) return;
    markerAt = now;
    try {
      await spool.recordRejection(now);
    } catch (markerError) {
      logger.error('archive.capture.alert_unavailable', 'Could not write the archive incident marker', { error: markerError });
    }
  };
  let lastRecovery = Number.NEGATIVE_INFINITY;
  const recover = async (): Promise<void> => {
    const now = Date.now();
    if (now - lastRecovery < 5 * 60_000) return;
    lastRecovery = now;
    try {
      const incomplete = await spool.recover(now);
      if (incomplete > 0) await onError(new Error(`${incomplete} interrupted archive captures need review`));
    } catch (error) {
      await onError(error);
    }
  };
  await recover();

  let pending = Promise.resolve();
  let closing = false;
  const capture = (event: Parameters<ArchiveSpool['capture']>[0]): Promise<void> => {
    if (closing) return Promise.reject(new Error('Archive capture is shutting down'));
    const next = pending.then(async () => {
      await recover();
      await spool.capture(event);
    });
    pending = next.catch(() => undefined);
    return next;
  };

  return {
    onError,
    close: async () => {
      closing = true;
      await pending;
      spool.close();
    },
    realtime: (event) => capture({
      source: archiveSources[event.kind],
      url: event.url,
      observedAt: event.observedAt,
      attempt: event.attempt,
      outcome: outcome(event.error, event.httpStatus),
      ...(event.httpStatus === undefined ? {} : { httpStatus: event.httpStatus }),
      ...(event.error === undefined ? {} : { error: event.error }),
      ...(event.body === undefined ? {} : { payload: event.body }),
    }),
    static: {
      hasVersion: (url, sha256) => spool.hasStatic(url, sha256),
      capture: (event) => capture({
        source: 'gtfs-static',
        url: event.url,
        observedAt: event.observedAt,
        outcome: outcome(event.error, event.httpStatus),
        ...(event.httpStatus === undefined ? {} : { httpStatus: event.httpStatus }),
        ...(event.error === undefined ? {} : { error: event.error }),
        ...(event.result === undefined ? {} : { payload: event.result }),
      }),
      onError,
    },
  };
}
