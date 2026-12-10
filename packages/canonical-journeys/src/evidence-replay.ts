import type { CanonicalEvidence } from './types.js';

export interface EvidenceRow {
  captured_at: Date;
  idempotency_key: string;
  stop_sequence: number | null;
  renfe_arrival_time: string | null;
  renfe_arrival_delay: number | null;
  trip_relationship: string;
  stop_relationship: string;
  source_timestamp: string | null;
  matching_method: string;
  matching_version: string;
  evidence_classification: CanonicalEvidence['classification'];
  start_date_source: 'provided' | 'inferred';
}

export interface EvidenceProvenanceInput {
  readonly capturedAt: Date;
  readonly idempotencyKey: string;
  readonly startDateSource: 'provided' | 'inferred';
  readonly matchingMethod: string;
  readonly matchingVersion: string;
}

export interface JourneyProvenance {
  readonly startDateSource: 'provided' | 'inferred';
  readonly matchingMethod: string;
  readonly matchingVersion: string;
  readonly matchingConfidence: number;
}


interface Metadata {
  first: EvidenceRow | undefined;
  last: EvidenceRow | undefined;
  winner: EvidenceProvenanceInput | undefined;
  provided: boolean;
}

export function emptyMetadata(): Metadata {
  return { first: undefined, last: undefined, winner: undefined, provided: false };
}

function consider(metadata: Metadata, item: EvidenceProvenanceInput): void {
  metadata.provided ||= item.startDateSource === 'provided';
  const matching = metadata.winner;
  if (matching === undefined) {
    metadata.winner = item;
    return;
  }
  const strength = Number(item.matchingMethod.includes('exact')) - Number(matching.matchingMethod.includes('exact'));
  const captured = item.capturedAt.getTime() - matching.capturedAt.getTime();
  if (strength > 0 || (strength === 0 && (captured > 0 ||
    (captured === 0 && item.idempotencyKey.localeCompare(matching.idempotencyKey) > 0)))) {
    metadata.winner = item;
  }
}

export function addMetadata(metadata: Metadata, row: EvidenceRow): void {
  metadata.first ??= row;
  metadata.last = row;
  consider(metadata, {
    capturedAt: row.captured_at,
    idempotencyKey: row.idempotency_key,
    startDateSource: row.start_date_source,
    matchingMethod: row.matching_method,
    matchingVersion: row.matching_version,
  });
}

export function metadataProvenance(metadata: Metadata): JourneyProvenance {
  const matching = metadata.winner;
  if (matching === undefined) throw new RangeError('Journey provenance requires evidence');
  return {
    startDateSource: metadata.provided ? 'provided' : 'inferred',
    matchingMethod: matching.matchingMethod,
    matchingVersion: matching.matchingVersion,
    matchingConfidence: matching.matchingMethod.includes('exact') ? 1 : 0.85,
  };
}

export function selectJourneyProvenance(evidence: Iterable<EvidenceProvenanceInput>): JourneyProvenance {
  const metadata = emptyMetadata();
  for (const item of evidence) consider(metadata, item);
  return metadataProvenance(metadata);
}

export function summarizeEvidence(rows: Iterable<EvidenceRow>): Metadata {
  const metadata = emptyMetadata();
  for (const row of rows) addMetadata(metadata, row);
  return metadata;
}

export function asEvidence(row: EvidenceRow): CanonicalEvidence {
  return {
    classification: row.evidence_classification,
    stopSequence: row.stop_sequence,
    capturedAt: row.captured_at,
    sourceTimestamp: row.source_timestamp === null ? null : Number(row.source_timestamp),
    idempotencyKey: row.idempotency_key,
    arrivalTime: row.renfe_arrival_time === null ? null : Number(row.renfe_arrival_time),
    arrivalDelay: row.renfe_arrival_delay,
    stopRelationship: row.stop_relationship,
  };
}

