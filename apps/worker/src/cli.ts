#!/usr/bin/env node
import { executeMilestone5Cli } from './m5-cli.js';

const args = process.argv.slice(2);
const referenceDaemon = args[0] === 'ingest';

function isLocalReference(): boolean {
  if (process.env.ATODOTREN_TS_REFERENCE !== 'true') return false;
  try {
    const url = new URL(process.env.DATABASE_URL ?? '');
    return ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]', 'postgres'].includes(url.hostname);
  } catch {
    return false;
  }
}

// The TypeScript CLI retains administrative operations and local reference
// fixtures. Never start the retired production daemons against Neon.
if (args[0] === 'maintain' || (referenceDaemon && !isLocalReference())) {
  process.stderr.write('Ingestion and automatic maintenance run in Rust. Only historical ingestion fixtures may explicitly enable local TypeScript reference execution.\n');
  process.exitCode = 2;
} else {
  void executeMilestone5Cli(args).then((code) => {
    process.exitCode ??= code;
  });
}
