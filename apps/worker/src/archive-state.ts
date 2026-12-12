import { open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function syncPath(path: string): Promise<void> {
  const fd = await open(path, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}

export async function writeArchiveJson(path: string, value: unknown): Promise<void> {
  const fd = await open(`${path}.tmp`, 'w', 0o600);
  try {
    await fd.writeFile(`${JSON.stringify(value)}\n`);
    await fd.sync();
  } finally { await fd.close(); }
  await rename(`${path}.tmp`, path);
  await syncPath(dirname(path));
}
