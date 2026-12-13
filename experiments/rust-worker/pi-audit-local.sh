#!/usr/bin/env bash
# Build the exact Git checkout in disposable resource-limited containers,
# then invoke the same audit harness as the prebuilt CI bundle. No gh needed.
set -Eeuo pipefail
umask 077
[[ $(id -u) != 0 && $(uname -m) == aarch64 ]] || { echo 'Run as normal ARM64 user'; exit 1; }
root=$(git -C "$(dirname "$(realpath "$0")")" rev-parse --show-toplevel)
commit=$(git -C "$root" rev-parse HEAD)
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
git -C "$root" diff --quiet HEAD -- || { echo 'Require an unmodified tracked checkout'; exit 1; }
if (( $# > 1 )); then echo 'Usage: pi-audit-local.sh [expected-commit]'; exit 2; fi
if (( $# == 1 )); then [[ "$1" == "$commit" ]] || { echo 'Candidate commit mismatch'; exit 1; }; fi
use_sudo=$(printenv PI_AUDIT_USE_SUDO || true)
d(){ if [[ "$use_sudo" == 1 ]]; then sudo -n docker --host unix:///var/run/docker.sock "$@"; else docker --host unix:///var/run/docker.sock "$@"; fi; }
d info --format '{{.MemoryLimit}} {{.SwapLimit}} {{.CPUCfsQuota}}' | grep -qx 'true true true' || { echo 'Docker access and CPU/memory/swap limits required'; exit 1; }
available=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
[[ $available -ge 4194304 ]] || { echo 'Require >= 4 GiB MemAvailable for compilation'; exit 1; }
if ! vmstat 1 6 | awk 'NR>3 && ($7+$8)>1024 {busy++} END{exit busy>=3}'; then
 echo 'Active swapping detected; no changes made'; exit 1
fi
disk=$(df -Pk "$HOME" | awk 'NR==2{print $4}')
[[ $disk -ge 12582912 ]] || { echo 'Require >= 12 GiB free in HOME filesystem'; exit 1; }
docker_root=$(d info --format '{{.DockerRootDir}}')
# df of the actual Docker filesystem, not the live checkout or /tmp.
docker_disk=$(df -Pk "$docker_root" 2>/dev/null | awk 'NR==2{print $4}' || true)
if [[ -z "$docker_disk" || "$docker_disk" -lt 12582912 ]]; then
 echo 'Cannot verify >= 12 GiB free on Docker storage filesystem'; exit 1
fi
work=$(mktemp -d "$HOME/atodotren-pi-audit.XXXXXXXX")
chmod 700 "$work"
mkdir -p "$work/src" "$work/context/payload" "$work/bundle"
git -C "$root" archive "$commit" | tar -xf - -C "$work/src"
src="$work/src"
payload="$work/context/payload"
bundle="$work/bundle"
# No live .env, Git credentials, SSH keys, socket or host HOME in builders.
# Sources are the immutable Git archive only. All writes stay in work.
name="atodotren-pi-build-$(basename "$work" | cut -d. -f2)"
cid="";watch="";mainpid=$$
cleanup(){
 local code=$?
 trap - EXIT INT TERM
 [[ -z "$watch" ]] || { kill "$watch" 2>/dev/null || true; wait "$watch" 2>/dev/null || true; }
 [[ -z "$cid" ]] || d rm -f -v "$cid" >/dev/null 2>&1 || true
 printf 'Local audit exit=%s; isolated files: %s\n' "$code" "$work"
 exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
watch_host(){
 local busy=0 avail temp si so
 while sleep 5; do
  avail=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  temp=0; if [[ -r /sys/class/thermal/thermal_zone0/temp ]]; then read -r temp < /sys/class/thermal/thermal_zone0/temp; fi
  read -r si so < <(vmstat 1 2 | tail -1 | awk '{print $7,$8}')
  printf '%s available_kib=%s temp_mC=%s si=%s so=%s\n' "$(date -u +%FT%TZ)" "$avail" "$temp" "$si" "$so" >> "$work/build-host-monitor.txt"
  if (( si+so>1024 )); then busy=$((busy+1)); else busy=0; fi
  if (( avail<2097152 || temp>=75000 || busy>=3 )); then
   echo 'Host safety threshold exceeded' >> "$work/build-host-monitor.txt"
   kill -TERM "$mainpid";return
  fi
 done
}
watch_host & watch=$!
# Only public dependency registries / Docker images are needed. No Actions artifact.
rust_builder=rust:bookworm
node_builder=node:24.24.0-bookworm
for image in "$rust_builder" "$node_builder"; do
 d image inspect "$image" >/dev/null 2>&1 || d pull "$image"
 d image inspect "$image" --format '{{.Id}} {{.Architecture}} {{json .RepoDigests}}' >> "$work/builder-images.txt"
 [[ $(d image inspect "$image" --format '{{.Architecture}}') == arm64 ]]
done
run_builder(){
 local stage="$1" image="$2";shift 2
 local image_id;image_id=$(d image inspect "$image" --format '{{.Id}}')
 cid=$(d create --name "$name-$stage" --memory 2048m --memory-swap 2048m --cpus 1 --pids-limit 256 \
  --user "$(id -u):$(id -g)" --workdir /src \
  --env HOME=/tmp --env CARGO_HOME=/tmp/cargo --env CARGO_BUILD_JOBS=1 --env RAYON_NUM_THREADS=1 \
  --env NODE_OPTIONS=--max-old-space-size=1280 --env npm_config_cache=/tmp/npm-cache \
  --env npm_config_jobs=1 --env MAKEFLAGS=-j1 \
  --mount "type=bind,source=$src,target=/src" \
  --mount "type=bind,source=$payload,target=/payload" \
  "$image_id" "$@")
 d start "$cid" >/dev/null
 local deadline=$((SECONDS+5400))
 while [[ $(d inspect "$cid" --format '{{.State.Running}}') == true ]]; do
  (( SECONDS<deadline )) || { echo "$stage exceeded build deadline";exit 1; }
  sleep 5
 done
 d logs "$cid" > "$work/$stage.log" 2>&1
 if [[ $(d inspect "$cid" --format '{{.State.ExitCode}} {{.State.OOMKilled}}') != '0 false' ]]; then
  echo "$stage failed: $(d inspect "$cid" --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}')"
  echo "See $work/$stage.log; do not raise resource caps automatically."
  exit 1
 fi
 d rm -v "$cid" >/dev/null;cid=""
}
echo "Building Rust locally: one CPU, one Cargo job, 2 GiB RAM, zero additional swap"
run_builder rust "$rust_builder" bash -ec 'rustc --version; cargo --version; cargo build --locked --release --manifest-path crates/worker-native/Cargo.toml'
echo "Building TypeScript locally under the same resource caps"
run_builder typescript "$node_builder" bash -ec '
 node --version; npm --version
 npm ci
 npm run build --silent
 npm run test:compile --silent
 npm ci --omit=dev
 mkdir -p /payload/crates/worker-native/target/release /payload/experiments/rust-worker /payload/tests
 cp package.json /payload/
 cp -a node_modules apps packages migrations /payload/
 cp -a tests/helpers tests/dist tests/fixtures /payload/tests/
 cp experiments/rust-worker/soak.mjs /payload/experiments/rust-worker/
 cp crates/worker-native/target/release/atodotren-native /payload/crates/worker-native/target/release/
'
# The image runs with an arbitrary non-root host UID; make only the
# isolated payload readable/traversable. The parent host work directory stays 0700.
chmod -R a+rX "$payload"
# Image assembly contains no compilation. Reuse the same audit Dockerfile.
image="atodotren-pi-audit:$commit"
d build --label "org.opencontainers.image.revision=$commit" -t "$image" -f "$src/experiments/rust-worker/Dockerfile.pi-audit" "$work/context"
cid=$(d create --name "$name-check" --network none --memory 256m --memory-swap 256m --cpus 0.5 --pids-limit 64 "$image" check)
d start -a "$cid"
[[ $(d inspect "$cid" --format '{{.State.ExitCode}} {{.State.OOMKilled}}') == '0 false' ]]
d rm -v "$cid" >/dev/null;cid=""
cp "$src/experiments/rust-worker/pi-audit.sh" "$src/docker/postgres/init/001-runtime-roles.sh" "$bundle/"
# PostgreSQL init executes as its own UID. The private parent stays 0700;
# only the disposable init file must be readable/executable inside the mount.
chmod 0755 "$bundle/001-runtime-roles.sh"
printf '%s\n' "$commit" > "$bundle/candidate.txt"
d image inspect "$image" --format '{{.Id}}' > "$bundle/local-image.txt"
(cd "$bundle" && sha256sum pi-audit.sh 001-runtime-roles.sh candidate.txt local-image.txt > pi-audit.sha256)
# End compilation watchdog before running the existing independent audit watchdog.
kill "$watch" 2>/dev/null || true;wait "$watch" 2>/dev/null || true;watch=""
echo "Local image smoke check passed; starting isolated benchmark"
bash "$bundle/pi-audit.sh" --local-image
