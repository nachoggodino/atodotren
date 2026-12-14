import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The native worker owns spool creation, expiry, queue mutations and recovery.
 * Administrative doctor can inspect an existing file without writing it. */
export function inspectSpool(path: string, maxBytes: number): {
  readonly path: string;
  readonly writable: boolean;
  readonly sizeBytes: number;
  readonly maxBytes: number;
  readonly pendingCount: number;
  readonly droppedCount: number;
} {
  const sizeBytes = [path, path + '-wal', path + '-shm']
    .reduce((sum, file) => sum + (existsSync(file) ? statSync(file).size : 0), 0);
  if (!existsSync(path)) {
    return { path, writable: false, sizeBytes, maxBytes, pendingCount: 0, droppedCount: 0 };
  }
  let writable = false;
  try {
    accessSync(path, constants.W_OK);
    accessSync(dirname(path), constants.W_OK);
    writable = true;
  } catch {
    // Permission inspection is advisory; it does not attempt a write.
  }
  const database = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    const pending = database.prepare('SELECT count(*) AS value FROM pending_operation').get();
    const dropped = database.prepare('SELECT COALESCE(sum(dropped_count),0) AS value FROM dropped_operation').get();
    return { path, writable, sizeBytes, maxBytes,
      pendingCount: Number(pending?.value ?? 0), droppedCount: Number(dropped?.value ?? 0) };
  } finally {
    database.close();
  }
}
