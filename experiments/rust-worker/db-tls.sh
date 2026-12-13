#!/usr/bin/env bash
set -Eeuo pipefail

# Always create a disposable database; never use inherited production URLs.
mode="rust-evidence"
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
export TEST_TLS_DATABASE_URL="postgresql://atodotren_worker:$password@localhost:$port/atodotren_audit"
certdir="$(mktemp -d)"
trap 'rm -rf "$certdir"; cleanup' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=atodotren-test-ca' \
  -addext 'basicConstraints=critical,CA:TRUE' -keyout "$certdir/ca.key" -out "$certdir/ca.pem" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=localhost' \
  -keyout "$certdir/server.key" -out "$certdir/server.csr" >/dev/null 2>&1
printf 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > "$certdir/ext.cnf"
openssl x509 -req -in "$certdir/server.csr" -CA "$certdir/ca.pem" -CAkey "$certdir/ca.key" \
  -CAcreateserial -days 2 -extfile "$certdir/ext.cnf" -out "$certdir/server.pem" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=wrong-test-ca' \
  -addext 'basicConstraints=critical,CA:TRUE' -keyout "$certdir/wrong.key" -out "$certdir/wrong.pem" >/dev/null 2>&1
docker cp "$certdir/server.pem" "$container:/tmp/server.pem"
docker cp "$certdir/server.key" "$container:/tmp/server.key"
docker exec -u root "$container" sh -c 'chown postgres:postgres /tmp/server.pem /tmp/server.key && chmod 600 /tmp/server.key'
docker exec "$container" psql -U postgres -d atodotren_audit -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET ssl_cert_file='/tmp/server.pem'"
docker exec "$container" psql -U postgres -d atodotren_audit -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET ssl_key_file='/tmp/server.key'"
docker exec "$container" psql -U postgres -d atodotren_audit -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET ssl=on"
docker exec "$container" psql -U postgres -d atodotren_audit -v ON_ERROR_STOP=1 -c 'SELECT pg_reload_conf()'
for i in {1..20}; do
  if [[ "$(docker exec "$container" psql -U postgres -d atodotren_audit -Atc 'SHOW ssl')" == on ]]; then break; fi
  sleep 1
done
mkdir -p rust-tls-report
python3 - "$certdir" <<'PY'
import json,sys
from pathlib import Path
p=Path(sys.argv[1])
cases=[dict(mode='disable'),dict(mode='verify-full',ca=str(p/'ca.pem')),dict(mode='verify-full',ca=str(p/'wrong.pem')),dict(mode='verify-full',ca=str(p/'ca.pem'),host='127.0.0.1'),dict(mode='require'),dict(mode='verify-full')]
Path('rust-tls-report/fixture.json').write_text(json.dumps(dict(cases=cases)))
PY
/usr/bin/time -f '%U %S %M %e' -o rust-tls-report/tls.time experiments/rust-worker/lab/target/release/atodotren-rust-lab db-tls rust-tls-report/fixture.json 1 > rust-tls-report/report.json
python3 - <<'PY'
import json
r=json.load(open('rust-tls-report/report.json'))['result']
assert [x['ok'] for x in r]==[True,True,False,False,False,False],r
assert not r[0]['ssl'] and r[1]['ssl'],r
assert r[1]['statementTimeout']=='1500ms',r
assert r[1]['applicationName']=='atodotren-native-tls-audit',r
print('POSTGRES TLS VERIFIED: valid CA accepted, wrong CA and hostname rejected, require cannot silently downgrade')
print(json.dumps(r))
PY
