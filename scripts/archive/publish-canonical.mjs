#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { createR2ArchiveStore, publishArchiveObject } from '../../apps/worker/dist/archive-store.js';

const exporter = fileURLToPath(new URL('./canonical.py', import.meta.url));

export async function publishCanonicalBundle(store, directory, options = {}) {
  const { python = 'python3', signal } = options;
  // Validate both Parquet objects before sending anything. Keep the manifest
  // bytes checked again below so a locally changed directory cannot change
  // either the verified dataset metadata or the final immutable key.
  const verified = JSON.parse(execFileSync(python, [exporter, 'verify', directory], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000,
  }));
  const manifestPath = join(directory, 'manifest.json');
  const bytes = await readFile(manifestPath);
  const manifestHash = createHash('sha256').update(bytes).digest('hex');
  if (basename(directory) !== manifestHash) throw new Error('Verified archive manifest changed before publication');
  // Python stdout used the same parsed object with preserved key order.
  if (JSON.stringify(JSON.parse(bytes)) !== JSON.stringify(verified)) {
    throw new Error('Verified archive metadata changed before publication');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(verified.service_date)) throw new Error('Invalid archive service date');
  const prefix = `canonical/${verified.service_date.replaceAll('-', '/')}/${manifestHash}`;
  for (const name of ['journeys.parquet', 'stops.parquet']) {
    const { bytes: size, sha256 } = verified.files[name];
    await publishArchiveObject(store, `${prefix}/${name}`, join(directory, name), { size, sha256 }, signal);
  }
  // The R2 manifest is committed last, only after both Parquet objects have
  // passed their remote read-back verification. A failure leaves no new
  // committed manifest; retry uses the same keys and never overwrites.
  const manifestKey = `${prefix}/manifest.json`;
  await publishArchiveObject(store, manifestKey, manifestPath, { size: bytes.length, sha256: manifestHash }, signal);
  return manifestKey;
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [directory, ...remaining] = process.argv.slice(2);
  if (!directory || remaining.length !== 0) {
    console.error('Usage: node scripts/archive/publish-canonical.mjs <verified bundle directory>');
    process.exitCode = 2;
  } else {
    try {
      console.log(await publishCanonicalBundle(createR2ArchiveStore(process.env), directory, {
        python: process.env.ARCHIVE_PYTHON,
        signal: globalThis.AbortSignal.timeout(600_000),
      }));
    } catch (error) {
      // Do not print a provider response or endpoint, which may contain secrets.
      console.error(`Canonical archive not confirmed (${error instanceof Error ? error.name : 'UnknownError'}); verify local bundle and retry.`);
      process.exitCode = 1;
    }
  }
}
