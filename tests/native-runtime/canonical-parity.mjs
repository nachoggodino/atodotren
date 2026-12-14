const fields=['journeysCreated','journeysUpdated','journeysClosed','journeyStopsMaterialized','statuses','discrepancyCount','ignoredStaleEvidence','ignoredDuplicateEvidence','unresolvedInput','ambiguousInput','errors'];
export const project=r=>Object.fromEntries(fields.map(k=>[k,r[k]]));
export async function snapshot(db){
 const out={};
 for(const [k,sql] of [
  ['journeys',"SELECT COALESCE(jsonb_agg(to_jsonb(j)-'id'-'created_at'-'updated_at' ORDER BY service_date,feed_version_id,source_trip_id,start_time),'[]'::jsonb)::text AS snapshot FROM core.journey j"],
  ['stops',"SELECT COALESCE(jsonb_agg(to_jsonb(s)-'journey_id'-'updated_at' ORDER BY s.service_date,j.feed_version_id,j.source_trip_id,j.start_time,s.stop_sequence),'[]'::jsonb)::text AS snapshot FROM core.journey_stop s JOIN core.journey j ON j.service_date=s.service_date AND j.id=s.journey_id"]
 ])out[k]=JSON.parse((await db.query(sql)).rows[0].snapshot);
 return out;
}
