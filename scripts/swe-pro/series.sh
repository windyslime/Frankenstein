#!/bin/sh
# Retry registry errors or an outage with no successful model responses.
set -eu
cd "$(dirname "$0")/../.."
[ "$#" -le 2 ] || { echo "Expected series name and optional trial concurrency" >&2; exit 2; }
name=${1:?Pass a series name}
case "$name" in *[!a-z0-9_-]*|'') exit 2;; esac
log=".swe-pro/$name.log"
attempt=0
while :; do
  if pnpm exec tsx scripts/swe-pro/dispatch.ts "$name" "${2:-2}" > "$log.next" 2>&1; then
    cat "$log.next" >> "$log"
    exit 0
  fi
  cat "$log.next" >> "$log"
  if ! grep -Eq 'Command failed: docker pull|gateway unavailable before first response' "$log.next"; then
    tail -10 "$log.next" >&2
    exit 1
  fi
  if grep -q '有效进度' "$log.next"; then attempt=0; fi
  attempt=$((attempt + 1))
  if [ "$attempt" -gt 6 ]; then exit 1; fi
  sleep "$((attempt * 10))"
done
