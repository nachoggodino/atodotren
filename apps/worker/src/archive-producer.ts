import { join } from 'node:path';
import { createLogger } from '@atodotren/observability';
import { openArchiveCapture } from './archive-capture.js';
import type { ProducerMessage } from './archive-queue.js';
import { writeArchiveJson } from './archive-state.js';

const logger = createLogger({ service: 'archive-producer', level: 'info', output: process.stderr });
const intervals = JSON.parse(process.env.ARCHIVE_INTERVALS!) as Record<string, number>;
const status = {
  schemaVersion: 1, startedAtMs: Date.now(), intervals,
  committed: {} as Record<string, number>,
};
let missedWhileUnavailable = false;
let archive: Awaited<ReturnType<typeof openArchiveCapture>>;

// The parent sends the next request only after our acknowledgement. Retry a
// failed open on the next poll, even if the spool was missing at startup.
async function processAttempt(message: ProducerMessage): Promise<void> {
  archive ??= await openArchiveCapture(process.env, logger);
  if (!archive) {
    missedWhileUnavailable = true;
    return;
  }
  if (missedWhileUnavailable || message === 'rejected') {
    await archive.onError(new Error('One or more attempts missed while the archive queue or spool was unavailable'));
    missedWhileUnavailable = false;
    if (message === 'rejected') return;
  }
  try {
    await archive.realtime(message);
  } catch (error) {
    await archive.onError(error);
    await archive.close();
    archive = undefined;
    return;
  }
  // An archived HTTP failure is still evidence that capture is functioning.
  status.committed[message.kind] = message.observedAt.getTime();
  await writeArchiveJson(join(process.env.ARCHIVE_SPOOL_PATH!, 'producer.json'), status);
}

process.on('message', (message: ProducerMessage) => {
  void processAttempt(message).catch((error: unknown) => {
    logger.error('archive.producer.failed', 'Archive producer failed', { error });
  }).finally(() => { if (process.connected) process.send?.('done'); });
});
process.once('disconnect', () => { void archive?.close(); });
