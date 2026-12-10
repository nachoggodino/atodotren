import type { Pool, PoolClient } from 'pg';

import { applyCancellation } from './reducer.js';
import { emptyReplay, reduceEvidence, replayEvidencePages, topologySignature, type CanonicalCheckpointCache, type EvidenceVersion } from './checkpoint.js';
import { metadataProvenance, summarizeEvidence, type EvidenceRow } from './evidence-replay.js';
export { selectJourneyProvenance } from './evidence-replay.js';
export type { EvidenceProvenanceInput, JourneyProvenance } from './evidence-replay.js';
import { persistCanonicalStops } from './stop-writer.js';
import type { CanonicalReport, EvidenceStatus } from './types.js';

export const DEFAULT_ALGORITHM_VERSION = 'canonical-v1';

interface JourneyKeyRow {
  feed_version_id: string;
  source_trip_id: string;
  service_date: string;
  start_time: string | null;
}

interface StaticRow {
  network_id: string;
  timezone: string;
  line_id: string;
  branch_id: string;
  direction_id: number | null;
  service_pattern_id: string;
  scheduled_start_seconds: number;
  scheduled_end_seconds: number;
  mapped_stops: string;
  arrival_stops: string;
  topology?: [number, string][];
}

interface StopRow {
  stop_sequence: number;
  scheduled_arrival_at: Date;
}

interface JourneyRow {
  id: string;
  finalized_at: Date | null;
  repair_version: number;
  canonical_algorithm_version: string;
  opportunity_source: 'realtime_evidence' | 'static_timetable';
}

export interface CanonicalizeOptions {
  readonly pool: Pool;
  readonly serviceDate?: string;
  readonly limit?: number;
  readonly rebuild?: boolean;
  readonly algorithmVersion?: string;
  readonly repairVersion?: number;
  readonly repairReason?: string;
  readonly onError?: (error: unknown) => void;
  readonly checkpointCache?: CanonicalCheckpointCache;
}

export interface CloseOptions {
  readonly pool: Pool;
  readonly now?: Date;
  readonly graceSeconds?: number;
  readonly serviceDate?: string;
  readonly limit?: number;
  readonly algorithmVersion?: string;
}

interface MutableReport {
  command: CanonicalReport['command'];
  journeysCreated: number;
  journeysUpdated: number;
  journeysClosed: number;
  journeyStopsMaterialized: number;
  statuses: Record<EvidenceStatus, number>;
  discrepancyCount: number;
  ignoredStaleEvidence: number;
  ignoredDuplicateEvidence: number;
  unresolvedInput: number;
  ambiguousInput: number;
  algorithmVersion: string;
  repairVersion: number;
  durationMs: number;
  errors: Record<string, number>;
}

function createReport(command: CanonicalReport['command'], algorithmVersion: string, repairVersion = 0): MutableReport {
  return {
    command, journeysCreated: 0, journeysUpdated: 0, journeysClosed: 0,
    journeyStopsMaterialized: 0,
    statuses: { pending: 0, reported_only: 0, observed_presence: 0, skipped: 0, canceled: 0, missing_evidence: 0 },
    discrepancyCount: 0, ignoredStaleEvidence: 0, ignoredDuplicateEvidence: 0,
    unresolvedInput: 0, ambiguousInput: 0, algorithmVersion, repairVersion, durationMs: 0, errors: {},
  };
}

function classifyError(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === '23503' || code === '23514' || code === 'P0001') return 'lineage_or_constraint';
  if (code === '42P01' || code === '3F000') return 'migration_missing';
  return 'database';
}

function keyText(key: JourneyKeyRow): string {
  return `${key.feed_version_id}\u001f${key.source_trip_id}\u001f${key.service_date}\u001f${key.start_time ?? ''}`;
}


