#!/usr/bin/env bash
# Build only; never start worker, maintenance, DB, or any live service.
set -Eeuo pipefail
umask 077
root=$(git -C "$(dirname "$(realpath "$0")")" rev-parse --show-toplevel)
commit=$(git -C "$root" rev-parse HEAD)
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
[[ "$#" == 1 && "$1" == "$commit" ]] || { echo 'Pass the exact approved Git commit'; exit 2; }
git -C "$root" diff --quiet HEAD -- || { echo 'Tracked checkout must be clean'; exit 1; }
[[ $(id -u) != 0 ]] || { echo 'Run as normal user'; exit 1; }
use_sudo=$(printenv ATODOTREN_BUILD_USE_SUDO || true)
d(){ if [[ "$use_sudo" == 1 ]]; then sudo -n docker --host unix:///var/run/docker.sock "$@"; else docker --host unix:///var/run/docker.sock "$@"; fi; }
d info --format '{{.ServerVersion}}'
work=$(mktemp -d "$HOME/atodotren-native-build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/src" "$work/context"
git -C "$root" archive "$commit" experiments/rust-worker/lab experiments/rust-worker/Dockerfile.runtime migrations | tar -xf - -C "$work/src"
builder=rust:1.100.1-bookworm
d image inspect "$builder" >/dev/null 2>&1 || d pull "$builder"
builder_id=$(d image inspect "$builder" --format '{{.Id}}')
printf 'Builder %s %s\n' "$builder" "$builder_id"
d run --rm --user "$(id -u):$(id -g)" --workdir /src/experiments/rust-worker/lab \
 --env HOME=/tmp --env CARGO_HOME=/tmp/cargo \
 --mount "type=bind,source=$work/src,target=/src" \
 "$builder_id" bash -ec 'rustc --version; cargo --version; cargo build --locked --release --features production-candidate'
cp "$work/src/experiments/rust-worker/lab/target/release/atodotren-rust-lab" "$work/context/atodotren-native"
cp -a "$work/src/migrations" "$work/context/migrations"
chmod -R a+rX "$work/context"
image="atodotren-native:candidate-$commit"
d build --label "org.opencontainers.image.revision=$commit" --label "org.atodotren.profile=production-candidate" -t "$image" -f "$work/src/experiments/rust-worker/Dockerfile.runtime" "$work/context"
d run --rm --network none "$image" --version
d image inspect "$image" --format '{{.Id}} {{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
printf 'Candidate built (not deployed): %s\n' "$image"
