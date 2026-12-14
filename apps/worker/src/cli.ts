#!/usr/bin/env node
import { executeMilestone5Cli } from './m5-cli.js';

const args = process.argv.slice(2);
if (['ingest', 'maintain', 'replay'].includes(args[0] ?? '')) {
  process.stderr.write('Ingestion and automatic maintenance run in Rust. Spool replay is automatic in the native worker.\n');
  process.exitCode = 2;
} else {
  void executeMilestone5Cli(args).then((code) => {
    process.exitCode ??= code;
  });
}