async function beginLocked(client: PoolClient, key: JourneyKeyRow, versioned: boolean): Promise<void> {
  await client.query(versioned ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
  if (versioned) await client.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS SHARE MODE');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [keyText(key)]);
}

async function processKey(
  client: PoolClient,
  key: JourneyKeyRow,
  algorithmVersion: string,
  repairVersion: number,
  repairReason: string | undefined,
  report: MutableReport,
  versioned: boolean,
  checkpointCache: CanonicalCheckpointCache | undefined,
): Promise<void> {
  try {
    await beginLocked(client, key, versioned);
    const bounded = versioned && repairVersion === 0 && checkpointCache !== undefined;
    const evidenceArgs = [key.feed_version_id, key.source_trip_id, key.service_date, key.start_time] as const;
    const cacheKey = JSON.stringify([...evidenceArgs, algorithmVersion]);
    await client.query('SELECT core.ensure_journey_partitions($1::date)', [key.service_date]);
    const staticResult = await client.query<StaticRow>(`
      SELECT version.network_id, network.timezone, route_map.line_id, pattern_map.branch_id,
        trip.direction_id, pattern_map.service_pattern_id,
        min(stop_time.arrival_seconds)::integer AS scheduled_start_seconds,
        max(stop_time.arrival_seconds)::integer AS scheduled_end_seconds,
        count(station_map.station_id)::text AS mapped_stops,
        count(*)::text AS arrival_stops${bounded ? `, jsonb_agg(jsonb_build_array(
          stop_time.stop_sequence,core.service_instant($3::date,stop_time.arrival_seconds,network.timezone))
          ORDER BY stop_time.stop_sequence) AS topology` : ''}
      FROM gtfs_static.trip AS trip
      JOIN gtfs_static.feed_version AS version ON version.id = trip.feed_version_id
      JOIN core.network AS network ON network.id = version.network_id
      JOIN gtfs_static.route_line_map AS route_map
        ON route_map.feed_version_id = trip.feed_version_id AND route_map.route_id = trip.route_id
      JOIN gtfs_static.trip_pattern_map AS pattern_map
        ON pattern_map.feed_version_id = trip.feed_version_id AND pattern_map.trip_id = trip.trip_id
      JOIN gtfs_static.stop_time AS stop_time
        ON stop_time.feed_version_id = trip.feed_version_id AND stop_time.trip_id = trip.trip_id
       AND stop_time.arrival_seconds IS NOT NULL
      LEFT JOIN gtfs_static.stop_station_map AS station_map
        ON station_map.feed_version_id = stop_time.feed_version_id AND station_map.stop_id = stop_time.stop_id
      WHERE trip.feed_version_id = $1 AND trip.trip_id = $2
      GROUP BY version.network_id, network.timezone, route_map.line_id, pattern_map.branch_id,
        trip.direction_id, pattern_map.service_pattern_id
    `, [key.feed_version_id, key.source_trip_id, ...(bounded ? [key.service_date] : [])]);
    const staticRow = staticResult.rows[0];
    if (staticRow === undefined || staticRow.mapped_stops !== staticRow.arrival_stops) {
      report.unresolvedInput += 1;
      await client.query('ROLLBACK');
      return;
    }
    const versionInfo = versioned ? (await client.query<EvidenceVersion>(`
      SELECT version::text,prefix_version::text,
        ${bounded ? `(SELECT string_agg(relid::oid::text||':'||pg_relation_filenode(relid)::text,',' ORDER BY relid::oid)
          FROM pg_partition_tree('ingest.stop_evidence') WHERE isleaf)` : 'NULL::text'} AS partition_identity
      FROM ingest.journey_evidence_version
      WHERE service_date=$3::date AND feed_version_id=$1 AND source_trip_id=$2
        AND start_time IS NOT DISTINCT FROM $4
    `, [...evidenceArgs])).rows[0] : undefined;
    const version = versionInfo?.version ?? null;
    let fullRows: EvidenceRow[] | undefined;
    let replay: Awaited<ReturnType<typeof replayEvidencePages>> | undefined;
    let topology: string | undefined;
    if (bounded && staticRow.topology !== undefined) {
      const stops = staticRow.topology.map(([stop_sequence, at]) => ({ stop_sequence, scheduled_arrival_at: new Date(at) }));
      topology = topologySignature(stops);
      const previous = versionInfo === undefined ? undefined : checkpointCache.get(cacheKey, versionInfo, topology);
      replay = await replayEvidencePages(client, evidenceArgs, stops, previous);
    } else {
      const evidenceResult = await client.query<EvidenceRow>(`
      SELECT captured_at, ingest.sha256_to_hex(idempotency_key) AS idempotency_key, stop_sequence, renfe_arrival_time,
        renfe_arrival_delay, trip_relationship, stop_relationship, source_timestamp,
        matching_method, matching_version, evidence_classification, start_date_source
      FROM ingest.stop_evidence
      WHERE feed_version_id = $1 AND source_trip_id = $2 AND service_date = $3::date
        AND start_time IS NOT DISTINCT FROM $4
      ORDER BY captured_at, id
    `, [...evidenceArgs]);
      fullRows = evidenceResult.rows;
    }
    const metadata = replay?.metadata ?? summarizeEvidence(fullRows ?? []);
    const firstEvidence = metadata.first;
    const lastEvidence = metadata.last;
    if (firstEvidence === undefined || lastEvidence === undefined) {
      if (repairVersion > 0) {
        report.errors.repair_evidence_unavailable = (report.errors.repair_evidence_unavailable ?? 0) + 1;
      }
      checkpointCache?.forget(cacheKey);
      await client.query('ROLLBACK');
      return;
    }
    const provenance = metadataProvenance(metadata);
    const journeyResult = await client.query<JourneyRow>(`
      SELECT id, finalized_at, repair_version, canonical_algorithm_version, opportunity_source
      FROM core.journey
      WHERE service_date = $1::date AND network_id = $2 AND source_trip_id = $4
        AND (
          (feed_version_id = $3 AND start_time IS NOT DISTINCT FROM $5)
          OR (
            opportunity_source = 'static_timetable'
            AND line_id = $6 AND branch_id = $7 AND direction IS NOT DISTINCT FROM $8
            AND service_pattern_id = $9 AND scheduled_start_seconds = $10
            AND scheduled_end_seconds = $11
          )
        )
      ORDER BY (feed_version_id = $3 AND start_time IS NOT DISTINCT FROM $5) DESC,
        (opportunity_source = 'static_timetable') DESC
      LIMIT 1
      FOR UPDATE
    `, [key.service_date, staticRow.network_id, key.feed_version_id, key.source_trip_id, key.start_time,
      staticRow.line_id, staticRow.branch_id, staticRow.direction_id, staticRow.service_pattern_id,
      staticRow.scheduled_start_seconds, staticRow.scheduled_end_seconds]);
    let journey = journeyResult.rows[0];
    const repairedClosedAt = journey?.finalized_at ?? null;
    if (journey?.finalized_at !== null && journey !== undefined) {
      const claimingExpectedOpportunity = journey.opportunity_source === 'static_timetable';
      if (repairVersion === 0 && !claimingExpectedOpportunity) {
        await client.query('ROLLBACK');
        return;
      }
      if (!claimingExpectedOpportunity &&
        (repairVersion <= journey.repair_version || algorithmVersion === journey.canonical_algorithm_version || repairReason === undefined)) {
        await client.query('ROLLBACK');
        report.errors.closed_requires_repair = (report.errors.closed_requires_repair ?? 0) + 1;
        return;
      }
      await client.query(`
        UPDATE core.journey SET lifecycle_status = 'open', finalized_at = NULL,
          canonical_algorithm_version = $3, repair_version = $4,
          repaired_at = CASE WHEN $4::integer > 0 THEN clock_timestamp() ELSE NULL END,
          repair_reason = CASE WHEN $4::integer > 0 THEN $5 ELSE NULL END,
          start_time = $6,
          feed_version_id = CASE WHEN opportunity_source = 'static_timetable'
            THEN $9 ELSE feed_version_id END,
          opportunity_source = CASE WHEN opportunity_source = 'static_timetable'
            THEN 'realtime_evidence' ELSE opportunity_source END,
          first_evidence_at = CASE WHEN opportunity_source = 'static_timetable' THEN $7 ELSE first_evidence_at END,
          last_evidence_at = CASE WHEN opportunity_source = 'static_timetable' THEN $8 ELSE last_evidence_at END,
          revision = revision + 1, updated_at = clock_timestamp()
        WHERE service_date = $1::date AND id = $2
      `, [key.service_date, journey.id, algorithmVersion, repairVersion,
        claimingExpectedOpportunity ? 'late evidence claimed timetable opportunity' : repairReason,
        key.start_time, firstEvidence.captured_at, lastEvidence.captured_at, key.feed_version_id]);
      await client.query(`
        UPDATE core.journey_stop SET
          renfe_arrival_at = NULL, renfe_arrival_delay_seconds = NULL,
          derived_delay_seconds = NULL, delay_discrepancy_seconds = NULL,
          selected_delay_seconds = NULL, selected_delay_source = NULL,
          evidence_status = CASE WHEN first_stopped_presence_at IS NULL THEN 'pending' ELSE 'observed_presence' END,
          evidence_first_captured_at = NULL, evidence_selected_captured_at = NULL,
          evidence_selected_source_at = NULL, evidence_selected_idempotency_key = NULL,
          stop_relationship = 'SCHEDULED', finalized_at = NULL,
          canonical_algorithm_version = $3, repair_version = $4, repaired_at = clock_timestamp(),
          revision = revision + 1, updated_at = clock_timestamp()
        WHERE service_date = $1::date AND journey_id = $2
      `, [key.service_date, journey.id, algorithmVersion, repairVersion]);
      journey = {
        ...journey,
        finalized_at: null,
        repair_version: repairVersion,
        canonical_algorithm_version: algorithmVersion,
        opportunity_source: claimingExpectedOpportunity ? 'realtime_evidence' : journey.opportunity_source,
      };
    }
    if (journey === undefined) {
      const inserted = await client.query<JourneyRow>(`
        INSERT INTO core.journey (
          service_date, network_id, feed_version_id, source_trip_id, start_time, start_date_source,
          line_id, branch_id, direction, service_pattern_id, scheduled_start_seconds,
          scheduled_end_seconds, scheduled_start_at, scheduled_end_at, trip_relationship,
          matching_method, matching_version, matching_confidence, canonical_algorithm_version,
          first_evidence_at, last_evidence_at
        ) VALUES (
          $1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
          core.service_instant($1::date, $11, $13), core.service_instant($1::date, $12, $13),
          $14, $15, $16, $17, $18, $19, $20
        ) RETURNING id, finalized_at, repair_version, canonical_algorithm_version, opportunity_source
      `, [
        key.service_date, staticRow.network_id, key.feed_version_id, key.source_trip_id, key.start_time,
        provenance.startDateSource, staticRow.line_id, staticRow.branch_id, staticRow.direction_id,
        staticRow.service_pattern_id, staticRow.scheduled_start_seconds, staticRow.scheduled_end_seconds,
        staticRow.timezone, lastEvidence.trip_relationship, provenance.matchingMethod,
        provenance.matchingVersion, provenance.matchingConfidence,
        algorithmVersion, firstEvidence.captured_at, lastEvidence.captured_at,
      ]);
      journey = inserted.rows[0];
      if (journey === undefined) throw new Error('Journey insert returned no identity');
      report.journeysCreated += 1;
    } else {
      report.journeysUpdated += 1;
    }
    const materialized = await client.query(`
      INSERT INTO core.journey_stop (
        service_date, journey_id, stop_sequence, station_id, feed_version_id, source_trip_id,
        source_stop_id, scheduled_arrival_seconds, scheduled_arrival_at, matching_method,
        matching_version, canonical_algorithm_version, repair_version, repaired_at
      )
      SELECT $1::date, $2, stop_time.stop_sequence, station_map.station_id,
        stop_time.feed_version_id, stop_time.trip_id, stop_time.stop_id, stop_time.arrival_seconds,
        core.service_instant($1::date, stop_time.arrival_seconds, $5), $6, $7, $8, $9,
        CASE WHEN $9::integer > 0 THEN clock_timestamp() ELSE NULL END
      FROM gtfs_static.stop_time AS stop_time
      JOIN gtfs_static.stop_station_map AS station_map
        ON station_map.feed_version_id = stop_time.feed_version_id AND station_map.stop_id = stop_time.stop_id
      WHERE stop_time.feed_version_id = $3 AND stop_time.trip_id = $4
        AND stop_time.arrival_seconds IS NOT NULL
      ON CONFLICT (service_date, journey_id, stop_sequence) DO NOTHING
    `, [key.service_date, journey.id, key.feed_version_id, key.source_trip_id, staticRow.timezone,
      provenance.matchingMethod, provenance.matchingVersion, algorithmVersion, repairVersion]);
    report.journeyStopsMaterialized += materialized.rowCount ?? 0;
    const stopResult = await client.query<StopRow>(`
      SELECT stop_sequence, scheduled_arrival_at
      FROM core.journey_stop WHERE service_date = $1::date AND journey_id = $2 ORDER BY stop_sequence
    `, [key.service_date, journey.id]);
    const actualTopology = topologySignature(stopResult.rows);
    if (replay !== undefined && actualTopology !== topology) {
      // A claimed static opportunity or unexpected topology difference must
      // reduce against the actual materialized stops, never cached GTFS rows.
      replay = await replayEvidencePages(client, evidenceArgs, stopResult.rows);
    }
    if (replay === undefined) {
      replay = emptyReplay(stopResult.rows);
      for (const row of fullRows ?? []) reduceEvidence(replay, row);
    }
    const { states, counts, canceled } = replay;
    report.unresolvedInput += replay.unresolved;
    const lifecycle = canceled ? applyCancellation([...states.values()]) : 'open';
    if (!canceled && repairedClosedAt !== null) {
      for (const state of states.values()) {
        if (state.status === 'pending') state.status = 'missing_evidence';
      }
    }
    report.ignoredStaleEvidence += counts.stale;
    report.ignoredDuplicateEvidence += counts.duplicate;
    for (const state of states.values()) {
      report.statuses[state.status] += 1;
      if (state.discrepancy !== null && state.discrepancy !== 0) report.discrepancyCount += 1;
    }
    await persistCanonicalStops(client, key.service_date, journey.id, states.values(),
      algorithmVersion, repairVersion, provenance.matchingMethod, provenance.matchingVersion);
    const finalize = canceled ? lastEvidence.captured_at : repairedClosedAt;
    if (finalize !== null) {
      await client.query(`UPDATE core.journey_stop SET finalized_at = $3
        WHERE service_date = $1::date AND journey_id = $2`, [key.service_date, journey.id, finalize]);
    }
    await client.query(`
      UPDATE core.journey SET trip_relationship = $3, lifecycle_status = $4,
        first_evidence_at = LEAST(COALESCE(first_evidence_at, $5), $5),
        last_evidence_at = GREATEST(COALESCE(last_evidence_at, $6), $6),
        finalized_at = $7, canonical_algorithm_version = $8,
        start_date_source = $10, matching_method = $11, matching_version = $12,
        matching_confidence = $13, opportunity_source = 'realtime_evidence', start_time = $14,
        repair_version = GREATEST(repair_version, $9),
        repaired_at = CASE WHEN $9::integer > 0 THEN COALESCE(repaired_at, clock_timestamp()) ELSE repaired_at END,
        revision = revision + 1, updated_at = clock_timestamp()${versioned ? ', evidence_version = $15::bigint' : ''}
      WHERE service_date = $1::date AND id = $2
    `, [key.service_date, journey.id, lastEvidence.trip_relationship,
      canceled ? lifecycle : (finalize === null ? 'open' : 'closed'), firstEvidence.captured_at, lastEvidence.captured_at,
      finalize, algorithmVersion, repairVersion, provenance.startDateSource,
      provenance.matchingMethod, provenance.matchingVersion, provenance.matchingConfidence, key.start_time, ...(versioned ? [version] : [])]);
    if (finalize !== null) report.journeysClosed += 1;
    await client.query('COMMIT');
    if (bounded && versionInfo !== undefined && finalize === null && actualTopology === topology) {
      checkpointCache.remember(cacheKey, versionInfo, actualTopology, replay);
    } else checkpointCache?.forget(cacheKey);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

// The pre-0037 upgrade fixture and a rolling deployment can still use the
// original discovery path. Never try to use a partial schema.
const versionCapability = new WeakMap<Pool, Promise<boolean>>();

async function supportsEvidenceVersions(pool: Pool): Promise<boolean> {
  const existing = versionCapability.get(pool);
  if (existing !== undefined) return existing;
  const pending = pool.query<{ available: boolean }>(
    "SELECT to_regclass('ingest.journey_evidence_version') IS NOT NULL AS available",
  ).then(result => result.rows[0]?.available === true);
  versionCapability.set(pool, pending);
  try {
    return await pending;
  } catch (error) {
    versionCapability.delete(pool);
    throw error;
  }
}

export async function canonicalizeJourneys(options: CanonicalizeOptions): Promise<CanonicalReport> {
  const started = performance.now();
  const algorithmVersion = options.algorithmVersion ?? DEFAULT_ALGORITHM_VERSION;
  const repairVersion = options.repairVersion ?? 0;
  const command = repairVersion > 0 ? 'repair-journeys' : 'canonicalize';
  const report = createReport(command, algorithmVersion, repairVersion);
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError('limit must be from 1 through 10000');
  if ((repairVersion > 0) !== (options.repairReason !== undefined)) {
    throw new RangeError('repairVersion and repairReason must be provided together');
  }
  if (repairVersion > 0 && options.serviceDate === undefined) {
    throw new RangeError('repair requires an explicit serviceDate');
  }
  const versioned = await supportsEvidenceVersions(options.pool);
  const unresolved = await options.pool.query<{ count: string }>(`
    SELECT count(*)::text FROM ingest.stop_evidence WHERE service_date IS NULL
  `);
  report.unresolvedInput = Number(unresolved.rows[0]?.count ?? 0);
  const keys = repairVersion > 0
    ? await options.pool.query<JourneyKeyRow>(`
        SELECT journey.feed_version_id, journey.source_trip_id,
          journey.service_date::text, journey.start_time
        FROM core.journey AS journey
        WHERE journey.service_date = $1::date AND journey.finalized_at IS NOT NULL
          AND journey.opportunity_source = 'realtime_evidence'
          AND journey.repair_version < $3
          AND journey.canonical_algorithm_version <> $4
        ORDER BY EXISTS (
          SELECT 1 FROM ingest.stop_evidence AS evidence
          WHERE evidence.feed_version_id = journey.feed_version_id
            AND evidence.source_trip_id = journey.source_trip_id
            AND evidence.service_date = journey.service_date
            AND evidence.start_time IS NOT DISTINCT FROM journey.start_time
        ) DESC, journey.feed_version_id, journey.source_trip_id, journey.start_time
        LIMIT $2
      `, [options.serviceDate, limit, repairVersion, algorithmVersion])
    : versioned && options.rebuild !== true
    ? await options.pool.query<JourneyKeyRow>(`
        SELECT v.feed_version_id,v.source_trip_id,v.service_date::text,v.start_time
        FROM ingest.journey_evidence_version v
        WHERE ($1::date IS NULL OR v.service_date=$1::date)
          AND (NOT EXISTS (
            SELECT 1 FROM core.journey j WHERE j.service_date=v.service_date
              AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM v.start_time
          ) OR EXISTS (
            SELECT 1 FROM core.journey j WHERE j.service_date=v.service_date
              AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM v.start_time
              AND (j.opportunity_source='static_timetable' OR
                (j.finalized_at IS NULL AND j.evidence_version IS DISTINCT FROM v.version))
          ))
          AND EXISTS (
            SELECT 1 FROM ingest.stop_evidence e WHERE e.service_date=v.service_date
              AND e.feed_version_id=v.feed_version_id AND e.source_trip_id=v.source_trip_id
              AND e.start_time IS NOT DISTINCT FROM v.start_time
          )
        ORDER BY v.service_date,v.feed_version_id,v.source_trip_id,v.start_time LIMIT $2
      `, [options.serviceDate ?? null, limit])
    : await options.pool.query<JourneyKeyRow>(`
        SELECT DISTINCT evidence.feed_version_id, evidence.source_trip_id,
          evidence.service_date::text, evidence.start_time
        FROM ingest.stop_evidence AS evidence
        WHERE evidence.service_date IS NOT NULL AND ($1::date IS NULL OR evidence.service_date = $1::date)
          AND ($3::boolean OR NOT EXISTS (
            SELECT 1 FROM core.journey AS journey
            WHERE journey.service_date = evidence.service_date
              AND journey.feed_version_id = evidence.feed_version_id
              AND journey.source_trip_id = evidence.source_trip_id
              AND journey.start_time IS NOT DISTINCT FROM evidence.start_time
          ) OR EXISTS (
            SELECT 1 FROM core.journey AS journey
            WHERE journey.service_date = evidence.service_date
              AND journey.feed_version_id = evidence.feed_version_id
              AND journey.source_trip_id = evidence.source_trip_id
              AND journey.start_time IS NOT DISTINCT FROM evidence.start_time
              AND (
                journey.opportunity_source = 'static_timetable'
                OR (journey.finalized_at IS NULL AND evidence.captured_at > journey.last_evidence_at)
              )
          ))
        ORDER BY service_date, feed_version_id, source_trip_id, start_time
        LIMIT $2
      `, [options.serviceDate ?? null, limit, options.rebuild ?? false]);
  if (repairVersion > 0 && keys.rows.length === 0) {
    const targetState = await options.pool.query<{ closed_count: string; incompatible_count: string }>(`
      SELECT count(*)::text AS closed_count,
        count(*) FILTER (
          WHERE NOT (
            repair_version = $2 AND canonical_algorithm_version = $3
          ) AND NOT (
            repair_version < $2 AND canonical_algorithm_version <> $3
          )
        )::text AS incompatible_count
      FROM core.journey
      WHERE service_date = $1::date AND finalized_at IS NOT NULL
    `, [options.serviceDate, repairVersion, algorithmVersion]);
    const state = targetState.rows[0];
    if (Number(state?.closed_count ?? 0) === 0) {
      report.errors.repair_target_not_found = 1;
    } else if (Number(state?.incompatible_count ?? 0) > 0) {
      report.errors.closed_requires_repair = Number(state?.incompatible_count ?? 0);
    }
  }
  for (const key of keys.rows) {
    const client = await options.pool.connect();
    try {
      await processKey(client, key, algorithmVersion, repairVersion, options.repairReason, report, versioned, options.checkpointCache);
    } catch (error) {
      options.onError?.(error);
      const classification = classifyError(error);
      report.errors[classification] = (report.errors[classification] ?? 0) + 1;
    } finally {
      client.release();
    }
  }
  report.durationMs = Math.round(performance.now() - started);
  return report;
}

export async function closeJourneys(options: CloseOptions): Promise<CanonicalReport> {
  const started = performance.now();
  const algorithmVersion = options.algorithmVersion ?? DEFAULT_ALGORITHM_VERSION;
  const report = createReport('close-journeys', algorithmVersion);
  const now = options.now ?? new Date();
  const graceSeconds = options.graceSeconds ?? 7200;
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(graceSeconds) || graceSeconds < 0 || graceSeconds > 86_400) {
    throw new RangeError('graceSeconds must be from 0 through 86400');
  }
  const versioned = await supportsEvidenceVersions(options.pool);
  const client = await options.pool.connect();
  try {
    await client.query('BEGIN');
    const eligible = await client.query<{ service_date: string; id: string }>(`
      SELECT j.service_date::text, j.id FROM core.journey j
      WHERE j.finalized_at IS NULL AND j.scheduled_end_at + make_interval(secs => $1) <= $2
        AND ($3::date IS NULL OR j.service_date = $3::date)
        AND NOT EXISTS (
          SELECT 1 FROM ingest.stop_evidence e
          WHERE e.service_date=j.service_date AND e.feed_version_id=j.feed_version_id
            AND e.source_trip_id=j.source_trip_id AND e.start_time IS NOT DISTINCT FROM j.start_time
            AND (j.last_evidence_at IS NULL OR e.captured_at > j.last_evidence_at)
        )
        ${versioned ? `AND NOT EXISTS (
          SELECT 1 FROM ingest.journey_evidence_version v
          WHERE v.service_date=j.service_date AND v.feed_version_id=j.feed_version_id
            AND v.source_trip_id=j.source_trip_id AND v.start_time IS NOT DISTINCT FROM j.start_time
            AND v.version IS DISTINCT FROM j.evidence_version
            AND EXISTS (SELECT 1 FROM ingest.stop_evidence e
              WHERE e.service_date=v.service_date AND e.feed_version_id=v.feed_version_id
                AND e.source_trip_id=v.source_trip_id AND e.start_time IS NOT DISTINCT FROM v.start_time)
        )` : ''}
      ORDER BY j.scheduled_end_at, j.id FOR UPDATE OF j SKIP LOCKED LIMIT $4
    `, [graceSeconds, now, options.serviceDate ?? null, limit]);
    for (const journey of eligible.rows) {
      const changed = await client.query<{ evidence_status: EvidenceStatus }>(`
        UPDATE core.journey_stop SET
          evidence_status = CASE WHEN evidence_status = 'pending' THEN 'missing_evidence' ELSE evidence_status END,
          finalized_at = $3, updated_at = clock_timestamp()
        WHERE service_date = $1::date AND journey_id = $2
        RETURNING evidence_status
      `, [journey.service_date, journey.id, now]);
      for (const row of changed.rows) report.statuses[row.evidence_status] += 1;
      await client.query(`UPDATE core.journey SET lifecycle_status = 'closed', finalized_at = $3,
        revision = revision + 1, updated_at = clock_timestamp()
        WHERE service_date = $1::date AND id = $2`, [journey.service_date, journey.id, now]);
      report.journeysClosed += 1;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    const classification = classifyError(error);
    report.errors[classification] = (report.errors[classification] ?? 0) + 1;
  } finally {
    client.release();
  }
  report.durationMs = Math.round(performance.now() - started);
  return report;
}
