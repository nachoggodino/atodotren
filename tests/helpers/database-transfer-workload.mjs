import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { createStoredZip } from '../dist/helpers/zip.js';

export const workloadVersion = 1;
export const cycles = 24;
export const cycleMs = 30_000;
export const tripCount = 1_151;
export const stopsPerTrip = 13;
export const runningTrains = 12;
const routeId = '10T0001C1';
const stops = ['10STOP-A', '10STOP-B', '10STOP-C'];
const tripId = (index) => '10TRIP-METER-' + String(index).padStart(4, '0');

function gtfsTime(seconds) {
  return [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60]
    .map((part) => String(part).padStart(2, '0')).join(':');
}

export async function buildTransferFixture(directory, variant = '', calendar = { start: '20200101', end: '20991231' }) {
  const base = resolve('tests/fixtures/gtfs-static/representative');
  const entries = await Promise.all(['agency.txt', 'routes.txt', 'stops.txt', 'shapes.txt']
    .map(async (name) => ({ name, data: await readFile(join(base, name)) })));
  const trips = ['route_id,service_id,trip_id,trip_headsign,direction_id,shape_id'];
  const times = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type,timepoint'];
  for (let index = 0; index < tripCount; index += 1) {
    trips.push(routeId + ',ALL,' + tripId(index) + ',Transfer fixture,0,10SHAPE-A');
    for (let stop = 0; stop < stopsPerTrip; stop += 1) {
      const time = gtfsTime(18_000 + index * 45 + stop * 120 + (variant === '' ? 0 : 1));
      const stopId = stop === stopsPerTrip - 1 ? '10STOP-B' : stops[stop % stops.length];
      times.push([tripId(index), time, time, stopId, stop + 1, 0, 0, 1].join(','));
    }
  }
  const path = join(directory, 'database-transfer' + variant + '.zip');
  await writeFile(path, createStoredZip([
    ...entries,
    { name: 'trips.txt', data: trips.join('\n') + '\n' },
    { name: 'stop_times.txt', data: times.join('\n') + '\n' },
    { name: 'calendar.txt', data: 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nALL,1,1,1,1,1,1,1,' + calendar.start + ',' + calendar.end + '\n' },
  ]));
  return path;
}

export const endpoints = ['trip_updates', 'vehicle_positions', 'service_alerts'].map((kind) =>
  ({ kind, url: 'http://fixture.invalid/' + kind, enabled: true }));

// Empty feeds are valid snapshots. Night alerts contain no vehicles or trips,
// but deliberately reference the route with its large static timetable.
export function feedFor(scenario, kind, clock, serviceDate) {
  const timestamp = Math.floor(clock / 1000);
  const entity = [];
  if (scenario === 'night-alerts' && kind === 'service_alerts') {
    entity.push({
      id: 'night-route-alert',
      alert: {
        informedEntity: [{ routeId }],
        headerText: { translation: [{ text: 'Fixture route alert', language: 'es' }] },
      },
    });
  }
  if (scenario === 'running' && kind !== 'service_alerts') {
    for (let index = 0; index < runningTrains; index += 1) {
      const trip = { tripId: tripId(320 + index), routeId, startDate: serviceDate.replaceAll('-', '') };
      if (kind === 'trip_updates') {
        entity.push({
          id: 'trip-' + index,
          tripUpdate: {
            trip, timestamp,
            stopTimeUpdate: [1, 2, 3].map((stopSequence) => ({
              stopSequence, arrival: { delay: 30 + index },
            })),
          },
        });
      } else {
        entity.push({
          id: 'vehicle-' + index,
          vehicle: {
            trip, timestamp, vehicle: { id: 'meter-' + index },
            currentStopSequence: 2, stopId: '10STOP-B', currentStatus: 1,
            position: { latitude: 40.4466, longitude: -3.6924 },
          },
        });
      }
    }
  }
  return GtfsRealtimeBindings.transit_realtime.FeedMessage.encode({
    header: { gtfsRealtimeVersion: '2.0', timestamp }, entity,
  }).finish();
}
