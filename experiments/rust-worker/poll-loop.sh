#!/usr/bin/env bash
set -Eeuo pipefail
case "$#" in
  0) exec bash experiments/rust-worker/with-postgres.sh poll-loop ;;
  1) [[ "$1" == --package ]] || exit 2; exec bash experiments/rust-worker/with-postgres.sh runtime-package ;;
  *) exit 2 ;;
esac
