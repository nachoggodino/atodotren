import { mkdir, opendir, rename, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { syncPath } from './archive-state.js';

// Preserve the whole record, including any fragments. Only the operator can
// clear this incident after inspecting the original files.
export async function quarantine(spool: string, record: string, id: string): Promise<void> {
  const target = join(spool, 'quarantine');
  await mkdir(target, { recursive: true, mode: 0o700 });
  await syncPath(spool);
  const destination = join(target, id);
  const existing = await lstat(destination).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  });
  if (existing) throw new Error('Archive quarantine destination already exists');
  await rename(record, destination);
  await syncPath(target);
  await syncPath(dirname(record));
}

export async function hasQuarantine(spool: string): Promise<boolean | null> {
  try {
    const directory = await opendir(join(spool, 'quarantine'));
    try {
      return (await directory.read()) !== null;
    } finally {
      await directory.close();
    }
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? false : null;
  }
}
