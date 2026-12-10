import { Buffer } from 'node:buffer';
import type { PoolClient } from 'pg';

import { addMetadata, asEvidence, emptyMetadata, type EvidenceRow } from './evidence-replay.js';
import { applyStopEvidence, emptyStop } from './reducer.js';
import type { CanonicalStopState } from './types.js';

const PAGE_SIZE = 128;
const MAX_ENTRIES = 128;
const MAX_SERIALIZED_BYTES = 1024 * 1024;
const MAX_CACHED_STOPS = 256;

export interface ReplayStop {
  stop_sequence: number;
  scheduled_arrival_at: Date;
}
interface PagedEvidenceRow extends EvidenceRow {
  checkpoint_capture: string;
  checkpoint_id: string;
}
export interface EvidenceVersion {
  version: string;
  prefix_version: string;
  partition_identity: string | null;
}

type Cursor = readonly [string, string];

interface Replay {
  states: Map<number, CanonicalStopState>;
  metadata: ReturnType<typeof emptyMetadata>;
  counts: { stale: number; duplicate: number };
  unresolved: number;
  canceled: boolean;
  cursor: Cursor | null;
}

interface Entry {
  version: EvidenceVersion;
  topology: string;
  replay: Replay;
  bytes: number;
}

export function topologySignature(stops: readonly ReplayStop[]): string {
  return JSON.stringify(stops.map(s => [s.stop_sequence, s.scheduled_arrival_at.toISOString()]));
}

export function emptyReplay(stops: readonly ReplayStop[]): Replay {
  return {
    states: new Map(stops.map(s => [s.stop_sequence, emptyStop(s.stop_sequence, s.scheduled_arrival_at)])),
    metadata: emptyMetadata(), counts: { stale: 0, duplicate: 0 }, unresolved: 0, canceled: false, cursor: null,
  };
}

function cloneReplay(replay: Replay): Replay {
  return { ...replay, states: new Map([...replay.states].map(([k, v]) => [k, { ...v }])),
    metadata: { ...replay.metadata }, counts: { ...replay.counts } };
}

// The existing reducer remains the only source of canonical business rules.
export function reduceEvidence(replay: Replay, row: EvidenceRow): void {
  const evidence = asEvidence(row);
  if (evidence.classification === 'trip_cancellation') replay.canceled = true;
  else if (evidence.stopSequence !== null) {
    const state = replay.states.get(evidence.stopSequence);
    if (state === undefined) replay.unresolved += 1;
    else applyStopEvidence(state, evidence, replay.counts);
  }
}

/** Per-maintenance-process cache. Raw observation arrays are never retained.
 * The serialized budget is an accounting bound, not a V8 RSS guarantee.
 * Bind an instance to one database/pool and discard it after a database restore.
 */
export class CanonicalCheckpointCache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private invalidations = 0;

  snapshot(): { entries: number; bytes: number; hits: number; misses: number; invalidations: number } {
    return { entries: this.entries.size, bytes: this.bytes, hits: this.hits,
      misses: this.misses, invalidations: this.invalidations };
  }

  forget(key: string): void {
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      this.bytes -= entry.bytes;
      this.entries.delete(key);
    }
  }

  get(key: string, version: EvidenceVersion, topology: string): { replay: Replay; unchanged: boolean } | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    if (entry.topology !== topology || entry.version.prefix_version !== version.prefix_version ||
        entry.version.partition_identity !== version.partition_identity) {
      this.invalidations += 1;
      this.forget(key);
      return undefined;
    }
    this.hits += 1;
    // Touch the LRU, but never mutate the retained pre-cancellation state.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { replay: cloneReplay(entry.replay), unchanged: entry.version.version === version.version };
  }

  remember(key: string, version: EvidenceVersion, topology: string, replay: Replay): void {
    this.forget(key);
    if (replay.states.size > MAX_CACHED_STOPS || replay.cursor === null) return;
    const bytes = Buffer.byteLength(JSON.stringify([key, version, topology,
      { ...replay, states: [...replay.states] }]));
    if (bytes > MAX_SERIALIZED_BYTES) return;
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_SERIALIZED_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    this.entries.set(key, { version, topology, replay: cloneReplay(replay), bytes });
    this.bytes += bytes;
  }
}

const EVIDENCE_PAGE = `
  SELECT captured_at, ingest.sha256_to_hex(idempotency_key) AS idempotency_key, stop_sequence, renfe_arrival_time,
    renfe_arrival_delay, trip_relationship, stop_relationship, source_timestamp,
    matching_method, matching_version, evidence_classification, start_date_source,
    captured_at::text AS checkpoint_capture,id::text AS checkpoint_id
  FROM ingest.stop_evidence
  WHERE feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date
    AND start_time IS NOT DISTINCT FROM $4
    AND ($5::timestamptz IS NULL OR (captured_at,id)>($5::timestamptz,$6::bigint))
  ORDER BY captured_at, id LIMIT 128
`;

// Caller holds the raw parent ACCESS SHARE lock and a repeatable-read
// snapshot for the version, every page, and the final canonical writes.
export async function replayEvidencePages(
  client: PoolClient,
  args: readonly [string, string, string, string | null],
  stops: readonly ReplayStop[],
  previous?: { replay: Replay; unchanged: boolean },
): Promise<Replay> {
  const replay = previous?.replay ?? emptyReplay(stops);
  if (previous?.unchanged === true) return replay;
  for (;;) {
    const page = await client.query<PagedEvidenceRow>(EVIDENCE_PAGE, [...args, ...(replay.cursor ?? [null, null])]);
    for (const row of page.rows) {
      addMetadata(replay.metadata, row);
      reduceEvidence(replay, row);
      replay.cursor = [row.checkpoint_capture, row.checkpoint_id];
    }
    if (page.rows.length < PAGE_SIZE) return replay;
  }
}
