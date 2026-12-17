import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";
import { Client } from "pg";
import { migrateToLatest, readMigrationInventory } from "../packages/db/dist/index.js";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function withDatabase(connectionUrl, name) {
  const url = new URL(connectionUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

// Exercise the real read model with canonical stop pairs, independent of the worker.
async function seedStationAddedDelay(client, serviceDate, cutoff) {
  const { rows: [network] } = await client.query("SELECT id FROM core.network WHERE slug = 'madrid'");
  const { rows: [line] } = await client.query("SELECT id FROM core.line WHERE network_id = $1 AND slug = 'c1'", [network.id]);
  const { rows: [feed] } = await client.query(`
    INSERT INTO gtfs_static.feed_version (network_id, source_url, sha256, archive_bytes)
    VALUES ($1, 'https://example.invalid/station-contract.zip', repeat('a',64), 1) RETURNING id`, [network.id]);
  await client.query("INSERT INTO gtfs_static.route (feed_version_id, route_id, route_short_name, route_type) VALUES ($1, 'station-contract', 'C1', 2)", [feed.id]);
  await client.query("INSERT INTO gtfs_static.calendar_service (feed_version_id, service_id) VALUES ($1, 'station-contract')", [feed.id]);
  await client.query(`INSERT INTO core.station (network_id, public_id, slug_es, slug_en, name_es, name_en)
    VALUES ($1, 'upstream', 'upstream', 'upstream', 'Upstream', 'Upstream'),
      ($1, 'middle', 'middle', 'middle', 'Middle', 'Middle')`, [network.id]);
  await client.query(`INSERT INTO gtfs_static.stop (feed_version_id, stop_id, stop_name)
    VALUES ($1,'upstream','Upstream'), ($1,'middle','Middle'), ($1,'atocha','Atocha')`, [feed.id]);
  const { rows: stations } = await client.query("SELECT id, public_id FROM core.station WHERE network_id = $1", [network.id]);
  const stationIds = new Map(stations.map((station) => [station.public_id, station.id]));
  const { rows: [branch] } = await client.query(`
    INSERT INTO core.branch (line_id, slug, name_es, name_en, origin_station_id, destination_station_id)
    VALUES ($1,'station-contract','Contract','Contract',$2,$3) RETURNING id`,
    [line.id, stationIds.get("upstream"), stationIds.get("atocha")]);
  const { rows: [pattern] } = await client.query(`
    INSERT INTO core.service_pattern (branch_id, public_id, direction, pattern_hash, name_es, name_en)
    VALUES ($1,'station-contract',0,repeat('b',64),'Contract','Contract') RETURNING id`, [branch.id]);

  const reported = (station, seconds, delay) => ({ station, seconds, delay, status: "reported_only" });
  const upstream = reported("upstream", 8 * 3600, 120);
  const target = (delay) => reported("atocha", 9 * 3600, delay);
  const trips = [
    ...Array.from({ length: 5 }, () => [upstream, target(180)]),
    [upstream, target(0)],
    [upstream, reported("atocha", 18 * 3600, 180)], // Not yet arrived.
    [upstream, { station: "middle", seconds: 8 * 3600 + 1800, delay: null, status: "missing_evidence" }, target(180)],
    [upstream, { ...target(180), status: "skipped" }],
    [upstream, { ...target(180), futureCapture: true }],
  ];

  async function seedTrip(trip, stops, { line, branch, pattern, routeId = "station-contract" }, capturedAt) {
    await client.query("INSERT INTO gtfs_static.trip (feed_version_id, trip_id, route_id, service_id, direction_id) VALUES ($1,$2,$3,'station-contract',0)", [feed.id, trip, routeId]);
    const start = stops[0].seconds;
    const end = stops.at(-1).seconds;
    const { rows: [journey] } = await client.query(`
      INSERT INTO core.journey (
        service_date, network_id, feed_version_id, source_trip_id, start_date_source,
        line_id, branch_id, direction, service_pattern_id, scheduled_start_seconds,
        scheduled_end_seconds, scheduled_start_at, scheduled_end_at, trip_relationship,
        matching_method, matching_version, matching_confidence, canonical_algorithm_version,
        first_evidence_at, last_evidence_at
      ) VALUES ($1::date,$2,$3,$4,'provided',$5,$6,0,$7,$8,$9,
        core.service_instant($1::date,$8,'Europe/Madrid'),core.service_instant($1::date,$9,'Europe/Madrid'),
        'SCHEDULED','active-exact-trip','test',1,'test',$10::timestamptz - interval '1 hour',$10::timestamptz)
      RETURNING id`,
      [serviceDate, network.id, feed.id, trip, line.id, branch.id, pattern.id, start, end, capturedAt]);
    for (const [sequence, stop] of stops.entries()) {
      await client.query(`
        INSERT INTO gtfs_static.stop_time (feed_version_id, trip_id, stop_sequence, stop_id, arrival_seconds)
        VALUES ($1,$2,$3,$4,$5)`, [feed.id, trip, sequence + 1, stop.station, stop.seconds]);
      await client.query(`
        INSERT INTO core.journey_stop (
          service_date, journey_id, stop_sequence, station_id, feed_version_id, source_trip_id, source_stop_id,
          scheduled_arrival_seconds, scheduled_arrival_at, renfe_arrival_delay_seconds, selected_delay_seconds,
          selected_delay_source, evidence_status, evidence_selected_captured_at,
          matching_method, matching_version, canonical_algorithm_version
        ) VALUES ($1::date,$2,$3,$4,$5,$6,$7,$8,core.service_instant($1::date,$8,'Europe/Madrid'),$9,$9,
          CASE WHEN $9::integer IS NULL THEN NULL ELSE 'provided_delay' END,$10,
          CASE WHEN $9::integer IS NULL THEN NULL WHEN $12::boolean THEN $11::timestamptz + interval '1 minute'
            ELSE $11::timestamptz - interval '1 minute' END,
          'active-exact-trip','test','test')`,
        [serviceDate, journey.id, sequence + 1, stationIds.get(stop.station), feed.id, trip, stop.station,
          stop.seconds, stop.delay, stop.status, capturedAt, stop.futureCapture === true]);
    }
  }
  for (const [index, stops] of trips.entries()) await seedTrip(`station-contract-${index}`, stops, { line, branch, pattern }, cutoff);

  // Later independent time window: ten earlier trains terminate at Middle,
  // then two lines serve Atocha and a further C2 skips Atocha.
  const filterCutoff = new Date(Date.parse(cutoff) + 30 * 60_000).toISOString();
  const { rows: [{ seconds }] } = await client.query("SELECT extract(epoch FROM ($1::timestamptz AT TIME ZONE 'Europe/Madrid')::time)::integer AS seconds", [filterCutoff]);
  const upcoming = (minute, futureStatus = null) => [
    { station: "upstream", seconds: seconds - 60, delay: null, status: "pending" },
    reported("middle", seconds + minute * 60, 0),
    ...(futureStatus === null ? [] : [{ station: "atocha", seconds: seconds + (minute + 3) * 60, delay: null, status: futureStatus }]),
  ];
  for (let index = 0; index < 10; index++) await seedTrip(`filter-c1-${index}`, upcoming(index + 1), { line, branch, pattern }, filterCutoff);
  for (const [index, slug] of ["c2", "c7"].entries()) {
    const { rows: [extraLine] } = await client.query(`
      INSERT INTO core.line (network_id, slug, public_code, name_es, name_en, color, text_color, display_order)
      VALUES ($1,$2,upper($2),upper($2),upper($2),'445566','FFFFFF',$3) RETURNING id`, [network.id, slug, index + 2]);
    const routeId = "filter-" + slug;
    await client.query("INSERT INTO gtfs_static.route (feed_version_id, route_id, route_short_name, route_type) VALUES ($1,$2,upper($3),2)", [feed.id, routeId, slug]);
    const { rows: [extraBranch] } = await client.query(`
      INSERT INTO core.branch (line_id, slug, name_es, name_en, origin_station_id, destination_station_id)
      VALUES ($1,$2,$2,$2,$3,$4) RETURNING id`, [extraLine.id, routeId, stationIds.get("upstream"), stationIds.get("atocha")]);
    const { rows: [extraPattern] } = await client.query(`
      INSERT INTO core.service_pattern (branch_id, public_id, direction, pattern_hash, name_es, name_en)
      VALUES ($1,$2,0,repeat($3,64),$2,$2) RETURNING id`, [extraBranch.id, routeId, String(index + 2)]);
    const context = { line: extraLine, branch: extraBranch, pattern: extraPattern, routeId };
    await seedTrip(routeId, upcoming(11 + index, "pending"), context, filterCutoff);
    if (slug === "c2") await seedTrip("filter-c2-skipped", upcoming(13, "skipped"), context, filterCutoff);
  }
  return filterCutoff;
}

const databaseName = `atodotren_web_contract_${process.pid}_${Date.now()}`;
const adminBase = required("TEST_ADMIN_DATABASE_URL");
const migratorBase = required("TEST_MIGRATOR_DATABASE_URL");
const webBase = required("TEST_WEB_DATABASE_URL");
const adminDb = withDatabase(adminBase, databaseName);
const migratorDb = withDatabase(migratorBase, databaseName);
const webDb = withDatabase(webBase, databaseName);
const admin = new Client({ connectionString: adminBase });

await admin.connect();
try {
  const membership = await admin.query(`
    SELECT granted.rolname AS granted_role, membership.admin_option,
      membership.inherit_option, membership.set_option
    FROM pg_auth_members AS membership
    JOIN pg_roles AS member ON member.oid = membership.member
    JOIN pg_roles AS granted ON granted.oid = membership.roleid
    WHERE member.rolname = 'atodotren_web'
    ORDER BY granted.rolname
  `);
  assert.deepEqual(membership.rows, [{ granted_role: "atodotren_web_reader", admin_option: false, inherit_option: true, set_option: false }]);

  await admin.query(`CREATE DATABASE ${databaseName}`);
  const bootstrap = new Client({ connectionString: adminDb });
  await bootstrap.connect();
  try {
    await bootstrap.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await bootstrap.query(`GRANT CREATE ON DATABASE ${databaseName} TO atodotren_migration_admin`);
  } finally {
    await bootstrap.end();
  }

  const migrationsDirectory = new URL("../migrations", import.meta.url).pathname;
  const expectedMigrations = (await readMigrationInventory(migrationsDirectory)).map(({ name }) => name);
  const migration = await migrateToLatest({
    connection: {
      url: migratorDb,
      sslMode: "disable",
      poolMax: 2,
      connectionTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
      applicationName: "atodotren-web-contract-migrate",
    },
    migrationsDirectory,
  });
  assert.deepEqual(migration.applied, expectedMigrations);
  assert.deepEqual(migration.alreadyApplied, []);

  const databaseAdmin = new Client({ connectionString: adminDb });
  await databaseAdmin.connect();
  try {
    const network = await databaseAdmin.query("SELECT id FROM core.network WHERE slug='madrid'");
    assert.equal(network.rowCount, 1);
    const networkId = network.rows[0].id;
    await databaseAdmin.query(`INSERT INTO core.line (network_id, slug, public_code, name_es, name_en, color, text_color, display_order) VALUES ($1, 'c1', 'C1', 'C1', 'C1', '5AA1D8', 'FFFFFF', 1)`, [networkId]);
    await databaseAdmin.query(`INSERT INTO core.station (network_id, public_id, slug_es, slug_en, name_es, name_en) VALUES ($1, 'atocha', 'atocha', 'atocha', 'Atocha', 'Atocha')`, [networkId]);

    const freshness = await databaseAdmin.query(`SELECT
      api.live_vehicle_is_active(
        '2026-08-25'::date,
        '2026-08-25T11:59:00Z'::timestamptz,
        extract(epoch FROM '2026-08-25T11:59:00Z'::timestamptz)::bigint,
        'Europe/Madrid',
        '2026-08-25T12:00:00Z'::timestamptz
      ) AS fresh,
      api.live_vehicle_is_active(
        '2026-08-25'::date,
        '2026-08-25T11:57:59Z'::timestamptz,
        extract(epoch FROM '2026-08-25T11:59:00Z'::timestamptz)::bigint,
        'Europe/Madrid',
        '2026-08-25T12:00:00Z'::timestamptz
      ) AS stale_capture,
      api.live_vehicle_is_active(
        '2026-08-25'::date,
        '2026-08-25T11:59:00Z'::timestamptz,
        extract(epoch FROM '2026-08-25T11:57:59Z'::timestamptz)::bigint,
        'Europe/Madrid',
        '2026-08-25T12:00:00Z'::timestamptz
      ) AS stale_vehicle,
      api.live_vehicle_is_active(
        '2026-08-24'::date,
        '2026-08-25T11:59:00Z'::timestamptz,
        NULL::bigint,
        'Europe/Madrid',
        '2026-08-25T12:00:00Z'::timestamptz
      ) AS wrong_service_date,
      api.live_vehicle_is_active(
        '2026-08-25'::date,
        '2026-08-25T12:00:31Z'::timestamptz,
        NULL::bigint,
        'Europe/Madrid',
        '2026-08-25T12:00:00Z'::timestamptz
      ) AS future_capture`);
    assert.deepEqual(freshness.rows[0], {
      fresh: true,
      stale_capture: false,
      stale_vehicle: false,
      wrong_service_date: false,
      future_capture: false,
    });
  } finally {
    await databaseAdmin.end();
  }

  const web = new Client({ connectionString: webDb, statement_timeout: 5_000, application_name: "atodotren-web-contract-reader" });
  await web.connect();
  try {
    const privileges = await web.query(`SELECT
      has_schema_privilege(current_user, 'api', 'USAGE') AS api_usage,
      has_schema_privilege(current_user, 'core', 'USAGE') AS core_usage,
      has_table_privilege(current_user, 'api.line_catalog', 'SELECT') AS api_line_select,
      has_table_privilege(current_user, 'api.active_live_vehicle', 'SELECT') AS active_live_select,
      has_table_privilege(current_user, 'api.upcoming_station_live_vehicle', 'SELECT') AS station_arrival_select,
      has_table_privilege(current_user, 'api.history_segment_hour', 'SELECT') AS history_segment_select,
      has_function_privilege(current_user, 'api.landing_delay_timeline(text,timestamptz)', 'EXECUTE') AS landing_timeline_execute,
      has_function_privilege(current_user, 'api.live_vehicle_is_active(date,timestamptz,bigint,text,timestamptz)', 'EXECUTE') AS live_predicate_execute,
      has_function_privilege(current_user, 'api.station_live_day_metrics(text,date,timestamptz)', 'EXECUTE') AS station_metrics_execute,
      has_function_privilege(current_user, 'api.station_added_delay_day(date,timestamptz)', 'EXECUTE') AS station_added_delay_execute`);
    assert.deepEqual(privileges.rows[0], {
      api_usage: true,
      core_usage: false,
      api_line_select: true,
      active_live_select: true,
      station_arrival_select: true,
      history_segment_select: true,
      landing_timeline_execute: true,
      live_predicate_execute: true,
      station_metrics_execute: true,
      station_added_delay_execute: true,
    });

    await assert.rejects(web.query("SELECT * FROM core.line"), /permission denied/);
    await assert.rejects(web.query("SELECT * FROM ingest.live_vehicle_state"), /permission denied/);
    await assert.rejects(web.query("SELECT * FROM analytics.daily_line_summary"), /permission denied/);
    await assert.rejects(web.query("SELECT * FROM operations.ingest_health"), /permission denied/);

    const search = await web.query("SELECT * FROM api.catalog_search($1, $2)", ["C-1", 999]);
    assert.equal(search.rowCount, 1);
    assert.equal(search.rows[0].entity_kind, "line");
    assert.equal(search.rows[0].public_code, "C1");
    assert.ok(search.rowCount <= 20);

    const station = await web.query("SELECT * FROM api.catalog_search($1, 12)", ["Atocha"]);
    assert.equal(station.rows.some((row) => row.entity_kind === "station" && row.stable_id === "atocha"), true);

    const activeVehicles = await web.query("SELECT * FROM api.active_live_vehicle");
    assert.equal(activeVehicles.rowCount, 0);
    const upcomingStationVehicles = await web.query("SELECT * FROM api.upcoming_station_live_vehicle");
    assert.equal(upcomingStationVehicles.rowCount, 0);
    const stationMetrics = await web.query("SELECT * FROM api.station_live_day_metrics('atocha', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date, CURRENT_TIMESTAMP)");
    assert.deepEqual(stationMetrics.rows[0], { total_added_delay_seconds: "0", usable_stop_count: "0" });

    const addedDelay = await web.query("SELECT * FROM api.station_added_delay_day((CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date, CURRENT_TIMESTAMP)");
    assert.equal(addedDelay.rowCount, 0);

    const segments = await web.query("SELECT * FROM api.history_segment_hour WHERE network_slug = 'madrid' LIMIT 1");
    assert.equal(segments.rowCount, 0);

    const landingTimeline = await web.query("SELECT * FROM api.landing_delay_timeline('madrid', '2026-08-25T12:00:00Z'::timestamptz)");
    assert.equal(landingTimeline.rowCount, 43);
    assert.equal(landingTimeline.rows[0].accumulated_journey_delay_seconds, "0");
    assert.equal(landingTimeline.rows.every((row) => row.current_accumulated_journey_delay_seconds === "0"), true);
    assert.equal(landingTimeline.rows.at(-1).accumulated_journey_delay_seconds, null);

    const feed = await web.query("SELECT * FROM api.active_feed_version WHERE network_slug = 'madrid'");
    assert.equal(feed.rowCount, 0);
    const topology = await web.query("SELECT * FROM api.schematic_pattern_stop_versioned WHERE network_slug = 'madrid'");
    assert.equal(topology.rowCount, 0);
    const matrix = await web.query("SELECT * FROM api.recent_line_matrix_v2('c1', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date, 6000)");
    assert.equal(matrix.rowCount, 0);
    assert.ok(matrix.fields.some(field => field.name === "pattern_id"));
    assert.ok(matrix.fields.some(field => field.name === "feed_version_id"));
    const outOfRange = new Date();
    outOfRange.setUTCDate(outOfRange.getUTCDate() - 31);
    await assert.rejects(web.query("SELECT * FROM api.recent_line_matrix('c1', $1::date, 6000)", [outOfRange.toISOString().slice(0, 10)]), /outside the 30-day detailed-data window/);

    await assert.rejects(web.query("SELECT * FROM api.recent_line_matrix_v2('c1', $1::date, 6000)", [outOfRange.toISOString().slice(0, 10)]), /outside the 30-day detailed-data window/);

    const { rows: [today] } = await web.query("SELECT ((CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date)::text AS service_date");
    const cutoff = `${today.service_date}T12:00:00Z`;
    let filterCutoff;
    const fixtureAdmin = new Client({ connectionString: adminDb });
    await fixtureAdmin.connect();
    try {
      filterCutoff = await seedStationAddedDelay(fixtureAdmin, today.service_date, cutoff);
    } finally {
      await fixtureAdmin.end();
    }
    const pairedDelays = await web.query("SELECT station_id, sample, delay_sum, delay_sum::numeric / sample AS mean_seconds FROM api.station_added_delay_day($1::date,$2::timestamptz)", [today.service_date, cutoff]);
    assert.deepEqual(pairedDelays.rows.map(({ station_id, sample, delay_sum, mean_seconds }) => ({ station_id, sample, delay_sum, mean_seconds: Number(mean_seconds) })), [
      { station_id: "atocha", sample: "6", delay_sum: "180", mean_seconds: 30 },
    ]);

    // Use the existing canonical fixture to isolate the arrival-board contract.
    const arrivalAdmin = new Client({ connectionString: adminDb });
    await arrivalAdmin.connect();
    try {
      await arrivalAdmin.query(`
        UPDATE core.journey_stop SET scheduled_arrival_at = $1::timestamptz + interval '4 minutes',
          renfe_arrival_at = $1::timestamptz + interval '7 minutes',
          derived_delay_seconds = 180, selected_delay_seconds = 180, selected_delay_source = 'arrival_time',
          evidence_status = 'reported_only', evidence_selected_captured_at = $1::timestamptz - interval '30 seconds'
        WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 2
      `, [cutoff, today.service_date]);
      await arrivalAdmin.query("UPDATE gtfs_static.stop SET platform_code = '3' WHERE stop_id = 'middle'");
      const arrivals = await web.query("SELECT * FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff]);
      assert.equal(arrivals.rowCount, 1);
      const [arrival] = arrivals.rows;
      assert.equal(arrival.vehicle_id, null);
      assert.equal(arrival.arrival_source, "reported");
      assert.equal(arrival.station_expected_arrival_at.toISOString(), new Date(Date.parse(cutoff) + 420_000).toISOString());
      assert.equal(arrival.platform_code, null, "static platform is not an announced assignment");
      assert.equal(arrival.reported_platform_code, null);
      assert.deepEqual(arrival.following_stations.map((station) => station.id), ["atocha"]);
      await arrivalAdmin.query("UPDATE core.journey_stop SET evidence_selected_captured_at = $1::timestamptz - interval '4 minutes' WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 2", [cutoff, today.service_date]);
      assert.equal((await web.query("SELECT * FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff])).rowCount, 0);
      // A fresh vehicle can supply an observed-stop or upstream-delay estimate when
      // the station-specific prediction is stale; position at/past the target wins.
      await arrivalAdmin.query(`
        INSERT INTO ingest.poll_run (captured_at, idempotency_key, feed_kind, started_at, completed_at, result_class, response_duration_ms)
        VALUES ($1::timestamptz - interval '15 seconds', repeat('c',64), 'vehicle_positions',
          $1::timestamptz - interval '16 seconds', $1::timestamptz - interval '15 seconds', 'success', 1)
      `, [cutoff]);
      await arrivalAdmin.query(`
        INSERT INTO ingest.live_vehicle_state (state_key, feed_version_id, source_trip_id, service_date, start_time,
          line_id, branch_id, service_pattern_id, vehicle_id, entity_id, current_stop_sequence, current_stop_id,
          current_station_id, current_status, feed_header_timestamp, captured_at, content_checksum, reported_platform_code, reported_platform_captured_at)
        SELECT 'station-board-position', j.feed_version_id, j.source_trip_id, j.service_date, j.start_time,
          j.line_id, j.branch_id, j.service_pattern_id, 'board-train', 'board-train', 1, s.source_stop_id,
          s.station_id, 'STOPPED_AT', extract(epoch FROM $1::timestamptz - interval '15 seconds')::bigint,
          $1::timestamptz - interval '15 seconds', repeat('d',64), '7', $1::timestamptz - interval '15 seconds'
        FROM core.journey j JOIN core.journey_stop s ON s.service_date = j.service_date AND s.journey_id = j.id
        WHERE j.service_date = $2::date AND j.source_trip_id = 'station-contract-7' AND s.stop_sequence = 1
      `, [cutoff, today.service_date]);
      const inferred = await web.query("SELECT arrival_source, station_expected_arrival_at, reported_platform_code FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff]);
      assert.equal(inferred.rows[0].arrival_source, "train-delay");
      assert.equal(inferred.rows[0].reported_platform_code, null, "upstream track is not the target track");
      assert.equal(inferred.rows[0].station_expected_arrival_at.toISOString(), new Date(Date.parse(cutoff) + 360_000).toISOString());
      const prediction = async () => (await web.query("SELECT arrival_source, station_expected_arrival_at FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff])).rows[0];
      await arrivalAdmin.query("UPDATE core.journey_stop SET evidence_selected_captured_at = $1::timestamptz - interval '20 minutes' WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 1", [cutoff, today.service_date]);
      assert.deepEqual(await prediction(), { arrival_source: "unavailable", station_expected_arrival_at: null });
      await arrivalAdmin.query("UPDATE core.journey_stop SET evidence_selected_captured_at = $1::timestamptz - interval '1 minute' WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 1", [cutoff, today.service_date]);
      // A newer observed stop wins over a prior delay, but a fresh direct
      // Renfe forecast for the target wins over both.
      await arrivalAdmin.query(`
        UPDATE core.journey_stop SET scheduled_arrival_at = $1::timestamptz - interval '5 minutes',
          first_stopped_presence_at = $1::timestamptz - interval '2 minutes', evidence_status = 'observed_presence'
        WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 1
      `, [cutoff, today.service_date]);
      assert.deepEqual(await prediction(), { arrival_source: "observed", station_expected_arrival_at: new Date(Date.parse(cutoff) + 420_000) });
      await arrivalAdmin.query(`
        UPDATE core.journey_stop SET evidence_selected_captured_at = $1::timestamptz - interval '30 seconds',
          renfe_arrival_at = $1::timestamptz + interval '9 minutes', derived_delay_seconds = 300, selected_delay_seconds = 300
        WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 2
      `, [cutoff, today.service_date]);
      assert.deepEqual(await prediction(), { arrival_source: "reported", station_expected_arrival_at: new Date(Date.parse(cutoff) + 540_000) });
      await arrivalAdmin.query(`
        UPDATE core.journey_stop SET renfe_arrival_at = NULL, derived_delay_seconds = NULL, renfe_arrival_delay_seconds = 240, selected_delay_seconds = 240, selected_delay_source = 'provided_delay'
        WHERE service_date = $1::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 2
      `, [today.service_date]);
      assert.deepEqual(await prediction(), { arrival_source: "reported", station_expected_arrival_at: new Date(Date.parse(cutoff) + 480_000) });
      await arrivalAdmin.query(`
        UPDATE core.journey_stop SET renfe_arrival_at = $1::timestamptz - interval '1 minute', derived_delay_seconds = -300, selected_delay_seconds = -300, selected_delay_source = 'arrival_time'
        WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 2
      `, [cutoff, today.service_date]);
      assert.deepEqual(await prediction(), { arrival_source: "observed", station_expected_arrival_at: new Date(Date.parse(cutoff) + 420_000) });
      await arrivalAdmin.query(`UPDATE ingest.live_vehicle_state v SET current_stop_sequence = 2,
        current_station_id = s.id, current_stop_id = 'middle', current_status = 'INCOMING_AT'
        FROM core.station s WHERE v.state_key = 'station-board-position' AND s.public_id = 'middle'`);
      const approaching = await web.query("SELECT platform_code, reported_platform_code FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff]);
      assert.deepEqual(approaching.rows, [{ platform_code: null, reported_platform_code: "7" }]);
      await arrivalAdmin.query("UPDATE ingest.live_vehicle_state SET reported_platform_captured_at = captured_at - interval '30 seconds' WHERE state_key = 'station-board-position'");
      const oldAssignment = await web.query("SELECT reported_platform_code FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff]);
      assert.deepEqual(oldAssignment.rows, [{ reported_platform_code: null }], "an older snapshot assignment cannot leak into a newer position");
      await arrivalAdmin.query("UPDATE ingest.live_vehicle_state SET current_status = 'STOPPED_AT' WHERE state_key = 'station-board-position'");
      assert.equal((await web.query("SELECT * FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff])).rowCount, 0);
      await arrivalAdmin.query("DELETE FROM ingest.live_vehicle_state WHERE state_key = 'station-board-position'");
      await arrivalAdmin.query("UPDATE core.journey_stop SET evidence_selected_captured_at = $1::timestamptz - interval '30 seconds', first_stopped_presence_at = $1::timestamptz WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 3", [cutoff, today.service_date]);
      await arrivalAdmin.query("UPDATE core.journey_stop SET evidence_selected_captured_at = $1::timestamptz - interval '30 seconds', renfe_arrival_at = $1::timestamptz + interval '7 minutes', derived_delay_seconds = 180, selected_delay_seconds = 180 WHERE service_date = $2::date AND source_trip_id = 'station-contract-7' AND stop_sequence = 2", [cutoff, today.service_date]);
      assert.equal((await web.query("SELECT * FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [cutoff])).rowCount, 0);
    } finally { await arrivalAdmin.end(); }

    // Compare the legacy wrapper and true pre-limit filtering through the web login.
    const all = await web.query("SELECT line_slug FROM api.upcoming_station_arrivals('madrid','middle',10,$1::timestamptz)", [filterCutoff]);
    assert.deepEqual(all.rows.map((row) => row.line_slug), Array(10).fill("c1"));
    const filtered = (lines, stop) => web.query("SELECT line_slug, source_trip_id FROM api.upcoming_station_arrivals_filtered('madrid','middle',10,$1::timestamptz,$2::text[],$3::text)", [filterCutoff, lines, stop]);
    assert.deepEqual((await filtered(["c2", "c7"], "atocha")).rows, [
      { line_slug: "c2", source_trip_id: "filter-c2" },
      { line_slug: "c7", source_trip_id: "filter-c7" },
    ]);
    assert.deepEqual((await filtered(["c2"], null)).rows.map((row) => row.source_trip_id), ["filter-c2", "filter-c2-skipped"]);
    assert.equal((await filtered(["c1"], "atocha")).rowCount, 0);
    assert.equal((await filtered([], "upstream")).rowCount, 0);
    assert.equal((await filtered([], "atocha")).rowCount, 2);

    const started = performance.now();
    for (let index = 0; index < 25; index += 1) await web.query("SELECT * FROM api.catalog_search('C1', 12)");
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2_500, `25 representative catalog queries took ${elapsed.toFixed(1)}ms`);
    console.log(JSON.stringify({ web_public_api_contract: true, representative_queries: 25, elapsed_ms: Number(elapsed.toFixed(1)), average_ms: Number((elapsed / 25).toFixed(2)) }));
  } finally {
    await web.end();
  }
} finally {
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [databaseName]);
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
  } finally {
    await admin.end();
  }
}
