#!/usr/bin/env bash
# Use a disposable verified prebuilt bundle or locally built audit image. No production mounts, Compose,
# credentials, published ports, or external network in the test containers.
set -Eeuo pipefail
cd "$(dirname "$(realpath "$0")")"
[[ $(id -u) != 0 && $(uname -m) == aarch64 ]] || { echo 'Run as normal ARM64 user'; exit 1; }
use_sudo=$(printenv PI_AUDIT_USE_SUDO || true)
d(){ if [[ "$use_sudo" == 1 ]]; then sudo -n docker --host unix:///var/run/docker.sock "$@"; else docker --host unix:///var/run/docker.sock "$@"; fi; }
d info --format '{{.MemoryLimit}} {{.SwapLimit}} {{.CPUCfsQuota}}' | grep -qx 'true true true' || { echo 'Docker access and CPU/memory/swap limits required; do not change host configuration'; exit 1; }
local_image=false
case "$#" in
  0) ;;
  1) [[ "$1" == --local-image ]] || exit 2; local_image=true ;;
  *) exit 2 ;;
esac
read -r commit < candidate.txt
[[ $commit =~ ^[0-9a-f]{40}$ ]]
sha256sum -c pi-audit.sha256
available=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
[[ $available -ge 3145728 ]] || { echo 'Require >= 3 GiB MemAvailable'; exit 1; }
if ! vmstat 1 6 | awk 'NR>3 && ($7+$8)>1024 {busy++} END{exit busy>=3}'; then
 echo 'Active swapping detected; stop without changing swap'; exit 1
fi
cycles=$(printenv PI_AUDIT_CYCLES || echo 60)
[[ $cycles =~ ^(20|60)$ ]] || { echo 'Choose 20 or 60 cycles'; exit 1; }
image="atodotren-pi-audit:$commit"
pgimage=postgres:18.7-bookworm
if [[ "$local_image" == false ]]; then
 d load -i pi-audit.tar.gz
else
 read -r expected_image < local-image.txt
 [[ "$expected_image" =~ ^sha256:[0-9a-f]{64}$ ]]
 [[ $(d image inspect "$image" --format "{{.Id}}") == "$expected_image" ]]
fi
[[ $(d image inspect "$image" --format '{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}') == "arm64 $commit" ]]
d image inspect "$pgimage" >/dev/null 2>&1 || d pull "$pgimage"
out=$(mktemp -d "$PWD/pi-audit-results.XXXXXXXX")
chmod 700 "$out"
suffix=$(basename "$out" | cut -d. -f2)
db="atodotren-pi-audit-db-$suffix"
job="atodotren-pi-audit-run-$suffix"
dbid="";jobid="";watch="";mainpid=$$
cleanup(){
 local code=$?
 trap - EXIT INT TERM
 [[ -z "$watch" ]] || { kill "$watch" 2>/dev/null || true; wait "$watch" 2>/dev/null || true; }
 [[ -z "$jobid" ]] || d rm -f "$jobid" >/dev/null 2>&1 || true
 [[ -z "$dbid" ]] || d rm -f -v "$dbid" >/dev/null 2>&1 || true
 echo "Audit exit=$code; results: $out"
 exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
watch_host(){
 local busy=0 avail temp si so
 while sleep 5; do
  avail=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  temp=0; if [[ -r /sys/class/thermal/thermal_zone0/temp ]]; then read -r temp < /sys/class/thermal/thermal_zone0/temp; fi
  read -r si so < <(vmstat 1 2 | tail -1 | awk '{print $7,$8}')
  printf '%s available_kib=%s temp_mC=%s si=%s so=%s\n' "$(date -u +%FT%TZ)" "$avail" "$temp" "$si" "$so" >> "$out/host-monitor.txt"
  if (( si+so>1024 )); then busy=$((busy+1)); else busy=0; fi
  if (( avail<2097152 || temp>=75000 || busy>=3 )); then
   echo 'Host safety threshold exceeded' >> "$out/host-monitor.txt"
   kill -TERM "$mainpid"; return
  fi
 done
}
watch_host & watch=$!
for runtime in ts rust; do
 dbid=$(d create --name "$db" --network none --memory 768m --memory-swap 768m --cpus 0.75 --pids-limit 128 --shm-size 128m \
  --env POSTGRES_DB=atodotren_audit --env POSTGRES_USER=postgres --env POSTGRES_PASSWORD="$password" \
  --env ATODOTREN_WORKER_PASSWORD="$password" --env ATODOTREN_TELEGRAM_PASSWORD="$password" --env ATODOTREN_WEB_PASSWORD="$password" \
  --mount "type=bind,source=$PWD/001-runtime-roles.sh,target=/docker-entrypoint-initdb.d/001-runtime-roles.sh,readonly" \
  "$pgimage" -c shared_buffers=64MB -c max_connections=30)
 d start "$dbid" >/dev/null
 ready=0
 for ((i=0;i<90;i++)); do
  if d exec "$dbid" pg_isready -h 127.0.0.1 -U postgres -d atodotren_audit >/dev/null 2>&1; then ready=1;break;fi
  sleep 1
 done
 if [[ $ready != 1 ]]; then
  d logs "$dbid" > "$out/$runtime-postgres-startup.log" 2>&1 || true
  echo 'Disposable PostgreSQL did not start; see local startup log'
  exit 1
 fi
 # Share the private loopback of this disposable DB, with no external NIC.
 jobid=$(d create --name "$job" --network "container:$dbid" --memory 1024m --memory-swap 1024m --cpus 1 --pids-limit 128 \
  --user "$(id -u):$(id -g)" --mount "type=bind,source=$out,target=/app/rust-soak-report" \
  --env TEST_ADMIN_DATABASE_URL="postgresql://postgres:$password@127.0.0.1:5432/atodotren_audit" \
  --env TEST_MIGRATOR_DATABASE_URL="postgresql://atodotren_migrator:$password@127.0.0.1:5432/atodotren_audit" \
  --env TEST_WORKER_DATABASE_URL="postgresql://atodotren_worker:$password@127.0.0.1:5432/atodotren_audit" \
  --env SOAK_CYCLES="$cycles" --env SOAK_TRAINS=120 --env SOAK_INTERVAL_MS=1000 --env SOAK_MAINTENANCE_INTERVAL_MS=2000 \
  "$image" audit "$runtime")
 d start "$jobid" >/dev/null
 deadline=$((SECONDS+600))
 while [[ $(d inspect "$jobid" --format '{{.State.Running}}') == true ]]; do
  (( SECONDS<deadline )) || { echo 'Audit exceeded deadline';exit 1; }
  sleep 2
 done
 d logs "$jobid" > "$out/$runtime.log" 2>&1
 [[ $(d inspect "$jobid" --format '{{.State.ExitCode}} {{.State.OOMKilled}}') == '0 false' ]] || { echo "$runtime audit failed; inspect local result without sharing credentials";exit 1; }
 d rm "$jobid" >/dev/null;jobid=""
 d rm -f -v "$dbid" >/dev/null;dbid=""
done
jobid=$(d create --name "$job" --network none --memory 256m --memory-swap 256m --cpus 0.5 --pids-limit 64 --user "$(id -u):$(id -g)" --mount "type=bind,source=$out,target=/app/rust-soak-report" "$image" report)
d start -a "$jobid"
[[ $(d inspect "$jobid" --format '{{.State.ExitCode}}') == 0 ]]
d rm "$jobid" >/dev/null;jobid=""
echo 'ISOLATED PI AUDIT OK'
cat "$out/report.md"
