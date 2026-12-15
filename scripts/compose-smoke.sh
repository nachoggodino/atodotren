#!/usr/bin/env bash
set -Eeuo pipefail

environment_file="${1:-example.env}"
project_name="atodotren-smoke-${BASHPID}"
export ATODOTREN_NATIVE_IMAGE="atodotren-native:smoke-${BASHPID}"
# Never inherit live credentials or database name into this disposable stack.
export POSTGRES_DB=atodotren_audit POSTGRES_USER=postgres
export POSTGRES_PASSWORD=local-smoke-password ATODOTREN_WORKER_PASSWORD=local-smoke-password
export ATODOTREN_TELEGRAM_PASSWORD=local-smoke-password ATODOTREN_WEB_PASSWORD=local-smoke-password

if ! command -v docker >/dev/null 2>&1; then
  echo 'Docker is required for the Compose smoke test; the test was not run.' >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo 'Python 3 is required to generate the dated Compose smoke fixture.' >&2
  exit 1
fi
if [[ ! -f "${environment_file}" ]]; then
  echo "Environment file not found: ${environment_file}" >&2
  exit 1
fi

fixture_directory="$(mktemp -d)"
export SMOKE_STATIC_FIXTURE="${fixture_directory}/representative-madrid.zip"
# Pin the service day for the whole run, including executions crossing Madrid midnight.
export FAKE_FEED_SERVICE_DATE="$(TZ=Europe/Madrid date +%Y%m%d)"

