import type { Pool } from 'pg';

import type {
  ResolvedMatch,
  StaticMatchIndex,
  StaticStop,
  StaticTripCandidate,
  StaticServiceCalendar,
  StaticVersionIdentity,
  TripDescriptor,
} from './types.js';
import {
  inferCandidateServiceDate,
  type ServiceDateAnchor,
  type ServiceInstantCache,
} from './service-date.js';

interface StopHint {
  readonly stopSequence?: number | undefined;
  readonly stopId?: string | undefined;
  readonly arrivalTime?: number | undefined;
}

export interface MatchTemporalContext {
  readonly fallbackInstantSeconds?: number | undefined;
  readonly serviceInstantCache?: ServiceInstantCache | undefined;
  readonly onTemporalCandidate?: ((candidate: StaticTripCandidate) => void) | undefined;
}

const madridRoutePrefix = '10';

export function parseGtfsTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /^(\d{1,2}):(\d{2}):(\d{2})$/u.exec(value);
  if (match === null) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (hours > 99 || minutes > 59 || seconds > 59) return undefined;
  return hours * 3600 + minutes * 60 + seconds;
}

export function tripLookupKey(tripId: string): string {
  return JSON.stringify(['trip', tripId]);
}

export function fallbackLookupKey(routeId: string, seconds: number): string {
  return JSON.stringify(['fallback', routeId, seconds]);
}

function normalizedDate(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /^\d{8}$/u.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : undefined;
}

function candidateMatchesHints(candidate: StaticTripCandidate, stops: readonly StopHint[]): boolean {
  return stops.every((hint) => {
    if (hint.stopSequence !== undefined) {
      const stop = candidate.stops.find((item) => item.stopSequence === hint.stopSequence);
      return stop !== undefined && (hint.stopId === undefined || stop.stopId === hint.stopId);
    }
    if (hint.stopId !== undefined) return candidate.stops.some((item) => item.stopId === hint.stopId);
    return true;
  });
}

interface TemporalResult {
  readonly distance?: number | undefined;
  readonly inferredServiceDate?: string | undefined;
}

function temporalDistance(
  candidate: StaticTripCandidate,
  descriptor: TripDescriptor,
  stops: readonly StopHint[],
  context: MatchTemporalContext,
): TemporalResult | undefined {
  context.onTemporalCandidate?.(candidate);
  const date = normalizedDate(descriptor.startDate);
  if (date !== undefined) {
    return candidate.serviceDates === undefined || candidate.serviceDates.has(date) ? { distance: 0 } : undefined;
  }
  if (candidate.serviceDates === undefined) return {};
  if (candidate.serviceDates.size === 0) return undefined;
  const anchors = stops.flatMap((hint): ServiceDateAnchor[] => {
    if (hint.arrivalTime === undefined) return [];
    const stop = resolveStop(candidate, hint).stop;
    return stop?.arrivalSeconds === undefined ? [] : [{
      instantSeconds: hint.arrivalTime,
      scheduledSeconds: stop.arrivalSeconds,
    }];
  });
  if (anchors.length === 0 && context.fallbackInstantSeconds === undefined) return {};
  const inferred = inferCandidateServiceDate(
    candidate, anchors, context.fallbackInstantSeconds, context.serviceInstantCache,
  );
  return inferred === undefined ? undefined : {
    distance: inferred.distanceSeconds,
    inferredServiceDate: inferred.date,
  };
}

interface VersionMatch {
  readonly result: ResolvedMatch;
  readonly distance?: number | undefined;
}

function evaluateCandidates(
  candidates: readonly StaticTripCandidate[],
  descriptor: TripDescriptor,
  stops: readonly StopHint[],
  context: MatchTemporalContext,
): VersionMatch | undefined {
  const applicable = candidates.flatMap((candidate) => {
    const temporal = temporalDistance(candidate, descriptor, stops, context);
    return temporal === undefined ? [] : [{ candidate, temporal }];
  });
  if (applicable.length > 1) return { result: { disposition: 'ambiguous' } };
  const resolved = applicable[0];
  if (resolved === undefined) return undefined;
  return {
    result: {
      disposition: 'unmatched',
      candidate: resolved.candidate,
      ...(resolved.temporal.inferredServiceDate === undefined ? {} : {
        inferredServiceDate: resolved.temporal.inferredServiceDate,
      }),
    },
    distance: resolved.temporal.distance,
  };
}

