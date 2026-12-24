#!/usr/bin/env bash
# Readies a Claude Code cloud session to work on this repository: its image brings an older pnpm,
# which cannot read the lockfile, and Docker stopped. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."

# From the root, since npm refuses to run inside the repository (devEngines.packageManager).
pnpm_version=$(node -p 'require("./package.json").devEngines.packageManager.version')
if [ "$(cd / && pnpm --version 2>/dev/null)" != "$pnpm_version" ]; then
  (cd / && npm install --global --no-fund --no-audit "pnpm@$pnpm_version")
  hash -r
fi

# The tests on PostgreSQL and libSQL start containers.
if ! docker info >/dev/null 2>&1; then
  # A daemon the machine's snapshot was taken over left its pid, which may be another process's now.
  pgrep -x dockerd >/dev/null || rm -f /var/run/docker.pid
  pgrep -x containerd >/dev/null || rm -f /var/run/docker/containerd/containerd.pid
  log=$(mktemp -t dockerd.XXXXXX)
  setsid dockerd >"$log" 2>&1 </dev/null &
  for _ in $(seq 30); do
    docker info >/dev/null 2>&1 && break
    sleep 1
  done
  docker info >/dev/null 2>&1 || {
    echo "Docker did not start:" >&2
    tail -n 20 "$log" >&2
    exit 1
  }
fi

pnpm install --frozen-lockfile
pnpm build