cleanup() {
  POSTGRES_PORT=0 docker compose --project-name "${project_name}" --env-file "${environment_file}" \
    --file compose.yaml --file compose.smoke.yaml down \
    --volumes --remove-orphans >/dev/null 2>&1 || true
  docker image rm "${ATODOTREN_NATIVE_IMAGE}" >/dev/null 2>&1 || true
  rm -rf -- "${fixture_directory}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

python3 scripts/build-smoke-static-fixture.py \
  tests/fixtures/gtfs-static/representative.zip "${SMOKE_STATIC_FIXTURE}" "${FAKE_FEED_SERVICE_DATE}"
chmod 644 "${SMOKE_STATIC_FIXTURE}"

compose() {
  POSTGRES_PORT=0 docker compose --project-name "${project_name}" --env-file "${environment_file}" \
    --file compose.yaml --file compose.smoke.yaml "$@"
}

fake_telegram_count() {
  compose exec --no-TTY fake-telegram node -e "fetch('http://localhost:4020/state').then(r=>r.json()).then(s=>console.log(s.sentMessages.length))"
}

cargo build --locked --release --manifest-path crates/worker-native/Cargo.toml
mkdir -p "${fixture_directory}/native-image"
cp crates/worker-native/target/release/atodotren-native "${fixture_directory}/native-image/"
cp -a migrations "${fixture_directory}/native-image/"
docker build -f docker/worker-native/Dockerfile -t "${ATODOTREN_NATIVE_IMAGE}" "${fixture_directory}/native-image"
compose build migrate
# This exact image is exercised below; verify the production image excludes the test server.
docker run --rm --entrypoint sh atodotren-worker:milestone-5 -c 'test ! -e /app/tests/fixtures/fake-telegram-server.mjs'
# A dynamically published Docker port can change when a stopped container
# starts again. Keep the same loopback endpoint during the outage/recovery.
export SMOKE_DB_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
compose up --detach --wait postgres fake-feed
[[ "$(compose port postgres 5432)" == "127.0.0.1:${SMOKE_DB_PORT}" ]]
export SMOKE_FEED_PORT="$(compose port fake-feed 4010 | sed -E 's/.*:([0-9]+)$/\1/')"
[[ "${SMOKE_DB_PORT}" =~ ^[0-9]+$ && "${SMOKE_FEED_PORT}" =~ ^[0-9]+$ ]]
compose up --detach worker
for service in role-bootstrap migrate static-import; do
  service_id="$(compose ps --all --quiet "${service}")"
  exit_code="$(docker inspect --format '{{.State.ExitCode}}' "${service_id}")"
  if [[ "${exit_code}" != '0' ]]; then
    echo "Compose dependency-chain service ${service} exited with ${exit_code}" >&2
    exit 1
  fi
done

# The auxiliary Node image is only a read-only inspector of the persistent
# SQLite file; the running Rust worker owns all spool writes.
spool_query() {
  compose run --rm --no-deps --user 1000:1000 --entrypoint node spool-init --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/spool/realtime.sqlite', { readOnly: true }); try { console.log(Object.values(db.prepare(process.argv[1]).get())[0]); } finally { db.close(); }" "$1"
}

spool_pending_count() {
  spool_query 'SELECT count(*) FROM pending_operation'
}

poll_count='0'
for _attempt in {1..30}; do
  poll_count="$(compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --tuples-only --no-align --command "SELECT count(*) FROM ingest.poll_run WHERE result_class = '\''success'\''"')"
  if [[ "${poll_count}" -ge 6 ]]; then break; fi
  sleep 1
done
if [[ "${poll_count}" -lt 6 ]]; then
  compose logs worker fake-feed >&2
  echo "Deterministic realtime ingestion did not produce enough successful polls: ${poll_count}" >&2
  exit 1
fi

compose stop postgres >/dev/null
spool_pending='0'
for _attempt in {1..30}; do
  spool_pending="$(spool_pending_count)"
  if [[ "${spool_pending}" -gt 0 ]]; then break; fi
  sleep 1
done
if [[ "${spool_pending}" -le 0 ]]; then
  compose logs worker >&2
  echo 'Worker did not queue normalized operations while PostgreSQL was stopped.' >&2
  exit 1
fi

# Capture an actual outstanding operation, independently of the worker report.
pending_key="$(spool_query 'SELECT idempotency_key FROM pending_operation ORDER BY sequence LIMIT 1')"
[[ "${pending_key}" =~ ^[0-9a-f]{64}$ ]]
compose start postgres >/dev/null
compose up --detach --wait --no-recreate postgres >/dev/null
actual_db_port="$(compose port postgres 5432)"
if [[ "${actual_db_port}" != "127.0.0.1:${SMOKE_DB_PORT}" ]]; then
  echo "PostgreSQL published endpoint changed during recovery: ${actual_db_port}" >&2
  exit 1
fi
for _attempt in {1..30}; do
  spool_pending="$(spool_pending_count)"
  if [[ "${spool_pending}" == '0' ]]; then break; fi
  sleep 1
done
if [[ "${spool_pending}" != '0' ]]; then
  compose logs worker >&2
  echo "SQLite spool did not replay after PostgreSQL recovery: ${spool_pending} pending" >&2
  exit 1
fi

# Draining must mean a committed replay, not expiration or capacity shedding.
replayed_poll="$(compose exec --no-TTY postgres psql --username postgres --dbname atodotren_audit --tuples-only --no-align --command "SELECT count(*) FROM ingest.poll_run WHERE idempotency_key = '${pending_key}'")"
if [[ "${replayed_poll}" != '1' ]]; then
  echo "Queued poll was not durably replayed: ${replayed_poll}" >&2
  exit 1
fi

compose restart worker >/dev/null
sleep 2
if [[ "$(compose ps --status running --quiet worker | wc -l | tr -d ' ')" != '1' ]]; then
  compose logs worker >&2
  echo 'Continuous worker did not restart successfully.' >&2
  exit 1
fi

compose run --rm --no-deps role-bootstrap
compose run --rm --no-deps migrate
repeat_report="$(compose run --rm --no-deps static-import import-static --file /fixtures/representative-madrid.zip --json)"
if ! grep -q '"result":"unchanged"' <<<"${repeat_report}"; then
  echo "Repeated fixture import was not checksum-idempotent: ${repeat_report}" >&2
  exit 1
fi
compose run --rm --no-deps worker doctor
maintenance_report="$(compose run --rm --no-deps maintenance maintain --once)"
python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["cyclesAttempted"]==1 and r["operationFailures"]==0 and not r["stoppedBySignal"]' "${maintenance_report}"
# The manual administrative CLI remains TypeScript; exercise its retention
# planning contract separately from the native automatic scheduler.
compose run --rm --no-deps static-import finalize --limit 1 --retention

realtime_state="$(compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --tuples-only --no-align --field-separator=, --command "SELECT (SELECT count(*) FROM ingest.stop_evidence WHERE evidence_classification = '\''reported_prediction'\''), (SELECT count(*) FROM ingest.stop_evidence WHERE evidence_classification = '\''observed_presence'\''), (SELECT count(*) FROM ingest.service_alert), (SELECT count(*) FROM ingest.live_vehicle_state)"')"
IFS=',' read -r prediction_count presence_count alert_count vehicle_count <<<"${realtime_state}"
if [[ "${prediction_count}" != '2' || "${presence_count}" != '1' || "${alert_count}" != '1' || "${vehicle_count}" != '1' ]]; then
  compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --command "SELECT feed_kind, sum(matched_madrid_count) AS matched, sum(unmatched_count) AS unmatched, sum(invalid_count) AS invalid FROM ingest.poll_run GROUP BY feed_kind"' >&2
  compose logs --tail 100 worker fake-feed >&2
  echo "Unexpected realtime deduplication state: ${realtime_state}" >&2
  exit 1
fi

compose run --rm --no-deps --entrypoint node static-import --input-type=module -e "import { gunzipSync } from 'node:zlib'; import pg from 'pg'; const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }); const result = await pool.query('SELECT compressed_payload FROM ingest.filtered_payload'); for (const row of result.rows) { const text = gunzipSync(row.compressed_payload).toString('utf8'); if (text.includes('20TRIP-A') || text.includes('national-trip-update')) process.exitCode = 1; } await pool.end();"

madrid_only="$(compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --tuples-only --no-align --command "SELECT count(*) FROM gtfs_static.route AS route JOIN gtfs_static.feed_version AS version ON version.id = route.feed_version_id WHERE version.status = '\''active'\'' AND route.route_id LIKE '\''20%'\''"')"
if [[ "${madrid_only}" != '0' ]]; then
  echo "Compose fixture retained non-Madrid routes: ${madrid_only}" >&2
  exit 1
fi

compose up --detach --wait fake-telegram
export SMOKE_TELEGRAM_PORT="$(compose port fake-telegram 4020 | sed -E 's/.*:([0-9]+)$/\1/')"
[[ "${SMOKE_TELEGRAM_PORT}" =~ ^[0-9]+$ ]]
compose up --detach --wait telegram-ops
for _attempt in {1..30}; do
  if [[ "$(fake_telegram_count)" -ge 1 ]]; then break; fi
  sleep 1
done
telegram_state="$(compose exec --no-TTY fake-telegram node -e "fetch('http://localhost:4020/state').then(r=>r.json()).then(s=>console.log(JSON.stringify(s)))")"
if ! grep -q 'System status' <<<"${telegram_state}" || ! grep -q '"parse_mode":"HTML"' <<<"${telegram_state}"; then
  compose logs telegram-ops fake-telegram >&2
  echo "Fake Telegram command did not round-trip: ${telegram_state}" >&2
  exit 1
fi

before_test="$(fake_telegram_count)"
compose run --rm --no-deps telegram-ops telegram-ops test-notification --confirm-send >/dev/null
after_test="$(fake_telegram_count)"
if [[ "${after_test}" -ne $((before_test + 1)) ]]; then
  compose logs telegram-ops fake-telegram >&2
  echo "One-shot Telegram test did not send exactly one fake message: before=${before_test}, after=${after_test}" >&2
  exit 1
fi

before_restart="$(fake_telegram_count)"
compose restart telegram-ops >/dev/null
sleep 3
after_restart="$(fake_telegram_count)"
if [[ "${after_restart}" != "${before_restart}" ]]; then
  compose logs telegram-ops fake-telegram >&2
  echo "Telegram restart duplicated a delivered command/digest: before=${before_restart}, after=${after_restart}" >&2
  exit 1
fi

compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command "INSERT INTO operations.notification_incident (incident_key, opened_at, last_observed_at, occurrence_count, is_open, details) VALUES ('\''spool.shedding'\'', clock_timestamp(), clock_timestamp(), 1, true, '\''{}'\''::jsonb) ON CONFLICT (incident_key) DO UPDATE SET opened_at=EXCLUDED.opened_at,last_observed_at=EXCLUDED.last_observed_at,occurrence_count=1,is_open=true,recovered_at=NULL"' >/dev/null
incident_baseline="$(fake_telegram_count)"
for _attempt in {1..75}; do
  current="$(fake_telegram_count)"
  if [[ "${current}" -gt "${incident_baseline}" ]]; then break; fi
  sleep 1
done
active_count="$(compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --tuples-only --no-align --command "SELECT count(*) FROM operations.telegram_delivery WHERE delivery_type='\''incident_active'\'' AND delivered_at IS NOT NULL"')"
if [[ "${active_count}" != '1' ]]; then
  compose logs telegram-ops >&2
  echo "Expected exactly one Telegram ACTIVE incident delivery, got ${active_count}" >&2
  exit 1
fi

compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command "UPDATE operations.notification_incident SET is_open=false,recovered_at=clock_timestamp(),last_observed_at=clock_timestamp() WHERE incident_key='\''spool.shedding'\''"' >/dev/null
for _attempt in {1..75}; do
  recovery_count="$(compose exec --no-TTY postgres sh -c 'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --tuples-only --no-align --command "SELECT count(*) FROM operations.telegram_delivery WHERE delivery_type='\''incident_recovery'\'' AND delivered_at IS NOT NULL"')"
  if [[ "${recovery_count}" == '1' ]]; then break; fi
  sleep 1
done
if [[ "${recovery_count:-0}" != '1' ]]; then
  compose logs telegram-ops >&2
  echo "Expected exactly one Telegram RECOVERY delivery, got ${recovery_count:-0}" >&2
  exit 1
fi

container_id="$(compose ps --quiet postgres)"
health="$(docker inspect --format '{{.State.Health.Status}}' "${container_id}")"
telegram_container_id="$(compose ps --quiet telegram-ops)"
telegram_health="$(docker inspect --format '{{.State.Health.Status}}' "${telegram_container_id}")"
if [[ "${health}" != 'healthy' || "${telegram_health}" != 'healthy' ]]; then
  echo "Unexpected container health: postgres=${health}, telegram=${telegram_health}" >&2
  exit 1
fi

echo 'Compose smoke passed: startup ordering with idempotent role bootstrap, fake feeds, spool interruption/replay, worker restart, migration/import idempotency, native maintenance and administrative retention commands, fake Telegram command round-trip and one-shot test, Telegram restart idempotency, meaningful Telegram freshness health, and sole Telegram ACTIVE/RECOVERY incident delivery.'