function withinVersion(
  candidates: readonly StaticTripCandidate[],
  position: 'active' | 'previous',
  descriptor: TripDescriptor,
  stops: readonly StopHint[],
  context: MatchTemporalContext,
): VersionMatch | undefined {
  const versionCandidates = candidates.filter((candidate) => candidate.versionPosition === position);
  if (descriptor.tripId !== undefined) {
    const exact = evaluateCandidates(
      versionCandidates.filter((candidate) => candidate.tripId === descriptor.tripId),
      descriptor, stops, context,
    );
    if (exact !== undefined) {
      return { ...exact, result: { ...exact.result, disposition: exact.result.disposition === 'ambiguous'
        ? 'ambiguous' : `${position}-exact-trip` } };
    }
  }
  const startSeconds = parseGtfsTime(descriptor.startTime);
  if (descriptor.routeId === undefined || startSeconds === undefined) return undefined;
  const fallbackCandidates = versionCandidates.filter((candidate) =>
    candidate.routeId === descriptor.routeId && candidate.firstTimeSeconds === startSeconds &&
    candidateMatchesHints(candidate, stops));
  const fallback = evaluateCandidates(fallbackCandidates, descriptor, stops, context);
  if (fallback === undefined) return undefined;
  return { ...fallback, result: { ...fallback.result, disposition: fallback.result.disposition === 'ambiguous'
    ? 'ambiguous' : `${position}-unique-fallback` } };
}

export function matchTrip(
  index: StaticMatchIndex,
  descriptor: TripDescriptor,
  stops: readonly StopHint[] = [],
  context: MatchTemporalContext = {},
): ResolvedMatch {
  // A partial lookup may hide an exact match, an ambiguous fallback, or a
  // better temporal match in the previous version. Never infer uniqueness
  // from candidates that happen to be present in the cache.
  const incomplete = index.incompleteLookupKeys;
  if (incomplete !== undefined) {
    const seconds = parseGtfsTime(descriptor.startTime);
    if ((descriptor.tripId !== undefined && incomplete.has(tripLookupKey(descriptor.tripId))) ||
        (descriptor.routeId !== undefined && seconds !== undefined &&
          incomplete.has(fallbackLookupKey(descriptor.routeId, seconds)))) {
      return { disposition: 'unmatched' };
    }
  }
  const active = withinVersion(index.candidates, 'active', descriptor, stops, context);
  if (active?.result.disposition === 'ambiguous') return active.result;
  const previous = withinVersion(index.candidates, 'previous', descriptor, stops, context);
  if (previous?.result.disposition === 'ambiguous' && active === undefined) return previous.result;
  if (active !== undefined && previous !== undefined && previous.distance !== undefined &&
      (active.distance === undefined || previous.distance < active.distance)) return previous.result;
  if (active !== undefined) return active.result;
  if (previous !== undefined) return previous.result;
  if (descriptor.routeId !== undefined && !descriptor.routeId.startsWith(madridRoutePrefix)) {
    return { disposition: 'non-madrid' };
  }
  if (descriptor.tripId !== undefined && index.knownNationalTripIds?.has(descriptor.tripId) === true) {
    return { disposition: 'non-madrid' };
  }
  return { disposition: 'unmatched' };
}

export function resolveStop(
  candidate: StaticTripCandidate,
  descriptor: StopHint,
): { readonly stop?: StaticStop; readonly ambiguous: boolean } {
  if (descriptor.stopSequence !== undefined) {
    const stop = candidate.stops.find((item) => item.stopSequence === descriptor.stopSequence);
    if (stop === undefined || (descriptor.stopId !== undefined && stop.stopId !== descriptor.stopId)) {
      return { ambiguous: false };
    }
    return { stop, ambiguous: false };
  }
  if (descriptor.stopId === undefined) return { ambiguous: false };
  const matches = candidate.stops.filter((item) => item.stopId === descriptor.stopId);
  return matches.length === 1 ? { stop: matches[0]!, ambiguous: false } : { ambiguous: matches.length > 1 };
}

