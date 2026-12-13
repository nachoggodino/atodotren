#!/usr/bin/env bash
# Read-only hardware inventory. No containers are started, stopped or inspected
# for environment variables, and no credentials or database URLs are printed.
set -Eeuo pipefail
printf 'architecture=%s\n' "$(uname -m)"
printf 'kernel=%s\n' "$(uname -r)"
printf 'cpu_count=%s\n' "$(getconf _NPROCESSORS_ONLN)"
awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {print}' /proc/meminfo
printf '\nLoad averages:\n'; cat /proc/loadavg
printf '\nDisk availability:\n'; df -hP / /tmp
printf '\nDocker engine:\n'
if command -v docker >/dev/null 2>&1 && docker info --format '{{.Architecture}} {{.ServerVersion}}' 2>/dev/null; then
  printf '\nRunning container resources (no environment or command data):\n'
  docker stats --no-stream --format '{{.Name}} CPU={{.CPUPerc}} MEM={{.MemUsage}} PIDS={{.PIDs}}'
else
  printf 'Docker unavailable or inaccessible\n'
fi
if [[ -r /sys/class/thermal/thermal_zone0/temp ]]; then
  printf 'temperature_millidegrees='; cat /sys/class/thermal/thermal_zone0/temp
fi
printf '\nMemory pressure:\n'; if [[ -r /proc/pressure/memory ]]; then cat /proc/pressure/memory; fi
printf '\nRead-only inventory complete. No audit or deployment performed.\n'
