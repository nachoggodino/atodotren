import type { Pool } from 'pg';

import { fallbackLookupKey, loadStaticMatchIndex, parseGtfsTime, projectStaticMatchIndex, readStaticMatchVersion, tripLookupKey } from './matcher.js';
import type { StaticMatchIndex, StaticVersionIdentity, TripDescriptor } from './types.js';

const VERSION_CHECK_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 50_000;

export function mergeStaticMatchIndex(previous: StaticMatchIndex | undefined, current: StaticMatchIndex): StaticMatchIndex {
  if (previous?.versionIdentity !== undefined && current.versionIdentity !== undefined && (
    previous.versionIdentity.activeFeedVersionId !== current.versionIdentity.activeFeedVersionId ||
    previous.versionIdentity.previousFeedVersionId !== current.versionIdentity.previousFeedVersionId
  )) return current;
  const candidates = new Map<string, StaticMatchIndex['candidates'][number]>();
  for (const candidate of [...(previous?.candidates ?? []), ...current.candidates]) {
    candidates.set(`${candidate.feedVersionId}\0${candidate.tripId}`, candidate);
  }
  return {
    ...(current.versionIdentity === undefined ? {} : { versionIdentity: current.versionIdentity }),
    candidates: [...candidates.values()],
    alertRoutes: new Map([...(previous?.alertRoutes ?? []), ...(current.alertRoutes ?? [])]),
    alertStops: new Map([...(previous?.alertStops ?? []), ...(current.alertStops ?? [])]),
  };
}

interface Lookup {
  readonly key: string;
  readonly descriptor?: TripDescriptor;
  readonly route?: string;
  readonly stop?: string;
}

function lookups(descriptors: readonly TripDescriptor[], routes: readonly string[], stops: readonly string[]): Lookup[] {
  const entries = new Map<string, Lookup>();
  for (const descriptor of descriptors) {
    if (descriptor.tripId !== undefined) {
      const key = tripLookupKey(descriptor.tripId);
      entries.set(key, { key, descriptor: { tripId: descriptor.tripId, scheduleRelationship: descriptor.scheduleRelationship } });
    }
    const seconds = parseGtfsTime(descriptor.startTime);
    if (descriptor.routeId !== undefined && seconds !== undefined) {
      const key = fallbackLookupKey(descriptor.routeId, seconds);
      entries.set(key, { key, descriptor: { routeId: descriptor.routeId, startTime: descriptor.startTime, scheduleRelationship: descriptor.scheduleRelationship } });
    }
  }
  for (const route of routes) {
    const key = JSON.stringify(['route', route]);
    entries.set(key, { key, route });
  }
  for (const stop of stops) {
    const key = JSON.stringify(['stop', stop]);
    entries.set(key, { key, stop });
  }
  return [...entries.values()];
}

function sameVersion(left: StaticVersionIdentity | undefined, right: StaticVersionIdentity): boolean {
  return left?.activeFeedVersionId === right.activeFeedVersionId &&
    left.previousFeedVersionId === right.previousFeedVersionId;
}

/** One cache per serial ingestion loop. Both positive and negative lookups
 * belong to an immutable active/previous version pair, never to a service day. */
export class StaticMatchCache {
  readonly #pool: Pool;
  readonly #readVersion: typeof readStaticMatchVersion;
  readonly #loadIndex: typeof loadStaticMatchIndex;
  readonly #covered = new Set<string>();
  #index: StaticMatchIndex | undefined;
  #checkedAt: number | undefined;
  #hasUsableIndex = false;
  #usedFallback = false;

  public get usedFallback(): boolean { return this.#usedFallback; }

  public constructor(pool: Pool, readVersion = readStaticMatchVersion, loadIndex = loadStaticMatchIndex) {
    this.#pool = pool;
    this.#readVersion = readVersion;
    this.#loadIndex = loadIndex;
  }

  public async load(
    descriptors: readonly TripDescriptor[],
    routes: readonly string[],
    stops: readonly string[],
    inferenceDates: readonly string[],
    nowMs: number,
  ): Promise<StaticMatchIndex> {
    this.#usedFallback = false;
    const requested = lookups(descriptors, routes, stops);
    if (this.#checkedAt === undefined || nowMs < this.#checkedAt || nowMs - this.#checkedAt >= VERSION_CHECK_MS) {
      try {
        const version = await this.#readVersion(this.#pool);
        if (!sameVersion(this.#index?.versionIdentity, version)) {
          this.#index = { candidates: [], versionIdentity: version };
          this.#covered.clear();
          this.#hasUsableIndex = false;
        }
        this.#checkedAt = nowMs;
      } catch (error) {
        // Keep matching known trips during an outage. Unqueried identities
        // remain uncovered and will be retried after PostgreSQL recovers.
        if (this.#index === undefined || !this.#hasUsableIndex) throw error;
        this.#usedFallback = true;
        return projectStaticMatchIndex({
          ...this.#index,
          incompleteLookupKeys: new Set(requested.filter(({ key }) => !this.#covered.has(key)).map(({ key }) => key)),
        }, descriptors, inferenceDates);
      }
    }
    const version = this.#index?.versionIdentity;
    if (version === undefined) throw new Error('Static version is unavailable');
    let missing = requested.filter(({ key }) => !this.#covered.has(key));
    const reset = this.#covered.size + missing.length > MAX_CACHE_ENTRIES;
    if (reset) missing = requested;
    if (missing.length > 0) {
      let loaded: StaticMatchIndex;
      try {
        loaded = await this.#loadIndex(
          this.#pool,
          missing.flatMap(({ descriptor }) => descriptor === undefined ? [] : [descriptor]),
          missing.flatMap(({ route }) => route === undefined ? [] : [route]),
          missing.flatMap(({ stop }) => stop === undefined ? [] : [stop]),
          [],
          version,
        );
      } catch (error) {
        if (this.#index === undefined || !this.#hasUsableIndex) throw error;
        this.#usedFallback = true;
        return projectStaticMatchIndex({
          ...this.#index,
          incompleteLookupKeys: new Set(requested.filter(({ key }) => !this.#covered.has(key)).map(({ key }) => key)),
        }, descriptors, inferenceDates);
      }
      const combined = mergeStaticMatchIndex(reset ? undefined : this.#index, loaded);
      if (combined.candidates.length > MAX_CACHE_ENTRIES || missing.length > MAX_CACHE_ENTRIES) {
        // Serve oversized requests without evicting the last usable cache.
        return projectStaticMatchIndex(combined, descriptors, inferenceDates);
      }
      if (reset) this.#covered.clear();
      this.#index = combined;
      for (const { key } of missing) this.#covered.add(key);
    }
    if (this.#index === undefined) throw new Error('Static cache is unavailable');
    this.#hasUsableIndex = true;
    return projectStaticMatchIndex(this.#index, descriptors, inferenceDates);
  }
}