interface CandidateRow {
  readonly feed_version_id: string;
  readonly version_position: 'active' | 'previous';
  readonly trip_id: string;
  readonly route_id: string;
  readonly service_id: string;
  readonly first_time_seconds: number | null;
  readonly line_id: string;
  readonly branch_id: string;
  readonly service_pattern_id: string;
  readonly shape_id: string | null;
  readonly stops: readonly (readonly [number, string, string, number | null])[];
}

interface CalendarRow {
  readonly feed_version_id: string;
  readonly service_id: string;
  readonly start_date: string | null;
  readonly end_date: string | null;
  readonly monday: boolean;
  readonly tuesday: boolean;
  readonly wednesday: boolean;
  readonly thursday: boolean;
  readonly friday: boolean;
  readonly saturday: boolean;
  readonly sunday: boolean;
  readonly exceptions: Record<string, number> | null;
}

function serviceRuns(calendar: StaticServiceCalendar, date: string): boolean {
  const exception = calendar.exceptions[date];
  if (exception !== undefined) return exception === 1;
  if (calendar.startDate === null || calendar.endDate === null || date < calendar.startDate || date > calendar.endDate) return false;
  return calendar.weekdays[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? false;
}

export function projectStaticMatchIndex(
  index: StaticMatchIndex,
  descriptors: readonly TripDescriptor[],
  inferenceDates: readonly string[],
): StaticMatchIndex {
  const dates = [...new Set([...inferenceDates, ...descriptors.flatMap((descriptor) => {
    const date = normalizedDate(descriptor.startDate);
    return date === undefined ? [] : [date];
  })])];
  return {
    ...index,
    candidates: index.candidates.map((candidate) => {
      const calendar = candidate.serviceCalendar;
      if (calendar === undefined) return candidate;
      return { ...candidate, serviceDates: dates.length === 0 ? undefined : new Set(dates.filter((date) => serviceRuns(calendar, date))) };
    }),
  };
}

export async function readStaticMatchVersion(pool: Pool): Promise<StaticVersionIdentity> {
  const result = await pool.query<{
    active_feed_version_id: string;
    previous_feed_version_id: string | null;
  }>(`
    SELECT id::text AS active_feed_version_id,
      previous_feed_version_id::text AS previous_feed_version_id
    FROM gtfs_static.current_feed_version
    WHERE network_slug = 'madrid'
  `);
  const version = result.rows[0];
  if (version === undefined) throw new Error('No active Madrid static version is available');
  return {
    activeFeedVersionId: version.active_feed_version_id,
    ...(version.previous_feed_version_id === null ? {} : {
      previousFeedVersionId: version.previous_feed_version_id,
    }),
  };
}

export async function loadStaticMatchIndex(
  pool: Pool,
  descriptors: readonly TripDescriptor[],
  alertRouteIds: readonly string[] = [],
  alertStopIds: readonly string[] = [],
  inferenceDates: readonly string[] = [],
  pinnedVersion?: StaticVersionIdentity,
): Promise<StaticMatchIndex> {
  const versionIdentity = pinnedVersion ?? await readStaticMatchVersion(pool);
  const versions = [versionIdentity.activeFeedVersionId, versionIdentity.previousFeedVersionId ?? null];
  const tripIds = [...new Set(descriptors.flatMap((descriptor) => descriptor.tripId === undefined ? [] : [descriptor.tripId]))];
  // Exact IDs and fallback identities are independent: the previous version may
  // match a route/time even when the active version has an exact trip ID.
  const fallbackKeys = new Map<string, { routeId: string; seconds: number }>();
  for (const descriptor of descriptors) {
    const seconds = parseGtfsTime(descriptor.startTime);
    if (descriptor.routeId !== undefined && seconds !== undefined) {
      fallbackKeys.set(JSON.stringify([descriptor.routeId, seconds]), { routeId: descriptor.routeId, seconds });
    }
  }
  const fallback = [...fallbackKeys.values()];
  if (tripIds.length === 0 && fallback.length === 0 && alertRouteIds.length === 0 && alertStopIds.length === 0) {
    return { candidates: [], versionIdentity };
  }
  const result = tripIds.length === 0 && fallback.length === 0 ? { rows: [] as CandidateRow[] } : await pool.query<CandidateRow>(`
    WITH versions AS (
      SELECT $4::bigint AS id, 'active'::text AS version_position
      UNION ALL
      SELECT $5::bigint, 'previous'::text WHERE $5::bigint IS NOT NULL
    ), selected AS MATERIALIZED (
      SELECT trip.feed_version_id, versions.version_position,
        trip.trip_id, trip.route_id, trip.service_id,
        COALESCE(first_stop.departure_seconds, first_stop.arrival_seconds) AS first_time_seconds,
        route_map.line_id::text, pattern_map.branch_id::text,
        pattern_map.service_pattern_id::text, trip.shape_id
      FROM versions
      JOIN gtfs_static.trip AS trip ON trip.feed_version_id = versions.id
      JOIN gtfs_static.trip_pattern_map AS pattern_map
        ON pattern_map.feed_version_id = trip.feed_version_id AND pattern_map.trip_id = trip.trip_id
      JOIN gtfs_static.route_line_map AS route_map
        ON route_map.feed_version_id = trip.feed_version_id AND route_map.route_id = trip.route_id
      JOIN gtfs_static.calendar_service AS service
        ON service.feed_version_id = trip.feed_version_id AND service.service_id = trip.service_id
      JOIN LATERAL (
        SELECT candidate.arrival_seconds, candidate.departure_seconds
        FROM gtfs_static.stop_time AS candidate
        WHERE candidate.feed_version_id = trip.feed_version_id AND candidate.trip_id = trip.trip_id
        ORDER BY candidate.stop_sequence
        LIMIT 1
      ) AS first_stop ON true
      WHERE trip.trip_id = ANY($1::text[]) OR EXISTS (
        SELECT 1 FROM unnest($2::text[], $3::integer[]) AS requested(route_id, first_seconds)
        WHERE requested.route_id = trip.route_id
          AND requested.first_seconds = COALESCE(first_stop.departure_seconds, first_stop.arrival_seconds)
      )
    )
    SELECT selected.feed_version_id::text, selected.version_position,
      selected.trip_id, selected.route_id, selected.service_id, selected.first_time_seconds,
      selected.line_id, selected.branch_id, selected.service_pattern_id, selected.shape_id,
      mapped.stops
    FROM selected
    JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_array(
        stop_time.stop_sequence, stop_time.stop_id, stop_map.station_id::text, stop_time.arrival_seconds
      ) ORDER BY stop_time.stop_sequence) AS stops
      FROM gtfs_static.stop_time AS stop_time
      JOIN gtfs_static.stop_station_map AS stop_map
        ON stop_map.feed_version_id = stop_time.feed_version_id AND stop_map.stop_id = stop_time.stop_id
      WHERE stop_time.feed_version_id = selected.feed_version_id AND stop_time.trip_id = selected.trip_id
    ) AS mapped ON mapped.stops IS NOT NULL
    ORDER BY selected.version_position, selected.trip_id
  `, [tripIds, fallback.map((key) => key.routeId), fallback.map((key) => key.seconds), ...versions]);

  // A calendar is shared by many trips and is sent only once per version/service.
  const calendarKey = (version: string, service: string) => JSON.stringify([version, service]);
  const services = [...new Map(result.rows.map((row) =>
    [calendarKey(row.feed_version_id, row.service_id), row] as const)).values()];
  const calendarResult = services.length === 0 ? { rows: [] as CalendarRow[] } : await pool.query<CalendarRow>(`
    SELECT service.feed_version_id::text, service.service_id,
      service.start_date::text, service.end_date::text,
      service.monday, service.tuesday, service.wednesday, service.thursday,
      service.friday, service.saturday, service.sunday,
      COALESCE(exceptions.values, '{}'::jsonb) AS exceptions
    FROM unnest($1::bigint[], $2::text[]) AS requested(feed_version_id, service_id)
    JOIN gtfs_static.calendar_service AS service
      ON service.feed_version_id = requested.feed_version_id AND service.service_id = requested.service_id
    LEFT JOIN LATERAL (
      SELECT jsonb_object_agg(exception.service_date::text, exception.exception_type) AS values
      FROM gtfs_static.calendar_exception AS exception
      WHERE exception.feed_version_id = service.feed_version_id AND exception.service_id = service.service_id
    ) AS exceptions ON true
  `, [services.map((row) => row.feed_version_id), services.map((row) => row.service_id)]);
  const calendars = new Map<string, StaticServiceCalendar>(calendarResult.rows.map((row) => [
    calendarKey(row.feed_version_id, row.service_id), {
      startDate: row.start_date, endDate: row.end_date,
      weekdays: [row.sunday, row.monday, row.tuesday, row.wednesday, row.thursday, row.friday, row.saturday],
      exceptions: row.exceptions ?? {},
    },
  ]));

  const targetResult = alertRouteIds.length === 0 && alertStopIds.length === 0 ? { rows: [] } : await pool.query<{
    kind: 'route' | 'stop'; source_id: string; feed_version_id: string; stable_id: string;
  }>(`
    WITH versions AS (
      SELECT $3::bigint AS id, 0 AS preference
      UNION ALL
      SELECT $4::bigint, 1 WHERE $4::bigint IS NOT NULL
    ), targets AS (
      SELECT 'route'::text AS kind, mapping.route_id AS source_id,
        mapping.feed_version_id::text, mapping.line_id::text AS stable_id, versions.preference
      FROM versions JOIN gtfs_static.route_line_map AS mapping ON mapping.feed_version_id = versions.id
      WHERE mapping.route_id = ANY($1::text[])
      UNION ALL
      SELECT 'stop', mapping.stop_id, mapping.feed_version_id::text,
        mapping.station_id::text, versions.preference
      FROM versions JOIN gtfs_static.stop_station_map AS mapping ON mapping.feed_version_id = versions.id
      WHERE mapping.stop_id = ANY($2::text[])
    )
    SELECT DISTINCT ON (kind, source_id) kind, source_id, feed_version_id, stable_id
    FROM targets ORDER BY kind, source_id, preference
  `, [alertRouteIds, alertStopIds, ...versions]);

  const alertRoutes = new Map<string, { feedVersionId: string; lineId: string }>();
  const alertStops = new Map<string, { feedVersionId: string; stationId: string }>();
  for (const row of targetResult.rows) {
    if (row.kind === 'route') alertRoutes.set(row.source_id, { feedVersionId: row.feed_version_id, lineId: row.stable_id });
    else alertStops.set(row.source_id, { feedVersionId: row.feed_version_id, stationId: row.stable_id });
  }
  return projectStaticMatchIndex({
    versionIdentity,
    candidates: result.rows.map((row) => {
      const serviceCalendar = calendars.get(calendarKey(row.feed_version_id, row.service_id));
      if (serviceCalendar === undefined) throw new Error('Static calendar missing for selected trip');
      const stops: StaticStop[] = row.stops.map(([stopSequence, stopId, stationId, arrivalSeconds]) => ({
        stopSequence, stopId, stationId,
        ...(arrivalSeconds === null ? {} : { arrivalSeconds }),
      }));
      return {
      feedVersionId: row.feed_version_id,
      versionPosition: row.version_position,
      tripId: row.trip_id,
      routeId: row.route_id,
      serviceId: row.service_id,
      ...(row.first_time_seconds === null ? {} : { firstTimeSeconds: row.first_time_seconds }),
      lineId: row.line_id,
      branchId: row.branch_id,
      servicePatternId: row.service_pattern_id,
      ...(row.shape_id === null ? {} : { shapeId: row.shape_id }),
      stops,
      serviceCalendar,
      };
    }),
    alertRoutes,
    alertStops,
  }, descriptors, inferenceDates);
}
