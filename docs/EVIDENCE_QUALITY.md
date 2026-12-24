# Incoming evidence quality

The worker checks Madrid service instants after matching, before SQLite spooling or PostgreSQL writes. The timetable conversion supports service times after midnight. The rules below are conservative ingestion heuristics, not limits on a passenger's delay.

- Quarantine an arrival more than 12 hours before its scheduled call. When only a delay is available, use the implied arrival for this check.
- Check for day rollover when the call is still more than 12 hours away, the ETA is 23–25 hours from capture, and the explicit ETA differs from schedule without a matching reported delay. A relative delay alone cannot establish a date rollover. Also quarantine a prediction more than 20 hours ahead of both capture and schedule. Preserve the existing diagnostic for predictions over 20 hours ahead of capture with a delay discrepancy over 20 hours.
- Quarantine a matched STOPPED_AT more than 12 hours before the call or more than 12 hours in the future relative to both capture and feed publication. Withhold both the live vehicle update and the first-presence candidate. A later valid observation remains eligible.
- Keep cancellation and skipped-stop semantics. Never shift a timestamp by a day, substitute a presence for an ETA, or infer a replacement train.

Filtered payloads remain subject to normal retention. Quarantine records use ingest.quarantined_entity and reason codes quality.arrival_day_mismatch, quality.arrival_time_far_future and quality.presence_day_mismatch. A matched entity can contain valid and quarantined calls. Matching counts are independent of admission. The normalization benchmark inspects raw candidates, while normalize_one applies admission before returning a writable batch.

The worker includes ingest.evidence_quality events in the evidenceQuality array of the existing ingest.cycle stderr record on the first nonempty batch of scheduled Madrid updates, changes in the presence of arrival time or delay across such batches, and temporal quarantines. Counts refer to one batch. A transition indicates a change in observed fields, not proof of an upstream schema change. Empty batches do not reset the baseline. Restarting the process resets it.

No historical rewrite or schema migration. Already queued envelopes retain the decision made at capture. A future valid long-range prediction resembling a day rollover may be held until a subsequent coherent update arrives. Monitor quarantine volume when enabling the worker.
