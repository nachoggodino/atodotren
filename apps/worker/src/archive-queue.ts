import { fork, type ChildProcess } from 'node:child_process';
import type { RealtimeConfig } from '@atodotren/config';
import type { FeedAttempt } from '@atodotren/gtfs-realtime';
import type { Logger } from '@atodotren/observability';
import { MAX_MEMBER_BYTES } from './archive-limits.js';

export type ProducerMessage = FeedAttempt | 'rejected';

// Includes the one in-flight request. Coalesce incident writes so an outage
// cannot create a second unbounded queue of rejection notifications.
export class CaptureQueue {
  #tail = Promise.resolve();
  #records = 0;
  #bytes = 0;
  #reporting = false;
  #closed = false;

  constructor(
    private readonly persist: (message: ProducerMessage) => Promise<void>,
    private readonly failed: (error: unknown) => void,
  ) {}

  enqueue(event: FeedAttempt): void {
    const bytes = event.body?.byteLength ?? 0;
    if (this.#closed || this.#records >= 8 || this.#bytes + bytes > MAX_MEMBER_BYTES) {
      this.failed(new Error(bytes > MAX_MEMBER_BYTES ? 'Archive response exceeds 64 MiB' : 'Archive queue full or closed'));
      if (!this.#closed && !this.#reporting) {
        this.#reporting = true;
        this.#tail = this.#tail.then(() => this.persist('rejected')).catch(this.failed)
          .finally(() => { this.#reporting = false; });
      }
      return;
    }
    this.#records++;
    this.#bytes += bytes;
    this.#tail = this.#tail.then(() => this.persist(event)).catch(this.failed).finally(() => {
      this.#records--;
      this.#bytes -= bytes;
    });
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.#tail;
  }
}

export function openRealtimeArchive(environment: NodeJS.ProcessEnv, config: RealtimeConfig, logger: Logger, shutdownMs: number) {
  if (!environment.ARCHIVE_SPOOL_PATH) return undefined;
  const intervals = {
    ...(config.tripUpdates.enabled ? { trip_updates: config.cycleIntervalMs } : {}),
    ...(config.vehiclePositions.enabled ? { vehicle_positions: config.cycleIntervalMs } : {}),
    ...(config.serviceAlerts.enabled ? { service_alerts: Math.max(config.alertIntervalMs, config.cycleIntervalMs) } : {}),
  };
  const failed = (error: unknown) => logger.error('archive.capture.rejected', 'Realtime archive coverage may have a gap', { error });
  let child: ChildProcess | undefined;
  let stopped = false;
  let abortWrite: (() => void) | undefined;
  function start(): ChildProcess {
    // Separate event loop and libuv pool. Pass no database, SMTP or R2 credentials.
    const writer = fork(new URL('./archive-producer.js', import.meta.url), {
      serialization: 'advanced', execArgv: [], env: {
        ARCHIVE_SPOOL_PATH: environment.ARCHIVE_SPOOL_PATH,
        ARCHIVE_SPOOL_MAX_BYTES: environment.ARCHIVE_SPOOL_MAX_BYTES,
        ARCHIVE_SPOOL_MIN_FREE_BYTES: environment.ARCHIVE_SPOOL_MIN_FREE_BYTES,
        ARCHIVE_INTERVALS: JSON.stringify(intervals),
      },
    });
    writer.on('error', failed);
    writer.once('exit', () => { if (child === writer) child = undefined; });
    return writer;
  }

  const queue = new CaptureQueue(message => new Promise<void>((resolve, reject) => {
    if (stopped) return reject(new Error('Archive drain timed out'));
    const writer = child ??= start();
    let settled = false;
    function finish(error?: Error | null) {
      if (settled) return;
      settled = true;
      abortWrite = undefined;
      clearTimeout(timer);
      writer.off('message', done);
      writer.off('exit', exited);
      writer.off('error', finish);
      if (error) reject(error);
      else resolve();
    }
    function done() { finish(); }
    function exited() { finish(new Error('Archive producer exited before acknowledgment')); }
    abortWrite = () => {
      writer.kill('SIGKILL');
      if (writer.connected) writer.disconnect();
      writer.unref();
      finish(new Error('Archive producer stalled or exceeded the shutdown deadline'));
    };
    const timer = setTimeout(abortWrite, 60_000);
    writer.once('message', done);
    writer.once('exit', exited);
    writer.once('error', finish);
    try {
      writer.send(message, error => { if (error) finish(error); });
    } catch (error) {
      finish(error instanceof Error ? error : new Error('Archive IPC failed'));
    }
  }), failed);

  return {
    realtime: (event: FeedAttempt) => {
      queue.enqueue(event);
      return Promise.resolve();
    },
    close: async () => {
      const deadline = setTimeout(() => {
        stopped = true;
        abortWrite?.();
      }, Math.min(5000, Math.floor(shutdownMs / 2)));
      try {
        await queue.close();
      } finally {
        clearTimeout(deadline);
        if (child?.connected) child.disconnect();
      }
    },
  };
}
