UPDATE core.journey_stop SET
          renfe_arrival_at = NULL, renfe_arrival_delay_seconds = NULL,
          derived_delay_seconds = NULL, delay_discrepancy_seconds = NULL,
          selected_delay_seconds = NULL, selected_delay_source = NULL,
          evidence_status = CASE WHEN first_stopped_presence_at IS NULL THEN 'pending' ELSE 'observed_presence' END,
          evidence_first_captured_at = NULL, evidence_selected_captured_at = NULL,
          evidence_selected_source_at = NULL, evidence_selected_idempotency_key = NULL,
          stop_relationship = 'SCHEDULED', finalized_at = NULL,
          canonical_algorithm_version = $3::text, repair_version = $4::text::integer, repaired_at = clock_timestamp(),
          revision = revision + 1, updated_at = clock_timestamp()
        WHERE service_date = $1::text::date AND journey_id = $2::text::bigint
