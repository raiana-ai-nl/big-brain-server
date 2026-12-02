#!/usr/bin/env bash
# Copies the matches database out of the running container, as one consistent file.
# Usage: ./scripts/copy-matches-db.sh [--watch [seconds]] [output file, default /tmp/bb-matches.sqlite]
#   --watch  keep the copy fresh: copy again every few seconds (default 3) until Ctrl+C.
set -euo pipefail

watch=0
interval=3
if [[ "${1:-}" == "--watch" ]]; then
  watch=1
  shift
  if [[ "${1:-}" =~ ^[0-9]+$ ]]; then
    interval="$1"
    shift
  fi
fi
out="${1:-/tmp/bb-matches.sqlite}"
tmp="$(mktemp -t bb-matches)"
trap 'rm -f "$tmp"' EXIT

copy_once() {
  # A plain single-file copy (no WAL), so a viewer can keep it open while it is refreshed.
  docker compose exec -T big-brain node --no-warnings - <<'JS'
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const copy = '/tmp/matches-copy.sqlite';
fs.rmSync(copy, { force: true });
new DatabaseSync('/data/matches.sqlite').exec(`VACUUM INTO '${copy}'`);
const db = new DatabaseSync(copy);
db.exec('PRAGMA journal_mode = DELETE');
db.close();
JS
  docker compose cp big-brain:/tmp/matches-copy.sqlite "$tmp" >/dev/null 2>&1
  # Written into the same file instead of replacing it, so an open viewer sees the new rows on refresh.
  cat "$tmp" > "$out"
}

copy_once
echo "Copied to $out"
if [[ "$watch" == 1 ]]; then
  echo "Refreshing every ${interval}s. Press Ctrl+C to stop."
  while sleep "$interval"; do
    copy_once || echo "Copy failed (is the container running?), trying again"
  done
fi
