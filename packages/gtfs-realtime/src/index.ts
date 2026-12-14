import GtfsRealtimeBindings from 'gtfs-realtime-bindings';

// Upstream binding used by synthetic feed generators; decoding belongs to Rust.
export const protobufTypes = GtfsRealtimeBindings.transit_realtime;
export * from './alerts.js';
export * from './spool.js';
