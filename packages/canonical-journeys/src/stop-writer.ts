import type { PoolClient } from 'pg';
import type { CanonicalStopState } from './types.js';

// Bound each payload even for unusually long timetable patterns. Ordinary
// Cercanías journeys fit in one statement. The transaction remains atomic.
const STOP_WRITE_BATCH_SIZE = 128;

const UPDATE_STOPS = `
  UPDATE core.journey_stop AS s SET
    renfe_arrival_at = v.renfe_arrival_at,
    renfe_arrival_delay_seconds = v.renfe_arrival_delay_seconds,
    derived_delay_seconds = v.derived_delay_seconds,
    delay_discrepancy_seconds = v.delay_discrepancy_seconds,
    first_stopped_presence_at = COALESCE(s.first_stopped_presence_at, v.first_stopped_presence_at),
    selected_delay_seconds = v.selected_delay_seconds,
    selected_delay_source = v.selected_delay_source,
    evidence_status = v.evidence_status,
    evidence_first_captured_at = v.evidence_first_captured_at,
    evidence_selected_captured_at = v.evidence_selected_captured_at,
    evidence_selected_source_at = v.evidence_selected_source_at,
    evidence_selected_idempotency_key = v.evidence_selected_idempotency_key,
    stop_relationship = v.stop_relationship,
    canonical_algorithm_version = v.canonical_algorithm_version,
    repair_version = GREATEST(s.repair_version, v.repair_version),
    matching_method = v.matching_method,
    matching_version = v.matching_version,
    repaired_at = CASE WHEN v.repair_version > 0 THEN COALESCE(s.repaired_at, clock_timestamp()) ELSE s.repaired_at END,
    updated_at = clock_timestamp()
  FROM jsonb_to_recordset($3::jsonb) AS v(
    stop_sequence integer,
    renfe_arrival_at timestamptz,
    renfe_arrival_delay_seconds integer,
    derived_delay_seconds integer,
    delay_discrepancy_seconds integer,
    first_stopped_presence_at timestamptz,
    selected_delay_seconds integer,
    selected_delay_source text,
    evidence_status text,
    evidence_first_captured_at timestamptz,
    evidence_selected_captured_at timestamptz,
    evidence_selected_source_at timestamptz,
    evidence_selected_idempotency_key text,
    stop_relationship text,
    canonical_algorithm_version text,
    repair_version integer,
    matching_method text,
    matching_version text
  )
  WHERE s.service_date = $1::date AND s.journey_id = $2::bigint
    AND s.stop_sequence = v.stop_sequence
    AND (v.repair_version > 0 OR ROW(
      s.renfe_arrival_at,
      s.renfe_arrival_delay_seconds,
      s.derived_delay_seconds,
      s.delay_discrepancy_seconds,
      s.first_stopped_presence_at,
      s.selected_delay_seconds,
      s.selected_delay_source,
      s.evidence_status,
      s.evidence_first_captured_at,
      s.evidence_selected_captured_at,
      s.evidence_selected_source_at,
      s.evidence_selected_idempotency_key,
      s.stop_relationship,
      s.canonical_algorithm_version,
      s.repair_version,
      s.matching_method,
      s.matching_version
    ) IS DISTINCT FROM ROW(
      v.renfe_arrival_at,
      v.renfe_arrival_delay_seconds,
      v.derived_delay_seconds,
      v.delay_discrepancy_seconds,
      COALESCE(s.first_stopped_presence_at, v.first_stopped_presence_at),
      v.selected_delay_seconds,
      v.selected_delay_source,
      v.evidence_status,
      v.evidence_first_captured_at,
      v.evidence_selected_captured_at,
      v.evidence_selected_source_at,
      v.evidence_selected_idempotency_key,
      v.stop_relationship,
      v.canonical_algorithm_version,
      GREATEST(s.repair_version, v.repair_version),
      v.matching_method,
      v.matching_version
    ))
`;

/** Persist the exact effective canonical fields, leaving unchanged stops alone.
 *  updated_at now records an actual stop mutation, not every journey replay.
 *  Explicit repairs always write, including the original repair metadata.
 */
export async function persistCanonicalStops(
  client: PoolClient,
  serviceDate: string,
  journeyId: string,
  states: Iterable<CanonicalStopState>,
  algorithmVersion: string,
  repairVersion: number,
  matchingMethod: string,
  matchingVersion: string,
): Promise<void> {
  let batch: Record<string, unknown>[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    await client.query(UPDATE_STOPS, [serviceDate, journeyId, JSON.stringify(batch)]);
    batch = [];
  };
  for (const state of states) {
    batch.push({
      stop_sequence: state.stopSequence,
      renfe_arrival_at: state.renfeArrivalAt,
      renfe_arrival_delay_seconds: state.providedDelay,
      derived_delay_seconds: state.derivedDelay,
      delay_discrepancy_seconds: state.discrepancy,
      first_stopped_presence_at: state.firstPresenceAt,
      selected_delay_seconds: state.selectedDelay,
      selected_delay_source: state.selectedDelaySource,
      evidence_status: state.status,
      evidence_first_captured_at: state.firstCapturedAt,
      evidence_selected_captured_at: state.selectedCapturedAt,
      evidence_selected_source_at: state.selectedSourceAt,
      evidence_selected_idempotency_key: state.selectedIdempotencyKey,
      stop_relationship: state.stopRelationship,
      canonical_algorithm_version: algorithmVersion,
      repair_version: repairVersion,
      matching_method: matchingMethod,
      matching_version: matchingVersion,
    });
    if (batch.length === STOP_WRITE_BATCH_SIZE) await flush();
  }
  await flush();
}
