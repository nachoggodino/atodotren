#!/usr/bin/env bash
set -Eeuo pipefail
exec bash experiments/rust-worker/with-postgres.sh canonicalize "$@"
