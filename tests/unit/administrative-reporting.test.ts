import assert from 'node:assert/strict';
import test from 'node:test';

import type { DatabaseConnection } from '@atodotren/db';
import { approximateMedianFromHistogram, currentMadridServiceDate, normalizeLookup, parseReportDate } from '@atodotren/worker/reporting-core';
import { ReportingService } from '@atodotren/worker/reporting-service';
import { formatReportText, pilotReport } from '@atodotren/worker/reporting-operations';

const fixedNow = new Date('2026-08-23T11:30:00.000Z');
const now = new Date('2026-08-23T03:30:00.000Z');

void test('Madrid service dates and bounded explicit dates are deterministic', () => {
  assert.equal(currentMadridServiceDate(new Date('2026-03-28T23:30:00Z')), '2026-03-29');
  assert.equal(currentMadridServiceDate(new Date('2026-10-24T22:30:00Z')), '2026-10-25');
  assert.equal(parseReportDate('yesterday', fixedNow), '2026-08-22');
  assert.equal(parseReportDate('2026-08-20', fixedNow), '2026-08-20');
  assert.throws(() => parseReportDate('2024-01-01', fixedNow), RangeError);
  assert.throws(() => parseReportDate('2026-02-30', fixedNow), RangeError);
});

void test('lookup normalization is accent-insensitive and histogram median is explicit approximation', () => {
  assert.equal(normalizeLookup('  Estación Átocha-Cercanías '), 'estacion atocha cercanias');
  const histogram = Array.from({ length: 72 }, () => 0);
  histogram[11] = 3;
  assert.equal(approximateMedianFromHistogram(histogram, 3), 15);
  assert.equal(approximateMedianFromHistogram(null, 0), null);
});

void test('compact and punctuated line codes resolve to the same exact candidate', async () => {
  const pool = {
    query: async () => ({ rows: [
      { line_id: 2, public_code: 'C-10', name_es: 'Villalba', aliases: [], normalized_slug: 'c 10' },
      { line_id: 1, public_code: 'C-1', name_es: 'Príncipe Pío - Aeropuerto T4', aliases: [], normalized_slug: 'c 1' },
      { line_id: 3, public_code: 'C-2', name_es: 'Guadalajara', aliases: [], normalized_slug: 'c 2' },
    ] }),
  } as unknown as DatabaseConnection['pool'];
  const reporting = new ReportingService(pool, () => fixedNow);
  for (const input of ['c1', 'C-1']) {
    const candidates = await reporting.lineCandidates(input);
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0]?.id, 1);
    assert.equal(candidates[0]?.score, 100);
  }
});

void test('daily worst rankings require useful samples and label insufficient evidence', async () => {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const pool = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      return { rows: [] };
    },
  } as unknown as DatabaseConnection['pool'];
  const reporting = new ReportingService(pool, () => now);
  const report = await reporting.daily('2026-08-22');
  const lineCall = calls.find((call) => call.sql.includes('report_line_summary'));
  const stationCall = calls.find((call) => call.sql.includes('report_station_summary'));
  assert.deepEqual(lineCall?.values, ['2026-08-22', 100]);
  assert.deepEqual(stationCall?.values, ['2026-08-22', 30]);
  assert.match(formatReportText(report), /Worst line: insufficient sample · Worst station: insufficient sample/u);
});

void test('pilot storage projection is unavailable without separated evidence and uses measured growth when available', async () => {
  let samples: readonly Readonly<Record<string, unknown>>[] = [{ sampled_at: new Date('2026-08-23T01:00:00Z'), database_bytes: 5_000 }];
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('FROM operations.report_feed_coverage')) return { rows: [{ first_date: '2026-08-22', last_date: '2026-08-23', service_days: 2, polls: 10, successful_polls: 9, matched_madrid: 4, response_bytes: 100 }] };
      if (sql.includes('report_database_size')) return { rows: [{ database_bytes: 5_000 }] };
      if (sql.includes('telegram_resource_sample')) return { rows: samples };
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as DatabaseConnection['pool'];
  const reporting = new ReportingService(pool, () => now);
  const insufficient = await pilotReport(reporting);
  assert.equal(insufficient.projectedVariableGrowth14DaysBytes, null);
  assert.equal(insufficient.measuredDatabaseGrowthBytes, null);
  samples = [
    { sampled_at: new Date('2026-08-23T01:00:00Z'), database_bytes: 5_000 },
    { sampled_at: new Date('2026-08-22T01:00:00Z'), database_bytes: 4_000 },
  ];
  const measured = await pilotReport(reporting);
  assert.equal(measured.measuredDatabaseGrowthBytes, 1_000);
  assert.equal(measured.measuredGrowthHours, 24);
  assert.equal(measured.projectedVariableGrowth14DaysBytes, 14_000);
  assert.match(formatReportText(measured), /2 collected finalized service days/u);
});
