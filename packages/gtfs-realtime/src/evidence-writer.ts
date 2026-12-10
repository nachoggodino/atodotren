import type { PoolClient } from 'pg';
import type { StopEvidenceOperation } from './types.js';

export const EVIDENCE_BATCH_SIZE = 128;

export async function acceptEvidence(client: PoolClient, operation: StopEvidenceOperation): Promise<boolean> {
  const state = await client.query(`
    INSERT INTO ingest.evidence_state (
      evidence_key, evidence_checksum, last_idempotency_key, updated_at
    ) VALUES (ingest.evidence_key_from_text($1), ingest.sha256_from_hex($2), ingest.sha256_from_hex($3), $4)
    ON CONFLICT (evidence_key) DO UPDATE SET
      evidence_checksum = EXCLUDED.evidence_checksum,
      last_idempotency_key = EXCLUDED.last_idempotency_key,
      updated_at = EXCLUDED.updated_at
    WHERE ingest.evidence_state.evidence_checksum IS DISTINCT FROM EXCLUDED.evidence_checksum
      AND ingest.evidence_state.updated_at <= EXCLUDED.updated_at
  `, [operation.evidenceKey, operation.evidenceChecksum, operation.idempotencyKey, operation.capturedAt]);
  return state.rowCount !== 0;
}

// Preserve the per-key dedup decisions and input order. Only the raw
// append is grouped; both state and raw observations share the poll transaction.
export async function insertEvidenceBatch(
  client: PoolClient, operations: readonly StopEvidenceOperation[],
): Promise<void> {
  if (operations.length === 0) return;
  if (operations.length > EVIDENCE_BATCH_SIZE) throw new RangeError('Evidence batch exceeds limit');
  const parameters = operations.flatMap((operation) => [
    operation.capturedAt, operation.idempotencyKey, operation.evidenceKey, operation.evidenceChecksum,
    operation.feedKind, operation.feedVersionId, operation.sourceTripId, operation.serviceDate ?? null,
    operation.startTime ?? null, operation.startDateSource, operation.stopId ?? null,
    operation.stopSequence ?? null, operation.stationId ?? null, operation.arrivalTime ?? null,
    operation.arrivalDelay ?? null, operation.tripRelationship, operation.stopRelationship,
    operation.sourceTimestamp ?? null, operation.matchingMethod, operation.matchingVersion,
    operation.classification,
  ]);
  const tuple = (index: number): string => {
    const parameter = (column: number): string => '$' + String(index * 21 + column);
    return `(${parameter(1)}, ingest.sha256_from_hex(${parameter(2)}),
      ingest.evidence_key_from_text(${parameter(3)}), ingest.sha256_from_hex(${parameter(4)}),
      ${Array.from({ length: 17 }, (_, column) => parameter(column + 5)).join(', ')})`;
  };
  await client.query(`
    INSERT INTO ingest.stop_evidence (
      captured_at, idempotency_key, evidence_key, evidence_checksum, feed_kind,
      feed_version_id, source_trip_id, service_date, start_time, start_date_source,
      stop_id, stop_sequence, station_id, renfe_arrival_time, renfe_arrival_delay,
      trip_relationship, stop_relationship, source_timestamp,
      matching_method, matching_version, evidence_classification
    ) VALUES ${operations.map((_, index) => tuple(index)).join(', ')}
    ON CONFLICT (captured_at, idempotency_key) DO NOTHING
  `, parameters);
}
