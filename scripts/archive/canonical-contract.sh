#!/usr/bin/env bash
# Requires npm ci, Docker and a Python environment with archive/requirements.txt.
set -Eeuo pipefail

python="${ARCHIVE_PYTHON:-python3}"
container="atodotren-canonical-archive-$$"
database="atodotren_archive_test"
admin_password="local-archive-test-admin-password"
backup_password="local-archive-test-backup-password"
trap 'docker rm --force "${container}" >/dev/null 2>&1 || true' EXIT

docker run --detach --name "${container}" \
  --env POSTGRES_DB="${database}" \
  --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD="${admin_password}" \
  --env ATODOTREN_WORKER_PASSWORD=local-archive-test-worker-password \
  --env ATODOTREN_TELEGRAM_PASSWORD=local-archive-test-telegram-password \
  --env ATODOTREN_WEB_PASSWORD=local-archive-test-web-password \
  --publish 127.0.0.1::5432 \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d atodotren_archive_test' \
  --health-interval 1s --health-timeout 5s --health-retries 30 \
  --volume "${PWD}/docker/postgres/init/001-runtime-roles.sh:/docker-entrypoint-initdb.d/001-runtime-roles.sh:ro" \
  postgres:18.7-bookworm >/dev/null
for _attempt in {1..60}; do
  health="$(docker inspect --format '{{.State.Health.Status}}' "${container}")"
  if [[ "${health}" == 'healthy' || "${health}" == 'unhealthy' ]]; then break; fi
  sleep 1
done
if [[ "${health}" != 'healthy' ]]; then
  docker logs "${container}" >&2
  exit 1
fi

docker exec "${container}" psql -X -v ON_ERROR_STOP=1 -U postgres -d "${database}" \
  -c "CREATE ROLE archive_backup LOGIN INHERIT PASSWORD '${backup_password}'" \
  -c 'GRANT atodotren_backup_reader TO archive_backup WITH ADMIN FALSE, INHERIT TRUE, SET FALSE' >/dev/null
port="$(docker port "${container}" 5432/tcp | sed -E 's/.*:([0-9]+)$/\1/')"
export TEST_ARCHIVE_ADMIN_DATABASE_URL="postgresql://postgres:${admin_password}@127.0.0.1:${port}/${database}"
export TEST_ARCHIVE_MIGRATOR_DATABASE_URL="postgresql://atodotren_migrator:${admin_password}@127.0.0.1:${port}/${database}"
export ARCHIVE_BACKUP_DATABASE_URL="postgresql://archive_backup:${backup_password}@127.0.0.1:${port}/${database}"

npm run build --workspace @atodotren/worker
node --input-type=module - <<'JS'
import { migrateToLatest } from './packages/db/dist/index.js';
const result = await migrateToLatest({
  migrationsDirectory: 'migrations',
  connection: {
    url: process.env.TEST_ARCHIVE_MIGRATOR_DATABASE_URL,
    sslMode: 'disable', poolMax: 2, connectionTimeoutMs: 5_000,
    idleTimeoutMs: 5_000, statementTimeoutMs: 30_000,
    applicationName: 'canonical-archive-contract',
  },
});
console.log(`Applied ${result.applied.length} migrations in the isolated archive fixture.`);
JS
"$python" tests/archive/canonical_test.py -v
