#!/usr/bin/env bash
set -Eeuo pipefail

# Always create a disposable database; never use inherited production URLs.
suite="${1:?usage: with-postgres.sh analytics|canonicalize|evidence|persist|poll-loop|static-index|worker-core|runtime-package|telegram-state|telegram-report|telegram-service|telegram-daemon-benchmark}"
shift
case "$suite" in
  analytics|canonicalize|evidence|persist|poll-loop|static-index|runtime-package|telegram-state|telegram-report|telegram-service|telegram-daemon-benchmark) [[ "$#" == 0 ]] || exit 2 ;;
  worker-core) [[ "$#" == 0 || ( "$#" == 2 && "$1" == real ) ]] || exit 2 ;;
  *) exit 2 ;;
esac
container="atodotren-resource-audit-${BASHPID}"
password='local-transfer-password'
cleanup() {
  status=$?
  if (( status != 0 )); then docker logs --tail 100 "$container" >&2 || true; fi
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach --name "$container" \
  --env POSTGRES_DB=atodotren_audit \
  --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD="$password" \
  --env ATODOTREN_WORKER_PASSWORD="$password" \
  --env ATODOTREN_TELEGRAM_PASSWORD="$password" \
  --env ATODOTREN_WEB_PASSWORD="$password" \
  --publish 127.0.0.1::5432 \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d atodotren_audit' \
  --health-interval 1s --health-timeout 5s --health-retries 60 \
  --volume "$PWD/docker/postgres/init/001-runtime-roles.sh:/docker-entrypoint-initdb.d/001-runtime-roles.sh:ro" \
  postgres:18.7-bookworm >/dev/null

for attempt in {1..90}; do
  health="$(docker inspect --format '{{.State.Health.Status}}' "$container")"
  if [[ "$health" == healthy ]]; then break; fi
  if [[ "$health" == unhealthy || "$attempt" == 90 ]]; then
    docker logs "$container" >&2
    exit 1
  fi
  sleep 1
done
port="$(docker port "$container" 5432/tcp | sed -E 's/.*:([0-9]+)$/\1/')"
export TEST_ADMIN_DATABASE_URL="postgresql://postgres:$password@127.0.0.1:$port/atodotren_audit"
export TEST_MIGRATOR_DATABASE_URL="postgresql://atodotren_migrator:$password@127.0.0.1:$port/atodotren_audit"
export TEST_WORKER_DATABASE_URL="postgresql://atodotren_worker:$password@127.0.0.1:$port/atodotren_audit"
export TEST_TELEGRAM_DATABASE_URL="postgresql://atodotren_telegram:$password@127.0.0.1:$port/atodotren_audit"
export TEST_WEB_DATABASE_URL="postgresql://atodotren_web:$password@127.0.0.1:$port/atodotren_audit"
export TZ=UTC
if [[ "${NATIVE_REGRESSION_PREBUILT:-false}" == true ]]; then
  test -x crates/worker-native/target/release/atodotren-native
  test -f tests/dist/helpers/zip.js
else
  npm run build --silent
  npm run test:compile --silent
fi
if [[ "$suite" == runtime-package ]]; then export ATODOTREN_RUNTIME_PACKAGE_CI=true; fi
node "tests/native-runtime/$suite.mjs" "$@"
